import { useState, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { agentDeliveryReceiptSchema, agentDeliveryStatusesSchema } from '../contracts/agent-delivery.js';
import type { AgentTarget, AgentTargetKey } from '../contracts/agent-providers.js';
import { agentDispatchSchema } from '../contracts/agent-targets.js';
import type { Thread } from '../contracts/review.js';
import type { AgentCommentDispatchPayload, HelpraDesignHostBridge } from '../embed/types.js';
import { keyOfTarget, sameAgentTarget } from '../shared/agent-dispatch.js';
import { ideProvider } from '../shared/ide-selection.js';
import type { DesignClient } from './api.js';
import { deliveryFailureKey, rememberCommentDelivery, setDeliveryFailure, startDeliveryRequest, type DeliveryIntent } from './commentDeliveryFailures.js';
import { deliveryStore, emptyDeliveryState, legacyUiTarget } from './agentDeliveryStore.js';
import { publicSandbox } from './publicSandbox.js';
import { explicitIde, sessionIdePreference } from './sessionIdePreference.js';

const empty = () => emptyDeliveryState;
const noHost = () => null;
const subscribe = () => () => {};
const autoIde = () => 'auto' as const;

function matchingNative(native: AgentTarget, service: AgentTarget) {
  return native.instanceId === 'orca-host' && service.providerId === 'orca' && service.selectable &&
    service.transport === 'local-cli' && service.instanceId.startsWith('worktree-') && native.targetRef === service.targetRef;
}

export function useNativeAgent(client?: DesignClient) {
  const host = useSyncExternalStore(client?.host?.subscribe ?? subscribe, client?.host?.snapshot ?? noHost, noHost);
  const active = host?.capabilities.sendToAgent ? host.activeAgent : undefined;
  const native = active && host ? legacyUiTarget({
    providerId: 'host', instanceId: host.host === 'orca' ? 'orca-host' : 'desktop-host', targetRef: active.id,
  }, active.name) : undefined;
  return { native, host };
}

export function useAgentDelivery(client?: DesignClient, workingCopyId?: string, enabled = true, { canvasTask = false, poll = true } = {}) {
  const personal = client?.identity?.mode === 'external';
  const store = !publicSandbox && client && enabled ? deliveryStore(client, workingCopyId) : undefined;
  const listen = poll ? store?.subscribe : store?.subscribeWithoutPolling;
  const snapshot = useSyncExternalStore(listen ?? subscribe, store?.snapshot ?? empty, empty);
  const { data, protocol } = snapshot;
  const preference = client && !publicSandbox ? sessionIdePreference(client) : undefined;
  const sessionIde = useSyncExternalStore(preference?.subscribe ?? subscribe, preference?.snapshot ?? autoIde, autoIde);
  const preferred = explicitIde(sessionIde);
  const selecting = snapshot.selecting || protocol === 2 && snapshot.sessionIde !== sessionIde;
  const { native, host } = useNativeAgent(store && !canvasTask ? client : undefined);
  const explicitSelection = data.selectionState === 'selected';
  const ambiguousOrca = data.targets.filter(item => item.providerId === 'orca' && item.selectable).length > 1;
  const matchingServiceAgent = native && data.targets.find(item => matchingNative(native, item));
  // The native snapshot describes the IDE's active chat, which can belong to another canvas.
  const scopedNative = native?.instanceId === 'orca-host' && workingCopyId;
  const verifiedNative = !scopedNative || protocol === 2 && matchingServiceAgent;
  const canonical = matchingServiceAgent && (ambiguousOrca || explicitSelection && sameAgentTarget(matchingServiceAgent, data.selectedTarget));
  const nativeChoice = native && verifiedNative && !canonical ? native : undefined;
  const withNative = (targets: readonly AgentTarget[]) => nativeChoice
    ? [nativeChoice, ...targets.filter(item => !matchingNative(nativeChoice, item))] : targets;
  const targets = canvasTask ? data.targets.filter(item => (item.providerId === 'orca' || item.providerId === 't3code') &&
    (item.transport === 'local-cli' || item.transport === 'personal-bridge'))
    : withNative(data.targets);
  const connectedTargets = !canvasTask && snapshot.retainedTargets ? withNative(snapshot.retainedTargets) : targets;
  const t3 = data.providers.find(provider => provider.providerId === 't3code');
  const orcaDiscoveryIncomplete = data.providers.some(provider => provider.providerId === 'orca' && provider.state === 'discovery_failed');
  const hasT3 = Boolean(t3 && t3.state !== 'not_installed') || data.selectedTarget?.providerId === 't3code';
  const [legacyRequested, setLegacyRequested] = useState(true);
  const selected = data.selectionState === 'stale' ? undefined : targets.find(item => sameAgentTarget(item, data.selectedTarget));
  const nativeDefault = nativeChoice && !explicitSelection && data.selectionState !== 'stale' &&
    (!scopedNative || data.targets.some(item => sameAgentTarget(item, data.selectedTarget) && matchingNative(nativeChoice, item))) &&
    (nativeChoice.instanceId !== 'orca-host' || !ambiguousOrca && !orcaDiscoveryIncomplete) &&
    (!preferred || ideProvider(nativeChoice) === preferred);
  const target = selecting ? undefined : nativeDefault ? nativeChoice : selected;
  const available = targets.some(item => item.selectable);
  const checked = Boolean(target?.selectable && (personal || hasT3 ? data.requested : legacyRequested));
  const activeProtocol = protocol ?? (nativeChoice ? 1 : undefined);
  const followsCurrent = sessionIde === 'auto' && (data.selectionState === 'default' || data.selectionState === 'none');
  const current = protocol === 2 && client?.identity?.mode === 'local' && workingCopyId && store ? {
    label: data.currentOrcaLabel ?? (followsCurrent ? target?.label : undefined),
    selected: followsCurrent,
    select: store.selectCurrent,
  } : undefined;

  const followCurrent = current?.selected && target && (target.instanceId === 'orca-host' ||
    target.providerId === 'orca' && target.transport === 'local-cli') ? true : undefined;

  function prepareSend(explicit = false): DeliveryIntent | undefined {
    if ((!explicit && !checked) || !target?.selectable || !activeProtocol) return undefined;
    if (activeProtocol === 2) return { version: 2, destination: keyOfTarget(target), sessionIde, followCurrent };
    return { version: 1, destination: target.providerId === 'host'
      ? { hostTarget: target.targetRef, hostKind: host?.host ?? 'desktop' }
      : { ideId: target.instanceId, targetRef: target.targetRef } };
  }

  return {
    protocol: activeProtocol, data, targets, connectedTargets, target, current, t3, hasT3, orcaDiscoveryIncomplete, available, checked, prepareSend, followCurrent, selecting, personal, sessionIde,
    local: Boolean(store && client?.identity?.mode === 'local'),
    watchPicker: store?.watchPicker,
    refresh: (revalidate = false) => store?.refresh(revalidate),
    select: (target: AgentTarget) => store?.select(keyOfTarget(target)) ?? Promise.resolve(),
    bind: (threadId: string) => store?.bind(threadId) ?? Promise.resolve(),
    setRequested: (value: boolean) => personal || hasT3 ? store?.request(value) : setLegacyRequested(value),
  };
}

export const nativePayload = {
  // The authenticated control origin validates all payload fields before returning them.
  payload: z.custom<AgentCommentDispatchPayload>(value => Boolean(value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 1)).optional(),
  attempt: z.number().int().positive().optional(),
};
const commentNativeResult = { ...nativePayload, explicitNativeRetry: z.literal(true).optional() };
const resultV1 = z.object({ dispatch: agentDispatchSchema, ...commentNativeResult });
const resultV2 = z.strictObject({ dispatch: agentDeliveryReceiptSchema, ...commentNativeResult });

export function refreshRejectedAgentTarget(client: DesignClient, workingCopyId: string, destination: AgentTargetKey, code?: string) {
  if (client.identity?.mode === 'local' && ideProvider(destination) === 'orca' &&
    (code === 'target_changed' || code === 'target_unavailable' || code === 'agent_unavailable')) {
    void deliveryStore(client, workingCopyId).refresh(true);
  }
}

export function captureNativeOrcaSelection(client: DesignClient, workingCopyId: string) {
  const store = deliveryStore(client, workingCopyId);
  const initial = store.snapshot();
  return (payload: AgentCommentDispatchPayload) => {
    if (payload.host !== 'orca' || initial.protocol !== 2) return true;
    if (initial.data.selectionState === 'selected' && initial.data.selectedTarget?.instanceId === 'orca-host' &&
      initial.data.selectedTarget.targetRef === payload.targetAgentId) return true;
    const current = store.snapshot();
    const matches = !current.selecting && current.sessionIde === initial.sessionIde && current.data.selectionState === 'default' &&
      initial.data.selectionState === 'default' && current.data.selectedTarget?.targetRef === payload.targetAgentId &&
      sameAgentTarget(initial.data.selectedTarget, current.data.selectedTarget);
    if (!matches) void store.refresh(true);
    return matches;
  };
}

export async function sendSavedThread(client: DesignClient, workingCopyId: string, threadId: string, messageId: string, intent: DeliveryIntent | undefined) {
  if (publicSandbox || !intent) return;
  try { await dispatchSaved(client, workingCopyId, threadId, messageId, intent.version, intent); }
  catch { /* The discussion shows the retained delivery intent. */ }
}

export function sendCreatedComment(client: DesignClient, workingCopyId: string, thread: Thread, intent: DeliveryIntent | undefined) {
  const original = thread.messages[0];
  return original && sendSavedThread(client, workingCopyId, thread.id, original.id, intent);
}

export async function dispatchSaved(
  client: DesignClient, workingCopyId: string, threadId: string, messageId: string,
  version: 1 | 2, intent?: DeliveryIntent, retry?: boolean,
) {
  if (import.meta.env.HELPRA_PUBLIC_SANDBOX === "true") throw new Error("Agent delivery is unavailable in the public sandbox");
  const key = deliveryFailureKey(workingCopyId, threadId, messageId, client.personalOwnerId);
  const request = startDeliveryRequest(key);
  if (intent) setDeliveryFailure(key, intent);
  const path = '/api/comments/' + encodeURIComponent(threadId) + '/dispatch-agent';
  const common = { workingCopyId, messageId, retry };
  const submitting = { method: 'POST' as const, signal: AbortSignal.timeout(30_000), agentRuntimeStatus: retry ? 2 as const : undefined };
  const currentNativeSelection = captureNativeOrcaSelection(client, workingCopyId);
  try {
    const result = version === 2
      ? await client.requestJson(path, { ...submitting, agentContract: 2,
        sessionIde: intent?.version === 2 ? intent.sessionIde : undefined,
        followCurrent: !retry && intent?.version === 2 && intent.followCurrent, body: { ...common,
          ...(intent?.version === 2 ? { destination: intent.destination } : {}) } }, resultV2)
      : await client.requestJson(path, { ...submitting, body: { ...common, ...(intent?.version === 1 ? intent.destination : {}) } }, resultV1);
    const explicitNativeRetry = retry === true && result.explicitNativeRetry === true;
    const receipt = result.payload && result.attempt && (!('destination' in result.dispatch) || result.dispatch.destination.providerId === 'host')
      ? await sendNative(client, result.payload, result.attempt, explicitNativeRetry || currentNativeSelection(result.payload))
      : result.dispatch;
    if (request.isActive()) {
      rememberCommentDelivery(key, receipt);
      setDeliveryFailure(key);
      if ('delivery' in receipt && receipt.delivery.phase === 'settled') {
        refreshRejectedAgentTarget(client, workingCopyId, receipt.destination, receipt.delivery.code);
      }
    }
    return receipt;
  } finally {
    request.finish();
  }
}

const commentStatusesSchema = z.union([agentDeliveryStatusesSchema, z.array(z.object({ messageId: z.string(), dispatch: agentDispatchSchema }))]);

export async function readCommentDeliveryStatuses(client: DesignClient, workingCopyId: string, threadId: string, signal?: AbortSignal) {
  const path = '/api/working-copies/' + encodeURIComponent(workingCopyId) + '/comments/' + encodeURIComponent(threadId) + '/dispatches';
  return client.requestJson(path, { method: 'GET', agentContract: 2, signal }, commentStatusesSchema);
}

async function nativeDeliveryOutcome(bridge: HelpraDesignHostBridge, payload: AgentCommentDispatchPayload) {
  const uncertain = { delivered: false, uncertain: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof uncertain>(resolve => { timer = setTimeout(() => resolve(uncertain), 15_000); });
  try {
    return await Promise.race([bridge.sendToAgent(payload).then(
      reply => ({ delivered: reply.delivered === true, messageId: reply.messageId?.slice(0, 200) }),
    ), deadline]);
  } catch { return uncertain; }
  finally { clearTimeout(timer); }
}

export async function sendNative(client: DesignClient, payload: AgentCommentDispatchPayload, attempt: number, permitted: boolean) {
  const host = client.host?.snapshot();
  const outcome = permitted && client.host && host?.capabilities.sendToAgent && host.host === payload.host
    && host.activeAgent?.id === payload.targetAgentId
    ? await nativeDeliveryOutcome(client.host.bridge, payload)
    : { delivered: false };
  return client.requestJson('/api/agent-dispatch/' + payload.dispatchId + '/result', {
    method: 'POST', body: { ...outcome, attempt }, signal: AbortSignal.timeout(10_000),
  }, agentDispatchSchema);
}
