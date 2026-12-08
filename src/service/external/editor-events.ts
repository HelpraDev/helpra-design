import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { DesignError } from '../../contracts/common.js';
import { editorHeartbeatMs, type ExternalEditorEvent, type ExternalEditorState, type GitEditorEvent } from '../../contracts/external-editor-events.js';
import { EditorEventWriter, editorEventData, gitSnapshotFrames } from '../editor-event-writer.js';
import { GitEventPublisher } from '../git-event-publisher.js';
import { gitEventSystemId, GitSystemAvailability, SystemAvailabilityObserver } from '../git-system-availability.js';
import { readEventSubscription } from '../../contracts/editor-event-subscription.js';
import type { WorkspaceEvent } from '../../contracts/project.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import type { BridgeStreams } from './bridge/stream.js';
import type { ExternalGitSync } from './git/service.js';
import { authorize, canUseGitProfiles, permits, projectPermissions } from './policy.js';
import type { ResourceOwners } from './resource-owner.js';
import type { Revocation } from './revocation.js';
import type { ExternalSubjects, Subject } from './subjects.js';

type Channel = 'source' | 'workflow' | 'review';
type Versions = Record<Channel, string>;

export class ExternalEditorEvents {
  private active = 0;
  private readonly epoch = randomUUID();
  private readonly versions = new Map<string, Versions>();
  private readonly unsubscribe: () => void;
  private readonly systemAvailability: SystemAvailabilityObserver;

  constructor(private readonly ports: {
    workspace: ProjectWorkspace; subjects: ExternalSubjects; owners: ResourceOwners;
    revocation: Revocation; streams: BridgeStreams; git: ExternalGitSync;
  }) {
    this.unsubscribe = ports.workspace.onChange(event => this.changed(event));
    this.systemAvailability = new SystemAvailabilityObserver(() => ports.owners.availableSystems());
  }

  close(): void { this.unsubscribe(); this.versions.clear(); this.systemAvailability.close(); }

  private baseline(): Versions {
    return { source: this.epoch, workflow: this.epoch, review: this.epoch };
  }

  private changed(event: WorkspaceEvent) {
    const { workingCopyId } = event;
    const channel: Channel = event.type === 'review_changed' ? 'review' : event.type === 'workflow-changed' ? 'workflow' : 'source';
    const current = this.versions.get(workingCopyId) ?? this.baseline();
    this.versions.delete(workingCopyId);
    this.versions.set(workingCopyId, { ...current, [channel]: randomUUID() });
    const oldest = this.versions.keys().next().value;
    if (this.versions.size > 2048 && oldest) this.versions.delete(oldest);
  }

  private async project(subject: Subject, workingCopyId: string): Promise<ExternalEditorState['project']> {
    const { owners, git } = this.ports;
    const target = await owners.target(subject, { workingCopyId });
    const authorized = authorize(subject, 'design_query_graph', target);
    const permissions = authorized?.permissions ?? [];
    const { source, workflow, review } = this.versions.get(workingCopyId) ?? this.baseline();
    const systemId = (await this.ports.workspace.readManifest(workingCopyId)).designSystemRef?.systemId;
    const uiLibrary = systemId ? git.uiLibraryVersion(systemId) : undefined;
    return { access: owners.capabilities(subject, target), visibilityVersion: target.visibilityVersion, source: source + (systemId ? git.systemVersion(systemId) : ''), workflow, uiLibrary,
      ...(permissions.includes('comments.read') ? { review } : {}),
      ...(permissions.includes('canvas.edit') ? { git: this.epoch + git.version(target.projectKey) } : {}) };
  }

