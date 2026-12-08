import { browserUuid } from '../shared/browser-uuid.js';
import { z } from 'zod';
import { commentPoolRequestSchema, maxCommentPoolItems, type CommentPoolRequest } from '../contracts/comment-pool.js';
import type { Thread } from '../contracts/review.js';
import { poolItemKeySchema, poolItemTarget, poolRequestKeys, poolRequestThreads } from './commentPoolItems.js';
import type { Topology } from './models.js';

export function canvasArtboardIds(topology: Topology, canvasId: string): ReadonlySet<string> {
  const pages = new Set(topology.pages.filter(({ value }) => value.canvasId === canvasId).map(({ value }) => value.id));
  return new Set(topology.artboards.filter(({ value }) => pages.has(value.pageId)).map(({ value }) => value.id));
}

export function eligiblePoolMessage(thread: Thread, boards: ReadonlySet<string>, personal: boolean, replyId?: string): boolean {
  const message = replyId ? thread.messages.slice(1).find(item => item.id === replyId) : thread.messages[0];
  return thread.status !== 'resolved' && message?.author === 'human' && (!personal || message.editable === true)
    && boards.has(thread.target.artboardId) && (thread.drawingGeometry?.layers.every(layer => boards.has(layer.artboardId)) ?? true);
}

export function commentPoolKey(owner: string | undefined, copyId: string, canvasId: string): string {
  return 'helpra-design:comment-pool:' + JSON.stringify([owner ?? null, copyId, canvasId]);
}

const stores = new Map<string, CommentPoolStore>();
export function commentPoolStore(owner: string | undefined, copyId: string, canvasId: string): CommentPoolStore {
  const key = commentPoolKey(owner, copyId, canvasId);
  let store = stores.get(key);
  if (!store) { store = new CommentPoolStore(key); stores.set(key, store); }
  return store;
}

const poolReceiptSchema = z.strictObject({
  operationId: commentPoolRequestSchema.shape.operationId,
  // The persisted field includes reply keys as well as legacy thread IDs.
  threadIds: z.array(poolItemKeySchema).min(1).max(maxCommentPoolItems),
});
const poolStateSchema = z.object({
  ids: z.array(poolItemKeySchema).max(maxCommentPoolItems).transform(ids => [...new Set(ids)]),
  attempt: commentPoolRequestSchema.optional(),
  reconcileOnly: poolReceiptSchema.optional(),
  sentIds: z.array(poolItemKeySchema).max(maxCommentPoolItems).optional(),
});
type PoolReceipt = z.infer<typeof poolReceiptSchema>;
type PoolState = Readonly<z.infer<typeof poolStateSchema>>;
type StoreSnapshot = PoolState & { sending: boolean };
type PoolDraft = Omit<CommentPoolRequest, 'operationId'>;
export type PoolDeliveryOutcome = 'delivered' | 'failed' | 'unconfirmed' | 'unknown';
export type PoolDispatchOutcome = PoolDeliveryOutcome | 'conflict';
export type PoolLookupOutcome = PoolDeliveryOutcome | 'fenced';
type DispatchPool = (request: CommentPoolRequest) => Promise<PoolDispatchOutcome>;
type LookupPool = (operationId: string) => Promise<PoolLookupOutcome>;
type Submission = { status: 'delivered'; count: number } | { status: Exclude<PoolDeliveryOutcome, 'delivered'> | 'reconciled' };
type BlockedItem = (key: string) => boolean;
interface ReplyGuard {
  blocked: BlockedItem;
  refresh(keys: readonly string[]): Promise<{ confirmedFailure: boolean }>;
}

function receiptFor({ operationId, threads }: CommentPoolRequest): PoolReceipt {
  return { operationId, threadIds: poolRequestKeys(threads) };
}

function retainRemovedAttempt(state: PoolState, available = state.ids): PoolState {
  const { attempt, reconcileOnly } = state;
  if (reconcileOnly) return { ...state, attempt: undefined };
  return attempt && poolRequestKeys(attempt.threads).some(key => !available.includes(key))
    ? { ...state, attempt: undefined, reconcileOnly: receiptFor(attempt) } : state;
}

