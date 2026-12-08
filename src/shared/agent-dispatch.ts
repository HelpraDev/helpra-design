import type { AgentDeliveryState, ConnectorOutcome } from '../contracts/agent-delivery.js';
import type { AgentTarget, AgentTargetKey } from '../contracts/agent-providers.js';
import type { AgentDispatch } from '../contracts/agent-targets.js';

export function sameAgentTarget(left: AgentTargetKey | null | undefined, right: AgentTargetKey | null | undefined): boolean {
  return Boolean(left && right && left.providerId === right.providerId
    && left.instanceId === right.instanceId && left.targetRef === right.targetRef);
}

export function agentTargetIdentity(target: AgentTargetKey): string {
  return JSON.stringify([target.providerId, target.instanceId, target.targetRef]);
}

export function keyOfTarget(target: AgentTargetKey): AgentTargetKey {
  const { providerId, instanceId, targetRef } = target;
  return { providerId, instanceId, targetRef };
}

export function canonicalOrcaTarget(targets: readonly AgentTarget[], legacy: AgentTargetKey | undefined): AgentTarget | undefined {
  if (legacy?.providerId !== 'orca' || legacy.instanceId !== 'orca') return;
  const exact = targets.filter(target => target.providerId === 'orca' && target.transport === 'local-cli' &&
    target.selectable && target.instanceId.startsWith('worktree-') && target.project.match === 'exact' && target.targetRef === legacy.targetRef);
  return exact.length === 1 ? exact[0] : undefined;
}

export function settledDelivery(outcome: ConnectorOutcome): AgentDeliveryState {
  if ('retry' in outcome) return { phase: 'settled', status: outcome.status, code: outcome.code, retryable: outcome.retry === 'same-target' };
  return { phase: 'settled', ...outcome, retryable: false };
}

export function canRetryDelivery(delivery: AgentDeliveryState): boolean {
  return delivery.phase === 'settled' && delivery.status === 'failed' && delivery.retryable;
}

export function blocksReplyDelivery(dispatch: AgentDispatch | { delivery: AgentDeliveryState }): boolean {
  return 'delivery' in dispatch
    ? dispatch.delivery.phase !== 'settled' || dispatch.delivery.status !== 'failed'
    : dispatch.status !== 'failed' || dispatch.errorCode === 'delivery_unknown';
}

export function confirmsReplyDelivery(dispatch: AgentDispatch | { delivery: AgentDeliveryState }): boolean {
  if (!('delivery' in dispatch)) return dispatch.status === 'delivered';
  const { delivery } = dispatch;
  return delivery.phase === 'settled' && (delivery.status === 'accepted' || delivery.status === 'queued');
}

export function toLegacyDispatch(delivery: AgentDeliveryState): Pick<AgentDispatch, 'status' | 'errorCode' | 'externalMessageId'> {
  if (delivery.phase !== 'settled') return { status: 'queued' };
  if (delivery.status === 'accepted' || delivery.status === 'queued') {
    return { status: 'delivered', ...(delivery.externalMessageId ? { externalMessageId: delivery.externalMessageId } : {}) };
  }
  return { status: 'failed', errorCode: delivery.status === 'unknown' ? 'delivery_unknown' : delivery.code ?? 'delivery_failed' };
}
