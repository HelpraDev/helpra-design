import { gitStatusEventSchema, gitStatusSnapshotSchema } from '../contracts/external-editor-events.js';
import { z } from 'zod';
import { maxEventCopies } from '../contracts/editor-event-subscription.js';
import { idSchema } from '../contracts/common.schemas.js';
import { GitStatusFrames } from './git-status-frames.js';
import { ApiError } from './ApiError.js';

export type EventScope = string | null;
export type EventChannel = { name: string; lock: string };
export type OpenEditorStream = (
  copies: readonly string[], receive: (event: unknown) => void, signal: AbortSignal, opened: () => void,
) => Promise<void>;
export type EditorEventSubscription = {
  scope: EventScope;
  receive(event: unknown): void;
  status(open: boolean): void;
};

const scope = idSchema.nullable();
const scopes = z.array(scope).max(maxEventCopies + 1);
const base = { from: z.string() };
const messageSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('interest'), scopes }),
  z.object({ ...base, type: z.literal('hello') }),
  z.object({ ...base, type: z.literal('status'), scopes }),
  z.object({ ...base, type: z.literal('event'), scope: scope.optional(), to: z.string().optional(), event: z.unknown() }),
]);
type Message = z.infer<typeof messageSchema>;
const eventRoute = z.object({
  type: z.string(),
  workingCopyId: idSchema.optional(),
  project: z.object({ access: z.object({ workingCopyId: idSchema }) }).optional(),
});
const presenceMs = 8_000;
const leaseMs = 90_000;
const settleMs = 80;
const stableConnectionMs = 5_000;
const maxReconnectDelayMs = 30_000;

export function reconnectBackoffDelayMs(attempt: number, random = Math.random()): number {
  const base = Math.min(maxReconnectDelayMs, 600 * 2 ** Math.min(attempt, 6));
  // ±25% jitter avoids thundering-herd reconnect spikes across tabs/clients while
  // enforcing a strict 30 s hard cap and preserving jitter spread near the cap.
  const clamped = Math.max(0, Math.min(1, random));
  if (base >= maxReconnectDelayMs) {
    return Math.round(maxReconnectDelayMs * (0.75 + clamped * 0.25));
  }
  return Math.min(maxReconnectDelayMs, Math.round(base * (0.75 + clamped * 0.5)));
}

/** One instance per credential scope in this document. Only the lock holder owns a fetch. */
export class EditorEventHub {
  private readonly id = Math.random().toString(36).slice(2);
  private readonly subscriptions = new Set<EditorEventSubscription>();
  private readonly interests = new Map<string, { scopes: EventScope[]; seenAt: number }>();
  private readonly gitStatuses = new Map<string, (typeof gitStatusEventSchema)['_output']>();
  private gitSnapshot = false;
  private readonly externalStates = new Map<EventScope, unknown>();
  private channel?: BroadcastChannel;
  private election?: AbortController;
  private connection?: AbortController;
  private presence?: ReturnType<typeof setInterval>;
  private timer?: ReturnType<typeof setTimeout>;
  private wanted: EventScope[] = [];
  private ready: EventScope[] = [];
  private leader?: string;
  private retries = 0;
  private suspended = false;

  constructor(private shared: EventChannel | undefined, private readonly open: OpenEditorStream,
    private readonly onIdle: () => void) {}

  subscribe(subscription: EditorEventSubscription): () => void {
    this.subscriptions.add(subscription);
    if (this.subscriptions.size === 1) this.mount();
    subscription.status(this.ready.includes(subscription.scope));
    const state = this.externalStates.get(subscription.scope);
    if (state !== undefined) subscription.receive(state);
    if (this.gitSnapshot) subscription.receive(this.gitStatusSnapshot());
    this.announce();
    return () => {
      if (!this.subscriptions.delete(subscription)) return;
      if (this.subscriptions.size) this.announce();
      else {
        this.unmount();
        this.onIdle();
      }
    };
  }

  private mount(): void {
    window.addEventListener('pagehide', this.suspend);
    window.addEventListener('pageshow', this.resume);
    document.addEventListener('freeze', this.suspend);
    document.addEventListener('resume', this.resume);
    document.addEventListener('visibilitychange', this.update);
    window.addEventListener('online', this.update);
    window.addEventListener('offline', this.update);
    this.update();
  }

