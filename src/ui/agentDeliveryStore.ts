import { z } from 'zod';
import { scopedAgentTargetsSchema, type ScopedAgentTargets } from '../contracts/agent-delivery.js';
import { agentTargetsSchema, type AgentTargets } from '../contracts/agent-targets.js';
import type { AgentTarget, AgentTargetKey, SessionIde } from '../contracts/agent-providers.js';
import { sameAgentTarget } from '../shared/agent-dispatch.js';
import { ideProvider } from '../shared/ide-selection.js';
import { orcaDiscoveryCliBudgetMs } from '../shared/orca-discovery-budget.js';
import type { DesignClient } from './api.js';
import { ApiError } from './ApiError.js';
import { sessionIdePreference } from './sessionIdePreference.js';
import { orcaBrowserNeedsProbe, orcaEnrollmentBackoffMs } from './orcaBrowserContext.js';

const empty: ScopedAgentTargets = {
  schemaVersion: 2, providers: [], targets: [], selectedTarget: null, selectionState: 'none', selectionVersion: 0, requested: true,
};
export type DeliveryStoreState = {
  protocol?: 1 | 2;
  data: ScopedAgentTargets;
  selecting: boolean;
  sessionIde?: SessionIde;
  retainedTargets?: readonly AgentTarget[];
};
export const emptyDeliveryState: DeliveryStoreState = { data: empty, selecting: false };
export const agentDiscoveryTimeoutMs = orcaDiscoveryCliBudgetMs + 1500; // HTTP and service overhead.
export const agentDiscoveryPollMs = 10_000;
export const agentDiscoveryConfirmationMs = 750;
const pickerPollMs = 3_000;
const legacyOK = z.object({ ok: z.literal(true) });
const missingRoute = (error: unknown) => error instanceof ApiError && error.status === 404;

export function retainAgentDiscovery<T>(previous: readonly T[] | undefined, next: readonly T[],
  available: (item: T) => boolean = () => true): readonly T[] | undefined {
  return previous?.some(available) && !next.some(available) ? previous : undefined;
}

export function legacyUiTarget(key: AgentTargetKey, label: string): AgentTarget {
  const transport = key.providerId === 'host' ? 'host-bridge' : key.providerId === 'webhook' ? 'webhook'
    : key.instanceId.startsWith('orca-') ? 'orca-bridge' : 'local-cli';
  return { ...key, label, transport, selectable: true, state: 'ready',
    project: { label: 'Helpra Design', match: 'unknown' }, environment: { label: '', locality: 'unknown' },
    capabilities: { mode: 'push', idempotentDispatch: false, receiptLookup: false, imageModes: [] },
  };
}

function legacyState(value: AgentTargets): ScopedAgentTargets {
  const targets = value.activeIdeTargets.map(item => legacyUiTarget({
    providerId: 'orca', instanceId: item.ideId, targetRef: item.currentAgent.targetRef,
  }, item.currentAgent.agentName));
  if (value.webhook) targets.push(legacyUiTarget({ providerId: 'webhook', instanceId: 'webhook', targetRef: value.webhook.targetRef }, 'Webhook'));
  const matching = targets.filter(item => item.instanceId === value.selectedIdeId);
  const selected = value.discoveryIncomplete ? undefined
    : matching.length === 1 ? matching[0] : targets.find(item => item.providerId === 'webhook');
  const runtimeDetected = value.status === 'detected';
  const providers = runtimeDetected || value.discoveryIncomplete
    ? [{ providerId: 'orca' as const, runtimeDetected, state: value.discoveryIncomplete ? 'discovery_failed' as const
      : value.activeIdeTargets.length ? 'ready' as const : 'no_threads' as const }] : [];
  return { ...empty, providers, targets, selectedTarget: selected ?? null, selectionState: selected ? 'default' : 'none' };
}

