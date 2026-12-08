import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import type { AgentConnector, DiscoveredTarget, ResolvedAgentTarget } from './provider-contract.js';
import { AgentProviderError } from './provider-contract.js';
import type { ActiveAgentTarget } from '../../contracts/agent-targets.js';
import type { AgentTargetKey } from '../../contracts/agent-providers.js';
import { DesignError } from '../../contracts/common.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { legacyKey, legacyTarget } from './legacy-targets.js';
import type { OrcaProvider } from './orca-provider.js';
import { botChatSchema, orcaSessionId, sameOrcaIdentity, terminalRef, type OrcaIdentity, type OrcaProvenance } from './orca-recipient.js';
import { deliverWebhook } from './payload.js';

export const bridgeRegistrationSchema = z.strictObject({
  bridgeId: z.uuid({ version: 'v4' }),
  agentName: z.string().min(1).max(120),
  targetRef: z.string().min(1).max(200),
  botChat: botChatSchema.optional(),
  standalone: z.literal(true).optional(),
}).refine(item => !item.botChat || !item.standalone && item.targetRef === 'orca_session_id:' + item.botChat.chatId)
  .refine(item => !item.standalone || terminalRef.test(item.targetRef) || orcaSessionId(item.targetRef, undefined) !== undefined);
export const dispatchResultSchema = z.strictObject({
  attempt: z.number().int().positive(),
  delivered: z.boolean(),
  messageId: z.string().max(200).optional(),
  uncertain: z.boolean().optional(),
});
export type LegacyOutcome = z.infer<typeof dispatchResultSchema>;
type BridgeRegistration = z.infer<typeof bridgeRegistrationSchema>;
type Bridge = BridgeRegistration & { response: ServerResponse; identity: OrcaIdentity };

function registrationIdentity(registration: BridgeRegistration): OrcaIdentity | undefined {
  if (registration.botChat) return { orcaBotChat: registration.botChat };
  if (registration.standalone || terminalRef.test(registration.targetRef)) return { orcaStandalone: 'bridge' };
}
export type WebhookChannel = { url: string; secret: string };

export function hostName(instanceId: string): 'Orca' | 'Desktop' { return instanceId === 'orca-host' ? 'Orca' : 'Desktop'; }
export function hostConnector(orcaProvider: Pick<OrcaProvider, 'verifyNativeTarget' | 'resolveTarget'>): AgentConnector {
  return {
    providerId: 'host',
    async listTargets() { return { provider: { providerId: 'host', state: 'no_threads' }, targets: [] }; },
    async resolveTarget(key, context, identity) {
      const orca = key.instanceId === 'orca-host';
      if (!context.hostEnabled || key.targetRef.length > 200 ||
        (!orca && key.instanceId !== 'desktop-host')) {
        throw new AgentProviderError('target_unavailable');
      }
      if (orca && context.requireOrcaDefault) {
        // The browser bridge cannot check Orca tab focus when it accepts a handoff.
        const resolved = await orcaProvider.resolveTarget({ ...key, providerId: 'orca', instanceId: context.orcaWorktree ?? 'orca' },
          context, identity);
        if (!resolved.canonicalKey || resolved.payloadHost !== 'local-cli') throw new AgentProviderError('target_unavailable');
        return { ...resolved, target: { ...resolved.target, ...key } };
      }
      const proof = orca ? await orcaProvider.verifyNativeTarget(key, context, identity) : {};
      return {
        ...legacyTarget(key, hostName(key.instanceId)),
        ...proof,
        payloadHost: orca ? 'orca' : 'desktop',
        prepare: async payload => ({ send: async () => ({ deferred: 'host-bridge', payload }) }),
      };
    },
  };
}

export class LegacyChannels {
  private readonly bridges = new Map<string, Bridge>();
  readonly webhookTargetRef?: string;

  constructor(readonly webhook?: WebhookChannel) {
    if (webhook) this.webhookTargetRef = 'wh_' + createHash('sha256').update(new URL(webhook.url).href).digest('hex');
  }

  activeBridges(): (ActiveAgentTarget & OrcaProvenance)[] {
    return [...this.bridges.values()].map((bridge): ActiveAgentTarget & OrcaProvenance => {
      const target: ActiveAgentTarget = {
        ideId: 'orca-' + bridge.bridgeId, ideLabel: 'Orca', hasOpenAgent: true, isSelectedForSession: false,
        currentAgent: { targetRef: bridge.targetRef, agentName: bridge.agentName },
      };
      return 'orcaBotChat' in bridge.identity ? { ...target, botChat: { ...bridge.identity.orcaBotChat, home: false } }
        : { ...target, standalone: true };
    });
  }