  private unmount(): void {
    this.leave();
    window.removeEventListener('pagehide', this.suspend);
    window.removeEventListener('pageshow', this.resume);
    document.removeEventListener('freeze', this.suspend);
    document.removeEventListener('resume', this.resume);
    document.removeEventListener('visibilitychange', this.update);
    window.removeEventListener('online', this.update);
    window.removeEventListener('offline', this.update);
  }

  private suspend = () => { this.suspended = true; this.leave(); };
  private resume = () => { this.suspended = false; this.update(); };
  private update = () => {
    if (this.suspended || !navigator.onLine || (!this.shared && document.hidden)) this.leave();
    else if (this.shared && !this.election) this.join(this.shared);
    else if (!this.shared && !this.leader) {
      this.leader = this.id;
      this.schedule();
    }
  };

  private join({ name, lock }: EventChannel): void {
    const election = this.election = new AbortController();
    this.channel = new BroadcastChannel(name);
    this.channel.onmessage = ({ data }) => {
      const parsed = messageSchema.safeParse(data);
      if (parsed.success) this.receive(parsed.data);
    };
    this.presence = setInterval(() => {
      for (const [from, interest] of this.interests) {
        if (Date.now() - interest.seenAt > leaseMs) this.interests.delete(from);
      }
      this.announce();
    }, presenceMs);
    void navigator.locks.request(lock, { signal: election.signal }, async () => {
      if (election.signal.aborted) return;
      this.leader = this.id;
      this.setReady([]);
      this.channel?.postMessage({ type: 'hello', from: this.id } satisfies Message);
      this.schedule();
      await new Promise<void>(resolve => election.signal.addEventListener('abort', () => resolve(), { once: true }));
    }).catch(() => {
      if (election.signal.aborted) return;
      this.leave();
      this.shared = undefined;
      this.update();
    });
  }

  private leave(): void {
    this.channel?.postMessage({ type: 'interest', from: this.id, scopes: [] } satisfies Message);
    this.connection?.abort();
    this.connection = undefined;
    if (this.leader === this.id) this.publishReady([]);
    else this.setReady([]);
    this.leader = undefined;
    this.election?.abort();
    this.election = undefined;
    this.channel?.close();
    this.channel = undefined;
    this.wanted = [];
    this.interests.clear();
    this.externalStates.clear();
    this.gitStatuses.clear();
    this.gitSnapshot = false;
    clearInterval(this.presence);
    clearTimeout(this.timer);
  }

  private announce(): void {
    const interested = [...new Set([...this.subscriptions].map(subscription => subscription.scope))];
    this.channel?.postMessage({ type: 'interest', from: this.id, scopes: interested } satisfies Message);
    if (this.leader === this.id) this.schedule();
  }

  private receive(message: Message): void {
    if (message.type === 'hello' && this.leader !== this.id) {
      this.leader = message.from;
      this.setReady([]);
      this.announce();
    } else if (message.type === 'interest' && this.leader === this.id) {
      const prior = this.interests.get(message.from)?.scopes ?? [];
      if (message.scopes.length) this.interests.set(message.from, { scopes: message.scopes, seenAt: Date.now() });
      else this.interests.delete(message.from);
      if (message.scopes.some(copy => !prior.includes(copy))) {
        this.publishReady(this.ready);
        if (this.gitSnapshot) this.channel?.postMessage({ type: 'event', from: this.id, to: message.from,
          event: this.gitStatusSnapshot() } satisfies Message);
        for (const copy of message.scopes) {
          const event = this.externalStates.get(copy);
          if (event !== undefined) this.channel?.postMessage({ type: 'event', from: this.id, to: message.from, scope: copy, event } satisfies Message);
        }
      }
      this.schedule();
    } else if (message.type === 'status' && (!this.leader || message.from === this.leader)) {
      this.leader = message.from;
      this.setReady(message.scopes);
    } else if (message.type === 'event' && message.from === this.leader && (!message.to || message.to === this.id)) {
      this.deliver(message.scope, message.event);
    }
  }

  private setReady(ready: EventScope[]): void {
    const before = this.ready;
    this.ready = ready;
    for (const subscription of this.subscriptions) {
      const open = ready.includes(subscription.scope);
      if (open !== before.includes(subscription.scope)) subscription.status(open);
    }
  }