export class AgentDeliveryStore {
  private readonly listeners = new Set<() => void>();
  private readonly pollingListeners = new Set<() => void>();
  private readonly pickerListeners = new Set<() => void>();
  private state = emptyDeliveryState;
  private requested?: boolean;
  private generation = 0;
  private controller?: AbortController;
  private refreshAfterFocus = false;
  private revalidating = false;
  private discoveryFailures = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly preference;

  constructor(private readonly client: DesignClient, private readonly workingCopyId: string | undefined) {
    this.preference = sessionIdePreference(client);
  }
  private get route() {
    return this.workingCopyId ? '/api/working-copies/' + encodeURIComponent(this.workingCopyId) + '/agent-targets' : '/api/agent-targets';
  }
  private get pollingEnabled() {
    const mode = this.client.identity?.mode;
    return mode !== 'external' && (this.pickerListeners.size > 0 || this.pollingListeners.size > 0);
  }

  private get confirmationNeeded() {
    return Boolean(this.state.retainedTargets || this.discoveryFailures === 1);
  }

  snapshot = () => this.state;

  private publish(state: DeliveryStoreState) {
    if (this.requested !== undefined) state = { ...state, data: { ...state.data, requested: this.requested } };
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void) => this.listen(listener, true);
  subscribeWithoutPolling = (listener: () => void) => this.listen(listener, false);

  subscribePicker = (listener: () => void) => {
    const stop = this.listen(listener, false);
    if (this.client.identity?.mode === 'external') return stop;
    this.pickerListeners.add(listener);
    void this.refresh(true);
    return () => {
      this.pickerListeners.delete(listener);
      stop();
    };
  };

  watchPicker = () => {
    const stop = this.subscribePicker(() => {});
    if (this.client.identity?.mode === 'external') void this.refresh(true);
    return stop;
  };

