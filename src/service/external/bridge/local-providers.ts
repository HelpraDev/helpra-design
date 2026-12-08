import type { AgentTargetKey } from '../../../contracts/agent-providers.js';
import { DesignError } from '../../../contracts/design-error.js';
import { sameAgentTarget } from '../../../shared/agent-dispatch.js';
import { activeOrcaTarget } from '../../agent/legacy-targets.js';
import { discoverExternalOrca, orcaCommand, resolveOrcaCli, sendOrcaComment } from '../../agent/orca.js';
import { orcaAddress, orcaIdentity } from '../../agent/orca-recipient.js';
import { AgentProviderError, type DiscoveredTarget } from '../../agent/provider-contract.js';
import { currentLocalBinding, localContext, localT3 } from './local-binding.js';
import type { Advertisement, BridgeDiscovery, BridgeProject, BridgeWork, DeliveryReport } from './protocol.js';
import { boundedBridgeRoster } from './local-roster.js';
import { bridgeHash } from './targets.js';

type Delivery = Extract<BridgeWork, { kind: 'deliver' }>;
type LocalDelivery = { send(): Promise<DeliveryReport>; finish?(rejected: boolean): Promise<void> };

export const unknownReport: DeliveryReport = { outcome: { status: 'unknown', code: 'delivery_unknown', retry: 'none' } };

const orcaRouting = new Set(['ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE']);

export class LocalBridgeProviders {
  private readonly t3;
  constructor(private readonly origin: string, private readonly directory: string, private readonly env: NodeJS.ProcessEnv) {
    this.t3 = localT3(directory, env);
  }

  private async orca(signal?: AbortSignal, scope?: { workingCopyId: string; instanceId: string; targetRef: string }) {
    const localEnv = Object.fromEntries(Object.entries(this.env).filter(([key]) => !orcaRouting.has(key.toUpperCase())));
    const executable = await resolveOrcaCli(process.platform, localEnv);
    if (!executable) return { rows: [], copies: [], incompleteCopies: [] };
    const command = orcaCommand(executable, localEnv);
    const run: typeof command = (args, signal, kind) => command([...args, '--environment', 'local'], signal, kind);
    const { rows, copies, incompleteCopies } = await discoverExternalOrca(run, this.origin, signal, scope);
    return { copies, incompleteCopies, rows: rows.map(row => {
      const { target } = activeOrcaTarget(row.active, row.state, { ...row, label: row.active.label ?? row.active.currentAgent.agentName });
      const recipient = orcaAddress(orcaIdentity(row.active, true), target.targetRef);
      const identity = bridgeHash([target.providerId, row.worktreeId, target.targetRef,
        ...(typeof recipient === 'string' ? [] : [recipient.bot, recipient.chatId])]);
      return { run, target, identity, workingCopyId: row.workingCopyId, recipient };
    }) };
  }

  private t3Advertisement(row: DiscoveredTarget, project: BridgeProject, root: string): Advertisement | undefined {
    if (!row.target.selectable || !row.identity || !('projectId' in row.identity)) return;
    const { instanceId, targetRef } = row.target;
    return { target: row.target, project, identity: bridgeHash([root, instanceId, targetRef, row.identity.projectId, row.identity.createdAt]) };
  }

  private async t3Targets(projects: readonly BridgeProject[]) {
    const t3 = this.t3;
    if (!t3) return [];
    const bindings = await Promise.all(projects.map(project => currentLocalBinding(this.directory, project).catch(() => undefined)));
    const results = await Promise.all(projects.flatMap((project, index) => {
      const local = bindings[index];
      if (!local) return [];
      return [t3.listTargets(localContext(this.origin, project, local)).then(group => ({
        targets: group.targets.flatMap(row => this.t3Advertisement(row, project, local.root) ?? []),
        discovery: group.provider.state === 'no_threads'
          ? { project, providerId: 't3code', state: 'no_threads' } satisfies BridgeDiscovery : undefined,
      }))];
    }));
    return results.flat();
  }

  async discover(projects: readonly BridgeProject[], signal?: AbortSignal) {
    const [orca, t3] = await Promise.all([this.orca(signal), this.t3Targets(projects)]);
    const advertisements = orca.rows.flatMap(({ target, identity, workingCopyId }) => {
      const project = projects.find(item => item.workingCopyId === workingCopyId);
      return project ? [{ target, identity, project }] : [];
    });
    const discoveries = projects.flatMap((project): BridgeDiscovery[] => {
      if (!orca.copies.includes(project.workingCopyId)) return [];
      const state = orca.incompleteCopies.includes(project.workingCopyId) ? 'discovery_failed'
        : advertisements.some(row => row.project === project) ? 'ready' : 'no_threads';
      return [{ project, providerId: 'orca', state }];
    });
    return boundedBridgeRoster([...advertisements, ...t3.flatMap(result => result.targets)],
      [...discoveries, ...t3.flatMap(result => result.discovery ?? [])]);
  }

  async prepare(work: Delivery, signal?: AbortSignal): Promise<LocalDelivery> {
    const { project, advertisement, payload, attempt } = work;
    const key: AgentTargetKey = advertisement.target;
    if (new URL(payload.deepLink).origin !== this.origin || payload.project.workingCopyId !== project.workingCopyId ||
      payload.targetAgentId !== key.targetRef || payload.host !== 'local-cli') throw new AgentProviderError('protocol_mismatch', 'none');
    if (key.providerId === 'orca') {
      const { rows } = await this.orca(signal, { ...key, workingCopyId: project.workingCopyId });
      const orca = rows.find(row => sameAgentTarget(key, row.target))
        ?? (key.instanceId === 'orca' ? rows.find(row => row.target.targetRef === key.targetRef && row.identity === advertisement.identity) : undefined);
      if (!orca) throw new AgentProviderError('target_unavailable');
      if (orca.identity !== advertisement.identity) throw new AgentProviderError('target_changed', 'none');
      return { send: async () => {
        try {
          const { messageId, evidence } = await sendOrcaComment(orca.run, this.directory, orca.recipient, payload);
          return { outcome: { status: 'accepted', externalMessageId: messageId?.slice(0, 220) }, evidence };
        } catch (error) {
          return error instanceof DesignError ? { outcome: { status: 'failed', code: 'delivery_failed', retry: 'same-target' } } : unknownReport;
        }
      } };
    }
    const local = await currentLocalBinding(this.directory, project);
    if (!this.t3 || !local) throw new AgentProviderError('project_unbound');
    const target = await this.t3.resolveTarget(key, localContext(this.origin, project, local));
    if (this.t3Advertisement(target, project, local.root)?.identity !== advertisement.identity) {
      throw new AgentProviderError('target_changed', 'none');
    }
    const prepared = await target.prepare(payload, attempt);
    return { finish: prepared.finish, send: async () => {
      const outcome = await prepared.send();
      return 'deferred' in outcome ? unknownReport : { outcome, evidence: prepared.evidence };
    } };
  }
}
