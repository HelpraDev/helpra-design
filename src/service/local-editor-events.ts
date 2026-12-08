import type { IncomingMessage, ServerResponse } from 'node:http';
import { DesignError } from '../contracts/common.js';
import { readEventSubscription } from '../contracts/editor-event-subscription.js';
import { editorHeartbeatMs } from '../contracts/external-editor-events.js';
import type { LegacyServiceMode } from '../contracts/service.types.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import type { LocalGitHttp } from './local-git-http.js';
import type { ReviewResourceLinks } from './review-resource-links.js';
import { EditorEventWriter, editorEventData, gitSnapshotFrames } from './editor-event-writer.js';
import { GitEventPublisher } from './git-event-publisher.js';
import { availableSystemIds, gitEventSystemId, GitSystemAvailability, SystemAvailabilityObserver } from './git-system-availability.js';
import { externalResult } from './remote-results.js';

export class LocalEditorEvents {
  private readonly streams = new Set<ServerResponse>();
  private readonly systemAvailability: SystemAvailabilityObserver;
  private closed = false;

  constructor(private readonly options: { mode: LegacyServiceMode; workspace: ProjectWorkspace;
    reviewResourceLinks?: ReviewResourceLinks; localGit?: LocalGitHttp }) {
    this.systemAvailability = new SystemAvailabilityObserver(() => availableSystemIds(options.workspace, 'local'));
  }

  async open(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const { copies, multiplex } = readEventSubscription(url, this.options.mode === 'local');
    const registered = new Set((await this.options.workspace.listWorkingCopies()).map(entry => entry.workingCopyId));
    const unavailable = copies.filter(copy => !registered.has(copy));
    if (!multiplex && unavailable.length) throw new DesignError('project_not_registered', 'Open this working copy before accessing its files');
    const subscribed = new Set(copies.filter(copy => registered.has(copy)));
    await Promise.all([...subscribed].map(copy => this.options.workspace.watchSource(copy)));
    if (response.destroyed) return;
    if (this.closed) throw new DesignError('service_unavailable', 'The local service is shutting down.');
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    const writer = new EditorEventWriter(response);
    void writer.write(': connected\n\n');
    for (const workingCopyId of unavailable) void writer.write(editorEventData({ type: 'project-unavailable', workingCopyId }));
    this.streams.add(response);
    const unsubscribe = this.options.workspace.onChange((event) => {
      if (!subscribed.has(event.workingCopyId) || response.writableEnded || response.destroyed) return;
      const data = event.type === 'review_changed' && this.options.reviewResourceLinks ? this.options.reviewResourceLinks.sign(event) : event;
      const result = this.options.mode !== 'local' ? externalResult({ ok: true, data }) : { ok: true as const, data };
      if (result.ok) void writer.write(`event: ${event.type}\n` + editorEventData(result.data));
    });
    const git = this.options.localGit;
    const publisher = git && new GitEventPublisher(response, writer, {
      snapshot: async () => {
        const observedAt = performance.now();
        const { seq, statuses } = await git.statusSnapshot();
        const available = statuses.some(gitEventSystemId) ? await availableSystemIds(this.options.workspace, 'local') : new Set<string>();
        const availability = new Map<string, boolean>();
        const visible = statuses.filter(event => {
          const id = gitEventSystemId(event);
          if (!id) return true;
          availability.set(id, available.has(id));
          return available.has(id);
        });
        for (const frame of gitSnapshotFrames(seq, visible.map(status => ({ ...status, canManualSync: true })))) {
          await writer.write(editorEventData(frame));
        }
        visibility.replace(availability, observedAt);
        return true;
      },
      project: async event => {
        const id = gitEventSystemId(event);
        if (id && !await visibility.forDelta(id)) return;
        if (event.type === 'git-sync-state') return { ...event, canManualSync: true };
        const copies = await Promise.all([...subscribed].map(async id => {
          try { return (await this.options.workspace.readManifest(id)).designSystemRef?.systemId === event.systemId ? id : undefined; }
          catch { return undefined; }
        }));
        return { ...event, workingCopyIds: copies.filter(id => id !== undefined) };
      },
      onError: error => console.warn('Git editor event failed:', error instanceof DesignError ? error.code : 'service_unavailable'),
    });
    const visibility = new GitSystemAvailability(this.systemAvailability,
      id => this.options.workspace.designSystemAvailable(id, 'local'), () => publisher?.refreshSnapshot());
    const unsubscribeGit = git?.onChange(event => publisher?.add(event));
    publisher?.start();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeGit?.();
      visibility.close();
      this.streams.delete(response);
    };
    const heartbeat = setInterval(() => {
      if (response.writableEnded || response.destroyed) { cleanup(); return; }
      void writer.write(': heartbeat\n\n');
    }, editorHeartbeatMs);
    heartbeat.unref();
    response.once('close', cleanup);
    response.once('error', cleanup);
    response.once('finish', cleanup);
    request.once('close', cleanup);
  }

  close(): void {
    this.closed = true;
    this.systemAvailability.close();
    for (const response of this.streams) response.end();
    this.streams.clear();
  }
}