  private recipientBridge(targetId: string, targetRef: string, identity: OrcaIdentity) {
    const bridge = this.bridges.get(targetId.slice(5));
    return bridge?.targetRef === targetRef && sameOrcaIdentity(identity, bridge.identity) ? bridge : undefined;
  }

  hasBridge(targetId: string, targetRef: string, identity: OrcaIdentity): boolean {
    return Boolean(this.recipientBridge(targetId, targetRef, identity));
  }

  bridgeIdentity(targetId: string, targetRef: string): OrcaIdentity | undefined {
    const bridge = this.bridges.get(targetId.slice(5));
    return bridge?.targetRef === targetRef ? bridge.identity : undefined;
  }

  offer(targetId: string, targetRef: string, payload: AgentCommentDispatchPayload, attempt: number, identity: OrcaIdentity): boolean {
    const bridge = this.recipientBridge(targetId, targetRef, identity);
    if (!bridge || bridge.response.writableEnded || bridge.response.writableNeedDrain || bridge.response.destroyed) return false;
    bridge.response.write('event: comment\ndata: ' + JSON.stringify({ attempt, payload }) + '\n\n');
    return true;
  }

  resolveBridge(active: DiscoveredTarget & { identity: OrcaIdentity }): ResolvedAgentTarget {
    const { instanceId, targetRef } = active.target;
    return {
      ...active, payloadHost: 'local-cli',
      prepare: async (payload, attempt) => ({
        send: async () => this.offer(instanceId, targetRef, payload, attempt, active.identity) ? { deferred: 'orca-bridge' }
          : { status: 'failed', code: 'delivery_failed', retry: 'same-target' },
      }),
    };
  }

  webhookConnector(): AgentConnector {
    return {
      providerId: 'webhook',
      listTargets: async () => {
        const ref = this.webhookTargetRef;
        return { provider: { providerId: 'webhook', state: ref ? 'ready' : 'no_threads' },
          targets: ref ? [legacyTarget(legacyKey('webhook', ref), 'Webhook')] : [] };
      },
      resolveTarget: key => this.resolveWebhook(key),
    };
  }

  private async resolveWebhook(key: AgentTargetKey): Promise<ResolvedAgentTarget> {
    const config = this.webhook;
    if (!config || key.instanceId !== 'webhook' || key.targetRef !== this.webhookTargetRef) {
      throw new AgentProviderError('target_unavailable');
    }
    return {
      ...legacyTarget(key, 'Webhook'), payloadHost: 'remote-webhook', prepare: async payload => ({
        send: async () => {
          try { return { status: 'accepted', externalMessageId: await deliverWebhook(config, payload) }; }
          catch { return { status: 'failed', code: 'delivery_failed', retry: 'same-target' }; }
        },
      }),
    };
  }

  register(registration: BridgeRegistration, response: ServerResponse): boolean {
    const identity = registrationIdentity(registration);
    if (!identity) {
      const prior = this.bridges.get(registration.bridgeId);
      this.bridges.delete(registration.bridgeId);
      prior?.response.end();
      return false;
    }
    if (!this.bridges.has(registration.bridgeId) && this.bridges.size >= 16) {
      throw new DesignError('resource_limit', 'Bridge connection capacity is full');
    }
    this.bridges.get(registration.bridgeId)?.response.end();
    const bridge = { ...registration, response, identity };
    this.bridges.set(bridge.bridgeId, bridge);
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    response.write(': connected\n\n');
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(interval);
      if (this.bridges.get(bridge.bridgeId) === bridge) this.bridges.delete(bridge.bridgeId);
    };
    const interval = setInterval(() => {
      if (response.writableEnded || response.destroyed) { cleanup(); return; }
      if (response.writableNeedDrain) response.end();
      else response.write(': heartbeat\n\n');
    }, 10_000);
    interval.unref();
    response.once('close', cleanup);
    response.once('error', cleanup);
    response.once('finish', cleanup);
    return true;
  }

  close(): void {
    for (const bridge of this.bridges.values()) bridge.response.end();
    this.bridges.clear();
  }
}
