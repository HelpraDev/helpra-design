import type { BridgePresence } from '../../../contracts/bridge.js';
import type { AgentTargetKey, SessionIde } from '../../../contracts/agent-providers.js';
import type { SelectAgentTarget } from '../../../contracts/agent-delivery.js';
import { DesignError } from '../../../contracts/design-error.js';
import { agentTargetIdentity, sameAgentTarget } from '../../../shared/agent-dispatch.js';
import { authorize, forbidden, permits, unavailableTarget } from '../policy.js';
import type { ResourceOwners } from '../resource-owner.js';
import type { ExternalStore } from '../store.js';
import type { ExternalSubjects, Subject } from '../subjects.js';
import type { WriteFence } from '../write-fence.js';
import { sameProject, type BridgeProject, type SavedBridgeTarget } from './protocol.js';
import type { BridgeStreams } from './stream.js';
import { bridgeHash, bridgeTargetSelection, publicTarget, scopedTargets, selectionIdentity } from './targets.js';

export class BridgeAccess {
  constructor(private readonly ports: {
    origin: string; store: ExternalStore; subjects: ExternalSubjects; owners: ResourceOwners; streams: BridgeStreams; writes: WriteFence;
  }) {}

  async browser(principal: Subject) {
    if (principal.kind !== 'human') throw forbidden();
    return this.ports.subjects.refresh(principal, 'http', principal.tabKey);
  }

  async project(subject: Subject, workingCopyId: string, write: boolean) {
    const target = await this.ports.owners.target(subject, { workingCopyId });
    authorize(subject, write ? 'design_reply_comment' : 'design_list_comments', target);
    return target;
  }

  async verifyProjects(subject: Subject, projects: BridgeProject[]): Promise<void> {
    for (const project of projects) {
      if (!sameProject(project, await this.project(subject, project.workingCopyId, true))) throw unavailableTarget();
    }
  }

  async projects(subject: Subject): Promise<BridgeProject[]> {
    return (await this.ports.owners.index(subject)).visible.filter(row => permits(subject, 'design_reply_comment', row))
      .map(({ projectKey, workingCopyId }) => ({ projectKey, workingCopyId }));
  }

  private async live(subject: Subject) {
    const { store, origin, streams } = this.ports;
    const rows = await store.bridge({ action: 'presence', ownerId: subject.userId, origin, now: Date.now() });
    return rows.filter(row => streams.isLive(row));
  }

  async presence(principal: Subject): Promise<BridgePresence> {
    const subject = await this.browser(principal);
    const [rows, projects] = await Promise.all([this.live(subject), this.projects(subject)]);
    const accessible = (row: typeof rows[number]) => row.targets.filter(({ project }) =>
      project && projects.some(choice => sameProject(choice, project)));
    const targets = rows.flatMap(row => accessible(row).map(advertisement => publicTarget({ ...row, advertisement })));
    const connected = rows.length > 0;
    return {
      origin: this.ports.origin, connected, reason: !connected ? 'offline' : targets.length ? 'ready' : 'no-ide',
      devices: rows.map(row => ({ installId: row.installId, deviceLabel: row.deviceLabel, lastSeenAt: new Date(row.lastSeen).toISOString(),
        providers: [...new Set(accessible(row).map(({ target }) => target.providerId))].filter(id => id === 't3code' || id === 'orca') })),
      targets: [...new Map(targets.map(target => [agentTargetIdentity(target), target])).values()],
    };
  }

  private async roster(subject: Subject, project: BridgeProject) {
    const leases = await this.live(subject);
    const targets: SavedBridgeTarget[] = leases.flatMap(row => row.targets.filter(value => value.project && sameProject(value.project, project))
      .map(advertisement => ({ ownerId: row.ownerId, installId: row.installId, credentialRef: row.credentialRef,
        generation: row.generation, deviceLabel: row.deviceLabel, advertisement })));
    return { targets, discoveries: this.ports.streams.discoveries(leases, project) };
  }

  async targets(subject: Subject, project: BridgeProject) {
    return (await this.roster(subject, project)).targets;
  }

  private scope(subject: Subject, { projectKey, workingCopyId }: BridgeProject) {
    return { ownerId: subject.userId, tabKey: bridgeHash([subject.credentialId, subject.tabKey]), projectKey, workingCopyId };
  }

  selection(subject: Subject, project: BridgeProject) {
    return this.ports.store.bridge({ action: 'selection', ...this.scope(subject, project) });
  }

  async list(principal: Subject, workingCopyId: string, sessionIde?: SessionIde) {
    const subject = await this.browser(principal);
    const project = await this.project(subject, workingCopyId, true);
    const [{ targets, discoveries }, selection] = await Promise.all([this.roster(subject, project), this.selection(subject, project)]);
    return scopedTargets(targets, selection, sessionIde, discoveries);
  }

  select(principal: Subject, workingCopyId: string, input: SelectAgentTarget, sessionIde?: SessionIde) {
    return this.ports.writes.run(async () => {
      const subject = await this.browser(principal);
      const project = await this.project(subject, workingCopyId, true);
      const { targets, discoveries } = await this.roster(subject, project);
      const scope = this.scope(subject, project);
      const current = await this.selection(subject, project);
      const target = input.destination ? targets.find(row => row.advertisement.target.selectable &&
        sameAgentTarget(publicTarget(row), input.destination)) : undefined;
      if (input.destination && !target) throw unavailableTarget();
      const destination = input.destination === undefined ? current?.destination ?? null
        : input.destination && target ? { key: input.destination, identity: selectionIdentity(target) } : null;
      const label = target?.advertisement.target.label ?? (input.destination === undefined ? current?.label ?? null : null);
      const value = { version: input.expectedSelectionVersion + 1, requested: input.requested ?? current?.requested ?? true, destination, label };
      if (!await this.ports.store.bridge({ action: 'select', ...scope, value, expectedVersion: input.expectedSelectionVersion, now: Date.now() })) {
        throw new DesignError('source_conflict', 'The target selection changed.');
      }
      return scopedTargets(targets, value, sessionIde, discoveries);
    });
  }

  async destination(subject: Subject, project: BridgeProject, key: AgentTargetKey, sessionIde?: SessionIde) {
    const [{ targets, discoveries }, selection] = await Promise.all([this.roster(subject, project), this.selection(subject, project)]);
    const { active } = bridgeTargetSelection(targets, selection, sessionIde, discoveries);
    if (!active || !sameAgentTarget(active.target, key)) throw unavailableTarget();
    return active.row;
  }
}