  private listen(listener: () => void, poll: boolean) {
    const firstPollingListener = poll && !this.pollingListeners.size;
    this.listeners.add(listener);
    if (poll) this.pollingListeners.add(listener);
    if (this.listeners.size === 1) {
      this.stopPreference = this.preference.subscribe(this.refresh);
      if (this.client.identity?.mode !== 'external' && typeof window !== 'undefined') {
        window.addEventListener('focus', this.refreshOnFocus);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.refreshOnVisibility);
      }
      const events = this.client.externalEvents;
      if (events) {
        let version = events.snapshot()?.bridge;
        this.stopEvents = events.subscribe(() => {
          const next = events.snapshot()?.bridge;
          if (next && next !== version) { version = next; void this.refresh(); }
        });
      }
      void this.refresh(this.client.identity?.mode === 'local' && Boolean(this.workingCopyId));
    } else if (firstPollingListener && this.pollingEnabled && !this.controller) void this.refresh();
    return () => {
      this.listeners.delete(listener);
      this.pollingListeners.delete(listener);
      if (!this.pollingEnabled && !this.confirmationNeeded) clearTimeout(this.timer);
      if (!this.listeners.size) {
        if (typeof window !== 'undefined') window.removeEventListener('focus', this.refreshOnFocus);
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.refreshOnVisibility);
        this.stopEvents?.();
        this.stopPreference?.();
        this.refreshAfterFocus = false;
        this.revalidating = false;
        this.stopRead();
      }
    };
  };
  private stopEvents?: () => void;
  private stopPreference?: () => void;
  private refreshOnFocus = () => {
    this.refreshAfterFocus = true;
    if (!this.controller) void this.refresh();
  };
  private refreshOnVisibility = () => {
    if (typeof document === 'undefined') return;
    if (document.hidden) clearTimeout(this.timer);
    else if (this.listeners.size) {
      this.refreshAfterFocus = true;
      if (!this.controller) void this.refresh(true);
    }
  };

  private stopRead() {
    ++this.generation;
    this.controller?.abort();
    this.controller = undefined;
    clearTimeout(this.timer);
  }

  refresh = async (revalidate = false) => {
    if (this.state.selecting || !this.listeners.size) return;
    this.stopRead();
    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    const sessionIde = this.preference.snapshot();
    this.revalidating ||= revalidate || this.refreshAfterFocus;
    this.refreshAfterFocus = false;
    try {
      controller.signal.throwIfAborted();
      const init = { method: 'GET' as const, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(agentDiscoveryTimeoutMs)]), revalidate: this.revalidating };
      if (this.workingCopyId && this.state.protocol !== 1) {
        try {
          const data = await this.client.requestJson(this.route, { ...init, sessionIde, agentRuntimeStatus: 2 }, scopedAgentTargetsSchema);
          const previous = this.state.data;
          if (generation === this.generation && (data.selectionScope !== previous.selectionScope ||
            data.selectionVersion >= previous.selectionVersion)) {
            this.discoveryFailures = 0;
            this.acceptDiscovery(data, 2, sessionIde);
          }
          return;
        } catch (error) {
          if (this.client.identity?.mode === 'external' || this.state.protocol === 2 || !missingRoute(error) || init.signal.aborted) throw error;
        }
      }
      const data = legacyState(await this.client.requestJson('/api/agent-targets', init, agentTargetsSchema));
      if (generation === this.generation) {
        this.discoveryFailures = 0;
        this.acceptDiscovery(data, 1);
      }
    } catch {
      if (generation === this.generation) {
        if (this.client.identity?.mode === 'external') {
          const { data } = this.state;
          this.publish({ protocol: 2, selecting: false, sessionIde, data: { ...data, providers: [], targets: [],
            selectionState: data.selectedTarget ? 'stale' : 'none' } });
        } else if (this.client.identity?.mode === 'local' && this.state.protocol) {
          const { data, protocol } = this.state;
          const pinned = data.selectionState === 'selected' || data.selectionState === 'stale';
          const providers = ++this.discoveryFailures >= 2
            ? data.providers.map(provider => ({ ...provider, runtimeDetected: false }))
            : data.providers;
          this.acceptDiscovery({ ...data, providers, targets: [], currentOrcaLabel: undefined,
            selectedTarget: pinned ? data.selectedTarget : null, selectedLabel: pinned ? data.selectedLabel : undefined,
            selectionState: pinned ? 'stale' : 'none' }, protocol, sessionIde);
        } else if (!this.state.protocol) this.publish(emptyDeliveryState);
      }
    } finally {
      if (generation === this.generation) {
        this.controller = undefined;
        this.revalidating = false;
        if (this.refreshAfterFocus) void this.refresh();
        else this.scheduleRefresh();
      }
    }
  };

  private scheduleRefresh() {
    if (typeof document !== 'undefined' && document.hidden) return;
    const confirm = this.confirmationNeeded;
    const picker = this.pickerListeners.size > 0;
    const enrolling = this.workingCopyId && this.client.identity?.mode === 'local' && orcaBrowserNeedsProbe();
    if (enrolling || confirm || this.pollingEnabled) {
      const delay = enrolling ? orcaEnrollmentBackoffMs : confirm ? agentDiscoveryConfirmationMs : picker ? pickerPollMs : agentDiscoveryPollMs;
      this.timer = setTimeout(() => void this.refresh(Boolean(confirm || picker || this.client.identity?.mode === 'local' && this.workingCopyId)), delay);
    }
  }

  private accept({ data, ...snapshot }: Omit<DeliveryStoreState, 'selecting'>) {
    if (data.requested === this.requested) this.requested = undefined;
    this.publish({ ...snapshot, data, selecting: false });
  }

  private acceptDiscovery(data: ScopedAgentTargets, protocol: 1 | 2, sessionIde?: SessionIde) {
    if (this.workingCopyId && data.selectionState === 'default' && data.targets.some(target =>
      sameAgentTarget(target, data.selectedTarget) && target.providerId === 'orca' && target.transport === 'local-cli' && target.project.match !== 'exact')) {
      data = { ...data, selectedTarget: null, selectedLabel: undefined, selectionState: 'none' };
    }
    const previous = this.state.data;
    const explicit = previous.selectedTarget;
    if (this.workingCopyId && protocol === 1 && this.state.protocol === 1 && explicit?.providerId === 'orca' &&
      explicit.instanceId === 'orca' && (previous.selectionState === 'selected' || previous.selectionState === 'stale')) {
      const live = data.targets.find(target => target.selectable && sameAgentTarget(target, explicit));
      data = { ...data, selectedTarget: explicit, selectedLabel: live?.label ?? previous.selectedLabel, selectionState: live ? 'selected' : 'stale' };
    }
    // Orca can briefly return an empty list while the active tab or chat changes.
    const retainedTargets = this.client.identity?.mode === 'local' && data.selectionScope !== null
      ? retainAgentDiscovery(this.state.data.targets, data.targets, target => target.selectable) : undefined;
    this.accept({ protocol, data, sessionIde, retainedTargets });
  }

  private async change(path: string, body: { destination?: AgentTargetKey | null; requested?: boolean; threadId?: string }) {
    if (this.state.selecting || !this.state.protocol || this.state.data.selectionScope === null) return;
    this.stopRead();
    if (body.requested !== undefined) this.requested = body.requested;
    this.publish({ ...this.state, selecting: true });
    try {
      if (this.state.protocol === 2) {
        const previous = this.preference.snapshot();
        const sessionIde = body.destination === null || previous === 'auto' ? 'auto' : body.destination ? ideProvider(body.destination) ?? 'auto'
          : body.threadId ? 't3code' : previous;
        const data = await this.client.requestJson(this.route + path, {
          method: 'POST', sessionIde, agentRuntimeStatus: 2, body: { ...body,
            expectedSelectionVersion: this.state.data.selectionVersion,
            expectedSelectionScope: this.state.data.selectionScope ?? undefined,
          },
        }, scopedAgentTargetsSchema);
        if (this.preference.snapshot() === previous) this.preference.select(sessionIde);
        this.accept({ protocol: 2, data, sessionIde });
      } else {
        const destination = body.destination;
        if (destination) {
          const target = this.state.data.targets.find(item => sameAgentTarget(item, destination));
          const localRecipient = this.workingCopyId && target?.providerId === 'orca' && target.transport === 'local-cli';
          if (!localRecipient && destination.instanceId !== 'webhook' && !destination.instanceId.endsWith('-host')) {
            await this.client.requestJson('/api/agent-targets', { method: 'POST', body: { ideId: destination.instanceId } }, legacyOK);
          }
          this.publish({ ...this.state, data: { ...this.state.data, selectedTarget: target ?? null,
            selectedLabel: target?.label, selectionState: target ? 'selected' : 'none' } });
        }
      }
    } finally {
      if (this.state.selecting) this.publish({ ...this.state, selecting: false });
      if (this.state.protocol === 2 || path !== '/select' || this.refreshAfterFocus || this.revalidating) void this.refresh();
      else this.scheduleRefresh();
    }
  }

  select = (destination: AgentTargetKey) => this.change('/select', { destination });
  selectCurrent = () => this.change('/select', { destination: null });
  request = (requested: boolean) => this.change('/select', { requested });
  bind = (threadId: string) => this.change('/t3code/bind', { threadId });
}

const stores = new WeakMap<DesignClient, Map<string | undefined, AgentDeliveryStore>>();
export function deliveryStore(client: DesignClient, workingCopyId?: string): AgentDeliveryStore {
  let scopes = stores.get(client);
  if (!scopes) { scopes = new Map(); stores.set(client, scopes); }
  let store = scopes.get(workingCopyId);
  if (!store) {
    store = new AgentDeliveryStore(client, workingCopyId);
    scopes.set(workingCopyId, store);
  }
  return store;
}
