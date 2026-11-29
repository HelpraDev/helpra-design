import { publicSandbox } from './publicSandbox.js';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { agentDispatchSchema, agentTargetsSchema, type AgentTargets, type DispatchDestination } from '../contracts/agent-targets.js';
import type { Thread } from '../contracts/review.js';
import type { AgentCommentDispatchPayload } from '../embed/types.js';
import type { DesignClient } from './api.js';
import { deliveryFailureKey, setDeliveryFailure } from './commentDeliveryFailures.js';

const empty: AgentTargets = { status: 'none', selectedIdeId: null, activeIdeTargets: [] };
const snapshot = () => null;
const subscribe = () => () => {};
const ok = z.object({ ok: z.literal(true) });
const resultSchema = z.object({
  dispatch: agentDispatchSchema,
  // The authenticated control origin has already validated the project and message.
  payload: z.custom<AgentCommentDispatchPayload>(value => Boolean(value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 1)).optional(),
  attempt: z.number().int().positive().optional(),
});

export function useAgentTargets(client: DesignClient, enabled = true) {
  const [state, setState] = useState(empty);
  const [selecting, setSelecting] = useState(false);
  const host = useSyncExternalStore(client.host?.subscribe ?? subscribe, client.host?.snapshot ?? snapshot);
  const native = host?.capabilities.sendToAgent && host.activeAgent ? host.activeAgent : null;
  const hostDestination = !publicSandbox && native && host ? {
    ideId: 'host-bridge', ideLabel: host.host === 'orca' ? 'Orca' : 'Desktop',
    hasOpenAgent: true as const, isSelectedForSession: true,
    currentAgent: { targetRef: native.id, agentName: native.name },
  } : null;
  useEffect(() => {
    if (publicSandbox || !enabled || host) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await client.requestJson('/api/agent-targets', { method: 'GET', signal: controller.signal }, agentTargetsSchema);
        if (!controller.signal.aborted) setState(result);
      } catch {
        if (!controller.signal.aborted) setState(empty);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 3200);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [client, enabled, host]);

  const targets: AgentTargets = host ? (hostDestination
    ? { status: 'detected', selectedIdeId: hostDestination.ideId, activeIdeTargets: [hostDestination] } : empty) : state;

  async function select(ideId: string) {
    if (selecting || host) return;
    setSelecting(true);
    try {
      await client.requestJson('/api/agent-targets', { method: 'POST', body: { ideId } }, ok);
      setState(previous => ({
        ...previous, selectedIdeId: ideId,
        activeIdeTargets: previous.activeIdeTargets.map(item => ({ ...item, isSelectedForSession: item.ideId === ideId })),
      }));
    } finally { setSelecting(false); }
  }

  return { targets, select, selecting, hostDestination, host };
}

export const useAgentDelivery: typeof useServiceAgentDelivery = publicSandbox
  ? () => ({
    targets: empty, selecting: false, hostDestination: null, host: null,
    target: undefined, checked: false, setRequested: () => undefined,
    select: () => Promise.resolve(), send: () => Promise.resolve(),
  })
  : useServiceAgentDelivery;

function useServiceAgentDelivery(client: DesignClient, enabled = true) {
  const selection = useAgentTargets(client, enabled);
  const [requested, setRequested] = useState(true);
  const [preferWebhook, setPreferWebhook] = useState(false);
  const ide = selection.targets.activeIdeTargets.find(item => item.ideId === selection.targets.selectedIdeId);
  const webhook = selection.targets.webhook;
  const target = webhook && (preferWebhook || !ide)
    ? { ideId: 'webhook', ideLabel: 'Webhook', targetRef: webhook.targetRef }
    : ide && { ideId: ide.ideId, ideLabel: ide.ideLabel, targetRef: ide.currentAgent.targetRef };

  return {
    ...selection, target, checked: Boolean(target && requested), setRequested,
    async select(ideId: string) {
      if (ideId !== 'webhook') await selection.select(ideId);
      setPreferWebhook(ideId === 'webhook');
    },
    async send(workingCopyId: string, thread: Thread) {
      const message = thread.messages.at(-1);
      if (!target || !requested || !message) return;
      try {
        await dispatchSaved(client, workingCopyId, thread.id, message.id, selection.hostDestination && selection.host
          ? { hostTarget: selection.hostDestination.currentAgent.targetRef, hostKind: selection.host.host }
          : { ideId: target.ideId, targetRef: target.targetRef });
      } catch {
        // The saved message presents the retained delivery intent and its retry action.
      }
    },
  };
}

export async function dispatchSaved(
  client: DesignClient, workingCopyId: string, threadId: string, messageId: string,
  options: DispatchDestination & { retry?: boolean },
) {
  const key = deliveryFailureKey(workingCopyId, threadId, messageId);
  const { retry, ...destination } = options;
  try {
    const result = await client.requestJson('/api/comments/' + encodeURIComponent(threadId) + '/dispatch-agent', {
      method: 'POST', body: { workingCopyId, messageId, retry, ...destination },
    }, resultSchema);
    const receipt = result.payload && result.attempt
      ? await sendNative(client, result.payload, result.attempt)
      : result.dispatch;
    setDeliveryFailure(key);
    return receipt;
  } catch (error) {
    if (destination.ideId || destination.hostTarget) setDeliveryFailure(key, destination);
    throw error;
  }
}

async function sendNative(client: DesignClient, payload: AgentCommentDispatchPayload, attempt: number) {
  const host = client.host?.snapshot();
  const outcome = client.host && host?.capabilities.sendToAgent && host.host === payload.host
    && host.activeAgent?.id === payload.targetAgentId
    ? await client.host.bridge.sendToAgent(payload).then(
      reply => ({ delivered: reply.delivered === true, messageId: reply.messageId?.slice(0, 200) }),
      () => ({ delivered: false, uncertain: true }),
    )
    : { delivered: false };
  return client.requestJson('/api/agent-dispatch/' + payload.dispatchId + '/result', {
    method: 'POST', body: { ...outcome, attempt },
  }, agentDispatchSchema);
}