  private publishReady(ready: EventScope[]): void {
    this.setReady(ready);
    this.channel?.postMessage({ type: 'status', from: this.id, scopes: ready } satisfies Message);
  }

  private schedule(): void {
    const all = [...this.subscriptions].map(subscription => subscription.scope);
    for (const interest of this.interests.values()) all.push(...interest.scopes);
    const copies = [...new Set(all.filter(copy => copy !== null))].sort().slice(0, maxEventCopies);
    const next = all.includes(null) ? [...copies, null] : copies;
    if (next.length === this.wanted.length && next.every((copy, index) => copy === this.wanted[index])) return;
    this.wanted = next;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), settleMs);
  }

  private connect(): void {
    this.connection?.abort();
    const wanted = this.wanted;
    const connection = this.connection = new AbortController();
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    const clearStableTimer = () => {
      if (stableTimer !== undefined) {
        clearTimeout(stableTimer);
        stableTimer = undefined;
      }
    };
    connection.signal.addEventListener('abort', clearStableTimer, { once: true });
    this.externalStates.clear();
    this.gitStatuses.clear();
    this.gitSnapshot = false;
    if (this.ready.length) this.publishReady([]);
    const frames = new GitStatusFrames();
    void this.open(wanted.filter(copy => copy !== null), raw => {
      if (connection.signal.aborted) return;
      const event = frames.receive(raw);
      const parsed = eventRoute.safeParse(event);
      if (!parsed.success) return;
      const { type, project, workingCopyId } = parsed.data;
      const copy = workingCopyId ?? project?.access.workingCopyId ?? null;
      const global = type === 'session-ended' || type === 'session-changed' || type === 'git-sync-state' || type === 'git-sync-snapshot' || type === 'git-library-changed';
      if (!global && !wanted.includes(copy)) return;
      if (type === 'external-state' || type === 'project-unavailable') this.externalStates.set(copy, event);
      this.publishEvent(global ? undefined : copy, event);
    }, connection.signal, () => {
      if (!connection.signal.aborted && this.connection === connection) {
        this.publishReady(wanted);
        // Reset backoff only after this connection stays open stably to avoid tight retry loops.
        clearStableTimer();
        stableTimer = setTimeout(() => {
          stableTimer = undefined;
          if (!connection.signal.aborted && this.connection === connection) this.retries = 0;
        }, stableConnectionMs);
      }
    }).catch(error => {
      if (!connection.signal.aborted && error instanceof ApiError) {
        if (error.status === 401) this.publishEvent(undefined, { type: 'session-ended' });
        if (error.code === 'session_changed') this.publishEvent(undefined, { type: 'session-changed' });
      }
    }).finally(() => {
      clearStableTimer();
      if (connection.signal.aborted || this.connection !== connection) return;
      this.externalStates.clear();
    this.gitStatuses.clear();
    this.gitSnapshot = false;
      if (this.ready.length) this.publishReady([]);
      // A subscription change may already have scheduled a new connection.
      if (wanted === this.wanted) this.timer = setTimeout(() => this.connect(), reconnectBackoffDelayMs(this.retries++));
    });
  }

  private publishEvent(scope: EventScope | undefined, event: unknown): void {
    this.deliver(scope, event);
    this.channel?.postMessage({ type: 'event', from: this.id, scope, event } satisfies Message);
  }

  private gitStatusSnapshot() {
    return { type: 'git-sync-snapshot', statuses: [...this.gitStatuses.values()] } as const;
  }

  private deliver(scope: EventScope | undefined, event: unknown): void {
    const snapshot = gitStatusSnapshotSchema.safeParse(event);
    const status = gitStatusEventSchema.safeParse(event);
    if (snapshot.success) {
      this.gitStatuses.clear();
      this.gitSnapshot = true;
    }
    for (const item of snapshot.success ? snapshot.data.statuses : status.success ? [status.data] : []) {
      const key = JSON.stringify([item.target, item.targetId]);
      if (item.view === null) this.gitStatuses.delete(key);
      else this.gitStatuses.set(key, item);
    }
    for (const subscription of this.subscriptions) {
      if (scope === undefined || subscription.scope === scope) subscription.receive(event);
    }
  }
}