  async open(url: URL, response: ServerResponse, subject: Subject): Promise<void> {
    const { copies, multiplex } = readEventSubscription(url, true);
    const resolveProjects = (current: Subject) => Promise.all(copies.map(async workingCopyId => {
      try { return { workingCopyId, project: await this.project(current, workingCopyId) }; }
      catch (error) {
        if (!multiplex || !projectUnavailable(error)) throw error;
        return { workingCopyId, project: undefined };
      }
    }));
    let allocated = false;
    const teardown: (() => void)[] = [];
    const last = new Map<string, string>();
    const stop = () => {
      if (allocated) { allocated = false; this.active--; }
      for (const dispose of teardown.splice(0)) dispose();
    };
    response.once('close', stop);
    const writer = new EditorEventWriter(response);
    const send = (data: string) => { void writer.write(data); };
    const event = (value: ExternalEditorEvent) => send(editorEventData(value));
    const { subjects, streams, revocation } = this.ports;
    const first = await resolveProjects(subject);
    if (response.destroyed || response.writableEnded) return;
    if (this.active >= 128) throw new DesignError('resource_limit', 'Event capacity is full.');
    this.active++;
    allocated = true;
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    const publish = (projects: Awaited<ReturnType<typeof resolveProjects>>) => {
      const bridge = streams.presenceVersion(subject.userId);
      const update = (key: string, value: ExternalEditorEvent) => {
        const data = JSON.stringify(value);
        if (data !== last.get(key)) { last.set(key, data); send(`data: ${data}\n\n`); }
      };
      if (multiplex || !copies.length) update('', { type: 'external-state', bridge });
      for (const { workingCopyId, project } of projects) {
        update(workingCopyId, project ? { type: 'external-state', bridge, project, uiLibrary: project.uiLibrary } : { type: 'project-unavailable', workingCopyId });
      }
    };
    publish(first);
    const heartbeat = setInterval(() => send(': heartbeat\n\n'), editorHeartbeatMs).unref();
    let name = subject.name;
    const untrack = revocation.track(async () => {
      const current = await subjects.refresh(subject, 'http', subject.tabKey);
      if (current.globalRole !== subject.globalRole || current.name !== name) {
        if (current.globalRole !== subject.globalRole) { response.end(editorEventData({ type: 'session-changed' })); return; }
        event({ type: 'session-changed' });
        name = current.name;
      }
      publish(await resolveProjects(current));
    }, error => {
      const single = copies[0];
      const final = error instanceof DesignError && error.code === 'unauthorized' ? { type: 'session-ended' }
        : !multiplex && single && projectUnavailable(error) ? { type: 'project-unavailable', workingCopyId: single } : undefined;
      response.end(final && editorEventData(final));
    });
    const { git, owners } = this.ports;
    const canSeeStatus = async (value: GitEditorEvent, fresh: Subject, systemAvailable: (id: string) => boolean | Promise<boolean>) => {
      try {
        if (value.type === 'git-sync-state' && value.target === 'project') {
          const selected = await owners.target(fresh, { projectKey: value.targetId });
          return permits(fresh, 'design_get_context', selected);
        }
        const systemId = gitEventSystemId(value);
        if (!systemId) return false;
        await owners.systemTargets(fresh, undefined, systemId, 'design_browse_design_system');
        return await systemAvailable(systemId);
      } catch (error) {
        if (!projectUnavailable(error)) throw error;
        return false;
      }
    };
    const onError = (error: unknown) => {
      if (!(error instanceof DesignError && error.code === 'unauthorized')) {
        console.warn('Git editor event failed:', error instanceof DesignError ? error.code : 'service_unavailable');
      }
    };
    const withCapability = async <T extends GitEditorEvent>(value: T, fresh: Subject) => {
      if (value.type !== 'git-sync-state') return value;
      let canManualSync = canUseGitProfiles(fresh);
      if (canManualSync && value.target !== 'project') {
        try { await owners.authorizeSystemEdit(fresh, value.targetId); }
        catch (error) {
          if (!projectUnavailable(error)) throw error;
          canManualSync = false;
        }
      }
      return { ...value, canManualSync };
    };
    const refresh = () => subjects.refresh(subject, 'http', subject.tabKey);
    const accessVersion = async (current: Subject) => {
      const [{ visible }, { lifecycle, availableSystems }] = await Promise.all([owners.index(current), owners.systemStatusWatermark()]);
      const membership = visible.map(target => [
        target.projectKey, target.workingCopyId, target.aclVersion, target.roleId, [...projectPermissions(current, target)].sort(),
      ]).sort((left, right) => String(left[0]).localeCompare(String(right[0])));
      const version = JSON.stringify([current.globalRole, current.defaultRole, membership, lifecycle, [...availableSystems].sort()]);
      return { version, availableSystems };
    };
    const publisher = new GitEventPublisher(response, writer, {
      snapshot: async () => {
        const fresh = await refresh();
        const observedAt = performance.now();
        const access = await accessVersion(fresh);
        const { seq, statuses } = await git.statusSnapshot();
        const visible = [];
        const availability = new Map<string, boolean>();
        const rememberAvailability = (id: string) => {
          const available = access.availableSystems.has(id);
          availability.set(id, available);
          return available;
        };
        for (const status of statuses) {
          if (allocated && await canSeeStatus(status, fresh, rememberAvailability)) visible.push(await withCapability(status, fresh));
        }
        for (const frame of gitSnapshotFrames(seq, visible)) {
          if (!allocated) return true;
          let valid = false;
          await writer.write(editorEventData(frame), async () => {
            const current = await refresh();
            const liveAccess = await accessVersion(current);
            if (access.version !== liveAccess.version) return false;
            for (const status of frame.statuses) {
              if (!await canSeeStatus(status, current, id => liveAccess.availableSystems.has(id)) ||
                (await withCapability(status, current)).canManualSync !== status.canManualSync) return false;
            }
            valid = allocated && access.version === (await accessVersion(current)).version;
            return valid;
          });
          if (!valid) return !allocated;
        }
        visibility.replace(availability, observedAt);
        return true;
      },
      project: async value => {
        if (!allocated) return;
        const fresh = await refresh();
        if (await canSeeStatus(value, fresh, visibility.forDelta)) return withCapability(value, fresh);
      },
      onError,
    });
    const visibility = new GitSystemAvailability(this.systemAvailability, id => owners.systemAvailable(id), () => publisher.refreshSnapshot());
    const stopGit = git.onChange(value => publisher.add(value));
    publisher.start();
    teardown.push(() => clearInterval(heartbeat), untrack, stopGit, () => visibility.close());
  }
}

function projectUnavailable(error: unknown): boolean {
  return error instanceof DesignError && (error.code === 'missing_reference' || error.code === 'forbidden');
}
