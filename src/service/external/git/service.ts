import { nextGitEventSequence } from '../../editor-event-writer.js';
import { GitSourceImport } from '../integrations/import-source.js';
import { GitAutoSyncScheduler, GitRepositoryFlights } from './auto-sync.js';
import { resumeSystemIncoming } from './system-incoming.js';
import { applyIncomingSource } from './auto-sync-incoming.js';
import { recoverUiBindingEdit } from './ui-binding-edit.js';
import { SystemUiLibraries } from './ui-library.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import type { GitEditorEvent } from '../../../contracts/external-editor-events.js';
import { DesignError } from '../../../contracts/design-error.js';
import { gitSyncStatusSchema } from '../../../contracts/external-integrations.js';
import { syncError } from './git-process.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import type { IntegrationNetwork } from '../integrations/network.js';
import type { GitRequestAccess } from '../integrations/profiles-http.js';
import { ensurePrivateDirectory } from '../private-storage.js';
import type { ExternalStore } from '../store.js';
import type { Subject } from '../subjects.js';
import { GitReconciliation } from './reconcile.js';
import { GitRemote } from './remote-ref.js';
import { SourceIntents } from './source-intents.js';
import { GitSyncQueue } from './sync-queue.js';

export class ExternalGitSync {
  readonly flights = new GitRepositoryFlights();
  private scheduler?: GitAutoSyncScheduler;
  private importer?: GitSourceImport;
  private libraries?: SystemUiLibraries;
  private readonly systemVersions = new Map<string, string>();
  private uiVersion = new Map<string, string>();
  private readonly listeners = new Set<(event: GitEditorEvent) => void>();
  onChange(listener: (event: GitEditorEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  readonly sources: SourceIntents;
  private queue?: GitSyncQueue;
  private readonly scratch: string;
  private reconciliation?: Promise<GitReconciliation>;
  private readonly versions = new Map<string, string>();

  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace, stateDir: string,
    private readonly external = true, private readonly write: <T>(task: () => Promise<T>) => Promise<T> = task => task()) {
    this.sources = new SourceIntents(store, workspace, () => this.queue?.wake());
    this.scratch = path.join(stateDir, 'git-sync');
  }

  start(network: IntegrationNetwork): void {
    this.reconciliation ??= this.initialize(network);
    void this.reconciliation.catch(() => undefined);
  }

  private async initialize(network: IntegrationNetwork): Promise<GitReconciliation> {
    await ensurePrivateDirectory(this.scratch);
    for (const entry of await readdir(this.scratch, { withFileTypes: true })) {
      if (entry.isDirectory() && /^repo-[A-Za-z0-9]{6}$/u.test(entry.name)) await rm(path.join(this.scratch, entry.name), { recursive: true });
    }
    const remote = new GitRemote(this.store, network, this.scratch);
    const libraries = new SystemUiLibraries(this.store, this.workspace, network, remote, this.flights, this.external,
      (id, value) => this.libraryChanged(id, value));
    this.libraries = libraries;
    this.importer = new GitSourceImport(this.store, this.workspace, network, this.external ? this.sources : undefined, async () => libraries);
    await this.importer.recover();
    for (const systemId of await this.store.integration({ action: 'listUiEdits' })) {
      await recoverUiBindingEdit(libraries, systemId).catch(error => { console.warn('Pending UI binding edit:', error instanceof Error && 'code' in error ? error.code : 'git_source_reconciliation'); });
    }
    await libraries.restore();
    await libraries.seedJournal.recoverAll(this.write);
    await this.sources.recoverPrepared();
    if (this.external) {
      const queue = new GitSyncQueue(this.store, this.workspace, remote, async projectKey => {
        this.changed(projectKey);
        await this.publishStatus('project', projectKey).catch(() => undefined);
      }, this.flights);
      await queue.start();
      this.queue = queue;
    }
    this.scheduler = new GitAutoSyncScheduler({ remote, flights: this.flights,
      maintenance: () => libraries.sweepPreviews(),
      listTargets: () => this.store.integration({ action: 'listAutoSync' }),
      busy: ({ profileId, repositoryId, repositoryPath, branch }) => this.store.integration({ action: 'readAutoSyncBusy', profileId, repositoryId, repositoryPath, branch }),
      record: input => this.store.integration(input),
      profile: id => libraries.integrations.profile(id),
      verifyReadableDestination: (profile, source, signal) => libraries.integrations.verifyReadableDestination(profile, source, signal),
      ancestor: (profile, source, base, head, signal) => libraries.integrations.isAncestor(profile, source, base, head, signal),
      apply: (target, oid, ref, directory) => target.kind === 'ui' ? libraries.syncUi(target, oid, ref)
        : applyIncomingSource({ workspace: this.workspace, store: this.store, external: this.external, write: this.write, sources: this.sources },
          target, oid, ref, directory, reference => libraries.syncSameRepo(target, oid, ref, reference)).then(result => target.kind === 'system'
            ? { ...result, afterCommit: async () => {
              if ('afterCommit' in result) await result.afterCommit?.();
              await this.finishSystemInvalidation(target.targetId);
            } } : result),
      recover: async target => {
        if (target.kind === 'project') {
          if (await this.write(() => this.sources.recoverPrepared(target.targetId))) {
            this.changed(target.targetId);
            await this.publishStatus('project', target.targetId);
          }
          return;
        }
        await this.write(() => recoverUiBindingEdit(libraries, target.targetId));
        const resumed = target.kind === 'system' && await resumeSystemIncoming({
          store: this.store, workspace: this.workspace, write: this.write,
        }, target);
        await libraries.ensureActive(target.targetId);
        if (resumed) await this.finishSystemInvalidation(target.targetId);
      },
      changed: async (target, oid) => {
        if (target.kind === 'project') this.changed(target.targetId);
        if (target.kind === 'system' && oid) await this.finishSystemInvalidation(target.targetId);
        await this.publishStatus(target.kind, target.targetId);
      },
    });
    this.scheduler.start();
    return new GitReconciliation(this.store, this.workspace, remote, this.sources);
  }

  uiAsset(source: string, oid: string, systemId: string, key?: string) { return this.libraries?.asset(source, oid, systemId, key); }

  async dropLibrary(systemId: string): Promise<void> {
    this.libraries?.release(systemId);
    await this.libraries?.seedJournal.drop(systemId);
    this.libraryChanged(systemId, null);
    await this.publishStatus('ui', systemId);
  }

  async importSystem(input: Extract<import('../../../contracts/external-integrations.js').GitImport, { kind: 'system' }>, access: GitRequestAccess) {
    await this.reconciliation;
    if (!this.importer) throw syncError('git_unavailable');
    const imported = await this.importer.run(input, access, true);
    if ('systemId' in imported) await this.publishSystemStatus(imported.systemId);
    return imported;
  }

  async uiLibraries(): Promise<SystemUiLibraries> {
    await this.reconciliation;
    if (!this.libraries) throw syncError('git_unavailable');
    return this.libraries;
  }

  systemVersion(systemId: string): string { return this.systemVersions.get(systemId) ?? ''; }
  uiLibraryVersion(systemId: string): string | undefined { return this.uiVersion.get(systemId); }

  async refresh(kind: 'project' | 'system' | 'ui', targetId: string, expectedVersion: number, authorize?: (profileId: string) => Promise<void>) {
    await this.reconciliation;
    if (!this.scheduler) throw syncError('git_unavailable');
    try { return await this.scheduler.manual(kind, targetId, expectedVersion, authorize); }
    catch (error) {
      if (!(error instanceof DesignError) || error.code !== 'git_binding_conflict') throw error;
      if (authorize) {
        const profileId = kind === 'project' ? (await this.store.integration({ action: 'readBinding', projectKey: targetId }))?.binding?.profileId
          : kind === 'system' ? (await this.store.integration({ action: 'readSystemGitBinding', systemId: targetId }))?.source.profileId
          : (await this.store.integration({ action: 'readUiBinding', systemId: targetId }))?.profileId;
        if (profileId) await authorize(profileId);
      }
      const view = await this.store.integration({ action: 'readAutoSync', kind, targetId });
      throw new DesignError(error.code, error.message, { view });
    }
  }

  async currentRevision(projectKey: string, version: number): Promise<string> {
    const reconciliation = await this.reconciliation;
    if (!reconciliation) throw syncError('git_unavailable');
    return reconciliation.revision(projectKey, version);
  }

  async status(projectKey: string) {
    const data = await this.store.integration({ action: 'readBinding', projectKey });
    return data?.binding ? gitSyncStatusSchema.parse(data.binding) : null;
  }

  version(projectKey: string): string { return this.versions.get(projectKey) ?? ''; }

  changed(projectKey: string): void {
    this.versions.delete(projectKey);
    this.versions.set(projectKey, randomUUID());
    const oldest = this.versions.keys().next().value;
    if (this.versions.size > 2048 && oldest) this.versions.delete(oldest);
  }

  async publishSystemStatus(systemId: string) {
    await this.publishStatus('system', systemId);
    await this.publishStatus('ui', systemId);
  }

  async publishProjectStatus(workingCopyId: string) {
    const projectKey = await this.store.integration({ action: 'readLocalGitKey', workingCopyId });
    if (projectKey) await this.publishStatus('project', projectKey);
  }

  async statusSnapshot() {
    const seq = nextGitEventSequence();
    const statuses = await this.store.integration({ action: 'listAutoSyncStatuses' });
    return { seq, statuses };
  }

  async publishStatus(kind: 'project' | 'system' | 'ui', targetId: string) {
    if (!this.listeners.size) return;
    // The worker reads the view and copy in one ordered request. Reserve its
    // watermark before enqueueing, so a delayed response cannot overtake a snapshot.
    const seq = nextGitEventSequence();
    const status = await this.store.integration({ action: 'readAutoSyncStatus', kind, targetId });
    for (const listener of this.listeners) listener({ ...status, seq });
  }

  private async finishSystemInvalidation(systemId: string) {
    const receipt = await this.store.integration({ action: 'readSystemIncoming', systemId });
    if (!receipt?.committed) return;
    await this.libraries?.ensureActive(systemId);
    if (receipt.baseRevision !== receipt.nextRevision) this.systemChanged(systemId, receipt.oid + ":" + receipt.nextRevision);
    await this.store.integration({ action: 'completeSystemIncoming', systemId, oid: receipt.oid });
  }

  private systemChanged(systemId: string, version: string): void {
    if (this.systemVersions.get(systemId) === version) return;
    this.systemVersions.set(systemId, version);
    const value = this.uiVersion.get(systemId);
    for (const listener of this.listeners) listener({ type: 'git-library-changed', systemId, uiLibrary: value });
  }

  private libraryChanged(systemId: string, value: string | null): void {
    try { this.workspace.invalidateDesignSystemCache(this.workspace.designSystemRoot(systemId)); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'missing_design_system')) throw error; }
    if (value === null) this.uiVersion.delete(systemId);
    else this.uiVersion.set(systemId, value);
    for (const listener of this.listeners) listener({ type: 'git-library-changed', systemId, uiLibrary: value ?? undefined });
  }

  async action(action: 'retry' | 'pull' | 'publish', projectKey: string, version: number, actor: Subject, write: GitRequestAccess['write'],
    expectedRevision?: string): Promise<void> {
    const reconciliation = await this.reconciliation;
    if (!reconciliation) throw syncError('git_unavailable');
    const signal = AbortSignal.timeout(60_000);
    const { binding } = await reconciliation.destination(projectKey, version);
    // A Pull during the first canvas publication can acknowledge the current
    // saved revision. The outbound job owns the remote check and any conflict.
    if (action === 'pull' && expectedRevision && !this.flights.idle(binding) &&
      await reconciliation.initialTopologyPending(projectKey, version, expectedRevision)) return;
    await this.flights.run(binding, async () => {
      if (action === 'retry') await write(() => reconciliation.retry(projectKey, version));
      else if (expectedRevision && action === 'pull') await reconciliation.reconcile(projectKey, version, expectedRevision, actor, signal, write);
      else if (expectedRevision) await reconciliation.publishBaseline(projectKey, version, expectedRevision, actor, signal, write);
    });
    this.changed(projectKey);
    this.queue?.wake();
    if (action === 'pull') await this.publishStatus('project', projectKey).catch(() => undefined);
  }

  async close(): Promise<void> {
    await this.reconciliation?.catch(() => undefined);
    await this.scheduler?.close();
    await this.queue?.close();
  }
}