function pendingOperation(state: PoolState): string | undefined {
  return (state.reconcileOnly ?? state.attempt)?.operationId;
}

export function parsePoolState(value: string | null): PoolState {
  try {
    const raw: unknown = value === null ? [] : JSON.parse(value);
    return retainRemovedAttempt(poolStateSchema.parse(Array.isArray(raw) ? { ids: raw } : raw));
  } catch { return { ids: [] }; }
}

export class CommentPoolStore {
  private readonly listeners = new Set<() => void>();
  private state: StoreSnapshot;
  private persistent = true;

  constructor(private readonly key: string) { this.state = { ...(this.read() ?? { ids: [] }), sending: false }; }

  snapshot = (): StoreSnapshot => this.state;
  blocksReply(key: string, state: PoolState = this.state): boolean {
    const { ids, attempt, reconcileOnly, sentIds } = state;
    return Boolean(sentIds?.includes(key) || this.state.sending && !attempt && !reconcileOnly && ids.includes(key) ||
      reconcileOnly?.threadIds.includes(key) || attempt && poolRequestKeys(attempt.threads).includes(key));
  }
  subscribe = (listener: () => void): (() => void) => {
    if (!this.listeners.size) {
      this.refresh();
      window.addEventListener('storage', this.onStorage);
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) window.removeEventListener('storage', this.onStorage);
    };
  };

  private onStorage = (event: StorageEvent): void => {
    if (event.key === this.key || event.key === null) this.refresh();
  };

  private read(): PoolState | undefined {
    if (!this.persistent) return undefined;
    try { return parsePoolState(localStorage.getItem(this.key)); }
    catch { this.persistent = false; return undefined; }
  }

  private refresh(): void {
    const stored = this.read();
    if (stored) this.update(stored);
  }

  private update(state: PoolState, sending = this.state.sending): void {
    this.state = { ...state, sending };
    for (const listener of this.listeners) listener();
  }

  private async change(transform: (state: PoolState) => PoolState, signal?: AbortSignal): Promise<PoolState> {
    const mutate = () => {
      const current = this.read() ?? this.state;
      const next = transform(current);
      if (this.persistent && next !== current) {
        const { ids, attempt, reconcileOnly, sentIds } = next;
        try {
          if (ids.length || attempt || reconcileOnly || sentIds?.length) {
            localStorage.setItem(this.key, JSON.stringify({ ids, attempt, reconcileOnly, sentIds }));
          }
          else localStorage.removeItem(this.key);
        } catch { this.persistent = false; }
      }
      this.update(next);
      return next;
    };
    const locks = globalThis.navigator?.locks;
    return locks ? locks.request(this.key, { signal }, mutate) : mutate();
  }

  async addItems(ids: readonly string[], blocked?: BlockedItem, signal?: AbortSignal): Promise<boolean> {
    let added = false;
    await this.change(state => {
      const candidates = ids.filter(key => !blocked?.(key) && (!poolItemTarget(key).replyId || !this.blocksReply(key, state)));
      const next = [...new Set([...state.ids, ...candidates])];
      if (next.length === state.ids.length || next.length > maxCommentPoolItems) return state;
      added = true;
      return { ...state, ids: next };
    }, signal);
    return added;
  }

  async remove(ids: ReadonlySet<string>): Promise<void> {
    await this.change(state => retainRemovedAttempt({ ...state, ids: state.ids.filter(id => !ids.has(id)) }));
  }

  async clear(): Promise<void> { await this.change(state => retainRemovedAttempt({ ...state, ids: [] })); }

  async submit(draft: PoolDraft | undefined, dispatch: DispatchPool, lookup: LookupPool, replies?: ReplyGuard): Promise<Submission | undefined> {
    if (this.state.sending) return undefined;
    const locks = globalThis.navigator?.locks;
    // Sending requires a durable shared attempt. Queue edits can stay available with restricted storage.
    if (!locks || !this.persistent) return { status: 'failed' };
    const seenOperationId = pendingOperation(this.state);
    this.update(this.state, true);
    try {
      // Queue edits use a shorter lock and can continue in other tabs during delivery.
      return await locks.request(this.key + ':send', { ifAvailable: true }, lock =>
        lock ? this.deliver(draft, seenOperationId, dispatch, lookup, replies) : undefined);
    } finally { this.update(this.state, false); }
  }

  private prepare(draft: PoolDraft | undefined, seenOperationId?: string, blocked?: BlockedItem): Promise<PoolState> {
    return this.change(current => {
      const available = current.ids.filter(key => !blocked?.(key));
      const state = retainRemovedAttempt(current, available);
      if (pendingOperation(state) || seenOperationId || !draft || !available.length) return state;
      const threads = blocked ? remainingThreads(draft.threads, new Set(poolRequestKeys(draft.threads).filter(blocked))) : draft.threads;
      const keys = new Set(poolRequestKeys(threads));
      if (keys.size !== available.length || !available.every(key => keys.has(key))) return state;
      return { ...state, attempt: { ...draft, threads, operationId: browserUuid() } };
    });
  }

  private async settle(receipt: PoolReceipt, status: Exclude<PoolLookupOutcome, 'unconfirmed'>): Promise<ReadonlySet<string>> {
    const finished = new Set(status === 'delivered' || status === 'unknown' ? receipt.threadIds : []);
    await this.change(state => {
      if (pendingOperation(state) !== receipt.operationId) return state;
      const sentIds = status === 'delivered'
        ? [...new Set([...receipt.threadIds, ...(state.sentIds ?? [])])].slice(0, maxCommentPoolItems)
        : state.sentIds;
      return { ids: state.ids.filter(id => !finished.has(id)), sentIds };
    });
    return finished;
  }

  private async deliver(draft: PoolDraft | undefined, seenOperationId: string | undefined, dispatch: DispatchPool,
    lookup: LookupPool, replies?: ReplyGuard): Promise<Submission | undefined> {
    if (replies) {
      const keys = new Set([...poolRequestKeys(draft?.threads ?? []), ...poolRequestKeys(this.state.attempt?.threads ?? [])]);
      await replies.refresh([...keys]);
    }
    const skipped = new Set<string>();
    const blocked = replies && ((key: string) => skipped.has(key) || replies.blocked(key));
    const state = await this.prepare(draft, seenOperationId, blocked);
    if (!this.persistent) return { status: 'failed' };
    if (seenOperationId && seenOperationId !== pendingOperation(state)) return undefined;

    let { attempt } = state;
    let remaining = draft;
    let reconciled: Submission | undefined;
    let retriedUnchanged = false;
    if (state.reconcileOnly) {
      const status = await lookup(state.reconcileOnly.operationId);
      if (status === 'unconfirmed') return { status };
      const finished = await this.settle(state.reconcileOnly, status);
      if (status === 'unknown') return { status };
      if (status === 'delivered') reconciled = { status: 'reconciled' };
      remaining = draft && { ...draft, threads: remainingThreads(draft.threads, finished) };
      ({ attempt } = await this.prepare(remaining, undefined, blocked));
      if (!this.persistent) return { status: 'failed' };
    }

    while (attempt) {
      const status = await dispatch(attempt);
      const receipt = receiptFor(attempt);
      if (status !== 'conflict') {
        if (status !== 'unconfirmed') await this.settle(receipt, status);
        return status === 'delivered' ? { status, count: receipt.threadIds.length } : { status };
      }

      await this.settle(receipt, 'failed');
      if (!replies) return { status: 'failed' };
      const { confirmedFailure } = await replies.refresh(receipt.threadIds);
      const conflicting = receipt.threadIds.filter(replies.blocked);
      if (!conflicting.length) {
        if (!confirmedFailure || retriedUnchanged) return { status: 'failed' };
        retriedUnchanged = true;
      }
      // With the old operation fenced, retry once after a definite failure or narrow the batch.
      for (const key of conflicting) skipped.add(key);
      ({ attempt } = await this.prepare(remaining, undefined, blocked));
      if (!this.persistent) return { status: 'failed' };
    }
    return reconciled;
  }
}

function remainingThreads(threads: PoolDraft['threads'], finished: ReadonlySet<string>): PoolDraft['threads'] {
  return poolRequestThreads(threads.flatMap(thread =>
    poolRequestKeys([thread]).filter(key => !finished.has(key)).map(key => ({ key, version: thread.expectedThreadVersion }))));
}
