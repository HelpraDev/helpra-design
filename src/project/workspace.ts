import { createHash } from 'node:crypto';
import path from 'node:path';
import type { UiState } from '../contracts/ui-session.js';
import { LocalUiSessions } from './ui-sessions.js';
import { FileCache } from './file-cache.js';
import { mkdir, realpath, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { artboardSchema, designLockSchema, manifestSchema } from '../contracts/project.js';
import type { ApplyChangesInput, ApplyChangesResult, DesignSystemCatalogItem, FileContent, ImportInput, ImportReport, Manifest, OpenProjectInput, ProjectContext, ProjectRevisionContext, ProjectTopology, RegistryEntry, RevisionRecord, SnapshotRecord, TopologyInput, WorkspaceEvent, WorkspaceService } from '../contracts/project.js';
import type { RenameCanvasInput } from '../contracts/canvas-name.js';
import type { SetArtboardApprovalInput, SetArtboardApprovalOutput } from '../contracts/artboard-approval.js';
import type { SetArtboardAppearanceInput, SetArtboardAppearanceOutput } from '../contracts/artboard-appearance.js';
import type { SetScreenTransitionsInput, SetScreenTransitionsOutput } from '../contracts/screen-transition.js';
import type { OperationActor } from '../contracts/operations.js';
import type { RecentItem, TouchRecentInput } from '../contracts/recents.js';
import { createSkeleton, type CreateSkeletonOptions } from './demo.js';
import { loadProject, parseDescriptor, parseFile } from './format.js';
import { atomicProjectWrite, hashBytes, isDesignSystemPath, isForbiddenSourcePath, isMissing, jsonText, readProjectBytes, resolveProjectPath, sameFilesystemPath } from './paths.js';
import { ensureRevisionSnapshot, historyPrefix, readSnapshot, readSnapshotManifest, scanRevision } from './revisions.js';
import { collectExportFiles } from './export-files.js';
import { LocalRegistry } from './registry.js';
import { LocalRecents } from './recents.js';
import { listValidatedRecents, readProjectCatalogSummary, recordRecentVisit, summarizeTopologyCanvases, type ProjectCatalogSummary } from './catalog-summary.js';
import { computeDesignSystemPin, describeDesignSystem, DesignSystemsRegistry, validateDesignSystemRoot, type RegisterDesignSystemInput, type UpdateDesignSystemInput, type ValidatedDesignSystem } from './design-systems.js';
import { applyPreparedTransaction, applyTransaction, recoverProject, recoverTransactions, serializeSourceWrite, type PrepareSourceChanges, type ValidateStagedSource } from './transactions.js';
import type { LiveTopologyState } from './live-topology.js';
import { acquireSourceLock } from './locks.js';
import { overlayApprovals, readApprovalState, storeApprovalChange, storeMcpArtboardsInProgress } from './approval-state.js';
import { buildApprovalItems, countArtboardApprovals } from './artboard-approvals.js';
import { applyCanvasEdit, type CanvasEdit } from './artboard-topology-transaction.js';
import { editCanvasName, editProjectMetadata, type MetadataEdit } from './project-metadata.js';
import { applyArtboardAppearanceTransaction } from './appearance-transaction.js';
import { applyScreenTransitionsTransaction } from './transition-transaction.js';
import { watchProject } from './watch.js';
import { cloneRepository, inspectGit } from './git.js';
import { mutateTopology, mutateTopologyBatch } from './topology.js';
import { missingCanvasSteps } from './initial-canvas.js';
import { createImporter } from './imports.js';
import { readSourceView } from './source-view.js';
import { createSnapshotReader } from './snapshot-reader.js';
import type { ProjectReadBudget, SnapshotReader, SnapshotReadOptions, SnapshotSelectionLocation } from '../contracts/project-read.types.js';
import type { SourceMutationGuard, WorkspaceOptions } from './workspace.types.js';

export type { WorkspaceOptions } from './workspace.types.js';
interface CachedLiveState {
  manifest: Manifest;
  topology: ProjectTopology;
  revision: RevisionRecord;
  designSystemRoot?: string;
}

export class ProjectWorkspace implements WorkspaceService {
  private readonly registry: LocalRegistry;
  private readonly uiSessions: LocalUiSessions;
  private readonly internalUiSession = createHash('sha256').update(randomUUID()).digest('hex');
  private readonly designSystems: DesignSystemsRegistry;
  private readonly recents: LocalRecents;
  private readonly listeners = new Set<(event: WorkspaceEvent) => void>();
  private readonly watchers = new Map<string, ReturnType<typeof watchProject>>();
  private readonly watcherDesignSystems = new Map<string, string | undefined>();
  private readonly pendingProjectRevisions = new Map<string, Promise<ProjectRevisionContext>>();
  private readonly pendingSnapshots = new Map<string, Promise<SnapshotRecord>>();
  private readonly fileCache = new FileCache();
  private readonly liveCache = new Map<string, CachedLiveState>();
  private readonly importer = createImporter(this);
  private closed = false;
  private openQueue: Promise<void> = Promise.resolve();
  private mutationGuard?: SourceMutationGuard;
  setMutationGuard(guard: SourceMutationGuard): void { this.mutationGuard = guard; }
  get stateDir(): string { return this.options.stateDir; }
  get workspaceRoot(): string { return this.options.registryDir ?? this.stateDir; }
  invalidateDesignSystemCache(canonicalRoot: string): void {
    for (const [workingCopyId, cached] of this.liveCache) {
      if (cached.designSystemRoot === canonicalRoot) {
        this.liveCache.delete(workingCopyId);
      }
    }
  }
  constructor(private readonly options: WorkspaceOptions) {
    const registryDir = options.registryDir ?? options.stateDir;
    this.registry = new LocalRegistry(registryDir);
    this.designSystems = new DesignSystemsRegistry(registryDir);
    this.recents = new LocalRecents(options.stateDir);
    this.uiSessions = new LocalUiSessions(options.uiSessionsDir ?? path.join(options.stateDir, 'ui-sessions'));
  }
  async initialize(): Promise<void> { await this.registry.load(); await this.designSystems.load(); await this.recents.load(); }
  private entry(id: string): RegistryEntry { if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped'); return this.registry.get(id); }
  async listWorkingCopies(session?: string): Promise<RegistryEntry[]> {
    const entries = this.registry.list();
    if (!session) return entries;
    const projects = await this.uiSessions.read(session);
    return entries.map(entry => {
      const uiState = projects[entry.workingCopyId];
      return uiState ? { ...entry, uiState } : entry;
    });
  }
  private async resolveDesignSystemRootForManifest(manifest: Manifest): Promise<string | undefined> {
    if (!manifest.designSystemRef) return undefined;
    return (await this.designSystems.resolveForProject(manifest.designSystemRef)).rootPath;
  }
  private async resolveLiveDesignSystemRoot(rootPath: string, budget?: ProjectReadBudget): Promise<string | undefined> {
    const manifest = await parseFile(rootPath, 'design.manifest.json', manifestSchema, budget);
    return this.resolveDesignSystemRootForManifest(manifest);
  }
  async resolveDesignSystemRoot(workingCopyId: string): Promise<string | undefined> {
    const entry = this.entry(workingCopyId);
    return this.resolveLiveDesignSystemRoot(entry.rootPath);
  }
  async listDesignSystems(): Promise<DesignSystemCatalogItem[]> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const connected = new Map<string, { workingCopyId: string; projectId: string; name: string }[]>();
    for (const entry of this.registry.list()) {
      try {
        const manifest = await this.readManifest(entry.workingCopyId);
        const systemId = manifest.designSystemRef?.systemId;
        if (!systemId) continue;
        const list = connected.get(systemId) ?? [];
        list.push({ workingCopyId: entry.workingCopyId, projectId: entry.projectId, name: manifest.name });
        connected.set(systemId, list);
      } catch { /* Unavailable or unreadable project directories do not block listing design systems. */ }
    }
    return Promise.all(this.designSystems.list().map((entry) => describeDesignSystem(entry, connected.get(entry.systemId) ?? [])));
  }
  async registerDesignSystem(input: RegisterDesignSystemInput): Promise<DesignSystemCatalogItem> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const entry = await this.designSystems.register(input);
    await this.restartWatchersForSystem(entry.systemId);
    const items = await this.listDesignSystems();
    return items.find((item) => item.systemId === entry.systemId) ?? describeDesignSystem(entry, []);
  }
  async cloneDesignSystem(input: { repository: string; destination: string; branch?: string; designSubdir?: string; systemId?: string; name?: string }): Promise<DesignSystemCatalogItem> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const rootPath = await cloneRepository(input);
    return this.registerDesignSystem({ rootPath, ...(input.systemId ? { systemId: input.systemId } : {}), ...(input.name ? { name: input.name } : {}), remote: input.repository });
  }
  async updateDesignSystem(input: UpdateDesignSystemInput): Promise<DesignSystemCatalogItem> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const entry = await this.designSystems.update(input);
    await this.restartWatchersForSystem(entry.systemId);
    const items = await this.listDesignSystems();
    return items.find((item) => item.systemId === entry.systemId) ?? describeDesignSystem(entry, []);
  }
  async removeDesignSystem(systemId: string): Promise<{ removed: boolean; systemId: string }> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const removed = await this.designSystems.remove(systemId);
    await this.recents.removeDesignSystem(systemId);
    await this.restartWatchersForSystem(systemId);
    return { removed, systemId };
  }
  async resolveRegisteredDesignSystem(systemId: string): Promise<ValidatedDesignSystem> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const entry = this.designSystems.get(systemId);
    const validated = await validateDesignSystemRoot(entry.rootPath, entry.systemId);
    await this.designSystems.touch(entry.systemId);
    return validated;
  }
  async setProjectDesignSystem(input: { workingCopyId: string; expectedRevision: string; designSystemId: string | null }): Promise<ApplyChangesResult> {
    const manifestFile = await this.readFile(input.workingCopyId, 'design.manifest.json');
    const lockFile = await this.readFile(input.workingCopyId, 'design.lock.json');
    const manifest = parseDescriptor(JSON.parse(manifestFile.content) as unknown, 'design.manifest.json', manifestSchema);
    const lock = parseDescriptor(JSON.parse(lockFile.content) as unknown, 'design.lock.json', designLockSchema);
    const nextManifest = { ...manifest };
    const nextLock = { ...lock };
    if (input.designSystemId === null) {
      delete nextManifest.designSystemRef;
      delete nextLock.designSystem;
    } else {
      const dsEntry = this.designSystems.get(input.designSystemId);
      const validated = await validateDesignSystemRoot(dsEntry.rootPath, dsEntry.systemId);
      const pin = await computeDesignSystemPin(validated.rootPath, validated.system.id);
      nextManifest.designSystemRef = { systemId: validated.system.id, ...(dsEntry.remote ? { repo: dsEntry.remote } : {}) };
      if (pin) nextLock.designSystem = pin;
      else delete nextLock.designSystem;
    }
    const result = await this.applyFiles({
      workingCopyId: input.workingCopyId,
      operationId: `set-ds-${randomUUID()}`,
      expectedRevision: input.expectedRevision,
      changeScope: { kind: 'project' },
      changes: [
        { path: 'design.manifest.json', expectedHash: manifestFile.hash, content: jsonText(nextManifest) },
        { path: 'design.lock.json', expectedHash: lockFile.hash, content: jsonText(nextLock) },
      ],
    });
    await this.syncWatcher(input.workingCopyId, result.contentRevision);
    return result;
  }
  private async restartWatchersForSystem(systemId: string): Promise<void> {
    for (const [workingCopyId] of this.watchers) {
      try {
        const manifest = await this.readManifest(workingCopyId);
        if (manifest.designSystemRef?.systemId === systemId) await this.syncWatcher(workingCopyId);
      } catch { /* Ignore closed or unreachable working copies during watcher sync. */ }
    }
  }
  private async syncWatcher(workingCopyId: string, writtenRevision?: string): Promise<void> {
    if (this.options.watch === false || this.closed) return;
    const entry = this.entry(workingCopyId);
    let designSystemRoot: string | undefined;
    try { designSystemRoot = await this.resolveDesignSystemRoot(workingCopyId); }
    catch {
      const existing = this.watchers.get(workingCopyId);
      if (existing) { await existing.close(); this.watchers.delete(workingCopyId); this.watcherDesignSystems.delete(workingCopyId); }
      return;
    }
    if (this.watchers.has(workingCopyId) && this.watcherDesignSystems.get(workingCopyId) === designSystemRoot) return;
    const existing = this.watchers.get(workingCopyId);
    if (existing) { await existing.close(); this.watchers.delete(workingCopyId); }
    const watcher = watchProject({
      root: entry.rootPath,
      ...(designSystemRoot ? { designSystemRoot } : {}),
      workingCopyId: entry.workingCopyId,
      revision: () => this.revision(entry.workingCopyId),
      artboardIds: async () => (await loadProject(entry.rootPath, undefined, await this.resolveDesignSystemRoot(entry.workingCopyId))).topology.artboards.map(board => board.value.id),
      emit: (event) => this.emit(event),
      onExternalChange: () => { this.liveCache.delete(entry.workingCopyId); },
    });
    if (writtenRevision) watcher.markWritten(writtenRevision);
    this.watchers.set(entry.workingCopyId, watcher);
    this.watcherDesignSystems.set(entry.workingCopyId, designSystemRoot);
  }
  /** Discovery reads one authoritative manifest, without scanning the source tree. */
  async readManifest(workingCopyId: string, revision?: string) {
    const entry = this.entry(workingCopyId);
    if (await realpath(entry.rootPath) !== entry.rootPath || !(await lstat(entry.rootPath)).isDirectory()) throw new DesignError('symlink_escape', 'Registered project root changed');
    const savedManifest = async (pin: string) =>
      (await this.openSnapshot(workingCopyId, pin, { requireSaved: true })).readBytes('design.manifest.json');
    const bytes = revision ? await savedManifest(revision) : await readSourceView<Uint8Array>(entry.rootPath,
      () => readProjectBytes(entry.rootPath, 'design.manifest.json'), savedManifest);
    let value: unknown;
    try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new DesignError('invalid_input', 'Project manifest is invalid JSON'); }
    const manifest = parseDescriptor(value, 'design.manifest.json', manifestSchema);
    if (manifest.projectId !== entry.projectId) throw new DesignError('source_conflict', 'Manifest projectId differs from the registered working copy');
    return manifest;
  }
  async summarizeProjectCatalog(workingCopyId: string, revision?: string): Promise<ProjectCatalogSummary> {
    const entry = this.entry(workingCopyId);
    const cached = !revision && this.options.watch !== false ? this.liveCache.get(workingCopyId) : undefined;
    if (cached) {
      return { manifest: cached.manifest, ...summarizeTopologyCanvases(overlayApprovals(cached.topology, await readApprovalState(entry.rootPath))) };
    }
    const manifest = await this.readManifest(workingCopyId, revision);
    if (revision) {
      const reader = await this.openSnapshot(workingCopyId, revision, { requireSaved: true });
      return readProjectCatalogSummary(manifest, (relative) => reader.readBytes(relative));
    }
    const state = await readApprovalState(entry.rootPath);
    return readProjectCatalogSummary(manifest, async relative => {
      const bytes = await readProjectBytes(entry.rootPath, relative);
      if (!Object.keys(state.approvals).length || !relative.endsWith('.json')) return bytes;
      const board = artboardSchema.safeParse(JSON.parse(bytes.toString('utf8')));
      if (!board.success || !Object.hasOwn(state.approvals, board.data.id)) return bytes;
      const approval = state.approvals[board.data.id] ?? undefined;
      return Buffer.from(JSON.stringify({ ...board.data, approval }));
    });
  }
  async updateProject(input: { workingCopyId: string; expectedRevision: string; name?: string; description?: string | null }): Promise<ApplyChangesResult> {
    const saved = await this.updateMetadata(input);
    if (!saved.revision) throw new DesignError('source_conflict', 'Project metadata revision is unavailable');
    const { contentRevision } = saved.revision;
    return { workingCopyId: input.workingCopyId, previousRevision: input.expectedRevision, contentRevision,
      beforeSnapshot: input.expectedRevision, afterSnapshot: contentRevision,
      changedPaths: saved.written ? [saved.written.path] : [], impact: { artboardIds: [] }, diagnostics: saved.diagnostics };
  }
  async updateMetadata(input: MetadataEdit & { workingCopyId: string }) {
    const entry = this.entry(input.workingCopyId);
    const cached = () => {
      const state = this.liveCache.get(input.workingCopyId);
      return state ? { ...state, fromCache: true } : undefined;
    };
    const commit = await editProjectMetadata(this.liveStatePort(entry), entry.projectId, input, cached);
    if (commit.written) {
      const state = cached();
      if (state && commit.revision && state.revision.contentRevision === commit.previousRevision) {
        this.liveCache.set(input.workingCopyId, { ...state, manifest: commit.manifest, revision: commit.revision });
      } else {
        this.liveCache.delete(input.workingCopyId);
      }
      this.watchers.get(input.workingCopyId)?.markWritten(commit.revision?.contentRevision, [commit.written]);
      if (commit.revision) this.emit({ type: 'project-changed', workingCopyId: input.workingCopyId,
        contentRevision: commit.revision.contentRevision, changedPaths: [commit.written.path],
        previousRevision: commit.previousRevision, diagnostics: [], projectMetadata: commit.metadata });
    }
    const diagnostics: Diagnostic[] = [];
    if (input.name !== undefined) {
      const updates = await Promise.allSettled([
        this.registry.updateName(input.workingCopyId, commit.metadata.name),
        this.recents.renameProject(input.workingCopyId, commit.metadata.name),
      ]);
      if (updates.some(result => result.status === 'rejected')) diagnostics.push({
        code: 'project_name_cache_update_failed', severity: 'warning',
        message: 'The project was saved, but a local catalog cache could not be updated.',
      });
    }
    return { ...commit, diagnostics };
  }
  async renameCanvas(input: RenameCanvasInput) {
    const entry = this.entry(input.workingCopyId);
    const { result, revision, topology, written } = await editCanvasName(this.liveStatePort(entry), input);
    if (written) {
      const cached = this.liveCache.get(input.workingCopyId);
      if (cached?.revision.contentRevision === result.previousRevision) {
        this.liveCache.set(input.workingCopyId, { ...cached, topology, revision });
      }
      this.watchers.get(input.workingCopyId)?.markWritten(result.contentRevision, [written]);
      this.emit({ type: 'project-changed', workingCopyId: input.workingCopyId, contentRevision: result.contentRevision,
        changedPaths: [written.path], diagnostics: [], canvasNameEdit: result });
    }
    return result;
  }
  /** Fail-closed removal from local catalog only: never touches files on disk. */
  async removeProject(workingCopyId: string): Promise<{ removed: boolean; workingCopyId: string }> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const watcher = this.watchers.get(workingCopyId);
    if (watcher) {
      await watcher.close();
      this.watchers.delete(workingCopyId);
    }
    this.watcherDesignSystems.delete(workingCopyId);
    this.liveCache.delete(workingCopyId);
    const removed = await this.registry.remove(workingCopyId);
    await this.recents.removeProject(workingCopyId);
    return { removed, workingCopyId };
  }
  async listRecents(limit = 12): Promise<RecentItem[]> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    return listValidatedRecents(this.recents, this.registry.list(), this.designSystems.list(), (id) => this.summarizeProjectCatalog(id), limit);
  }
  async touchRecent(input: TouchRecentInput): Promise<RecentItem> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    return recordRecentVisit(this.recents, input, (id) => this.designSystems.get(id), (id) => this.summarizeProjectCatalog(id));
  }
  async openProject(input: OpenProjectInput): Promise<ProjectContext> {
    const job=this.openQueue.then(()=>this.openProjectNow(input)); this.openQueue=job.then(()=>undefined,()=>undefined); return job;
  }
  async skeletonOptions(systemId?: string): Promise<CreateSkeletonOptions | undefined> {
    if (!systemId) return undefined;
    const dsEntry = this.designSystems.get(systemId);
    const validated = await validateDesignSystemRoot(dsEntry.rootPath, dsEntry.systemId);
    const pin = await computeDesignSystemPin(validated.rootPath, validated.system.id);
    return { designSystemRef: { systemId: validated.system.id, ...(dsEntry.remote ? { repo: dsEntry.remote } : {}) }, ...(pin ? { designSystemPin: pin } : {}) };
  }
  async openRestoredProject(rootPath: string, workingCopyId: string): Promise<ProjectContext> {
    const job = this.openQueue.then(() => this.openProjectNow({ rootPath }, workingCopyId));
    this.openQueue = job.then(() => undefined, () => undefined);
    return job;
  }
  private async openProjectNow(input: OpenProjectInput, restoredId?: string): Promise<ProjectContext> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    if (input.create) await createSkeleton(input.rootPath, input.name, { ...await this.skeletonOptions(input.designSystemId), initialCanvas: true });
    const rootPath = await realpath(input.rootPath);
    if (!(await lstat(rootPath)).isDirectory()) throw new DesignError('invalid_input', 'Select a project directory');
    if (await recoverProject(rootPath)) {
      for (const existingEntry of this.registry.list()) {
        if (sameFilesystemPath(existingEntry.rootPath, rootPath)) this.liveCache.delete(existingEntry.workingCopyId);
      }
    }
    const liveManifest = await readSourceView(rootPath,
      () => parseFile(rootPath, 'design.manifest.json', manifestSchema),
      async pin => parseFile(await resolveProjectPath(rootPath, historyPrefix(pin) + '/files', { internal: true }), 'design.manifest.json', manifestSchema));
    const designSystemRoot = await this.resolveDesignSystemRootForManifest(liveManifest);
    if (liveManifest.designSystemRef) await this.designSystems.touch(liveManifest.designSystemRef.systemId);
    const loaded = await readSourceView(rootPath, () => loadProject(rootPath, undefined, designSystemRoot, this.fileCache),
      async pin => loadProject(await resolveProjectPath(rootPath, historyPrefix(pin) + '/files', { internal: true })));
    const previous = this.registry.list().find((entry) => sameFilesystemPath(entry.rootPath, rootPath));
    const { gitRoot, designSubdir } = await inspectGit(rootPath);
    if (restoredId && this.registry.list().some(entry => entry.workingCopyId === restoredId && entry.rootPath !== rootPath)) {
      throw new DesignError('source_conflict', 'Archived working copy ID is already in use');
    }
    const entry: RegistryEntry = { workingCopyId: previous?.workingCopyId ?? restoredId ?? `wc-${randomUUID()}`, projectId: loaded.manifest.projectId, name: loaded.manifest.name, rootPath, ...(gitRoot ? { gitRoot } : {}), ...(designSubdir ? { designSubdir } : {}), lastOpenedAt: new Date().toISOString() };
    if (previous && previous.projectId !== entry.projectId) throw new DesignError('source_conflict', 'Registered projectId changed; restore the manifest before reopening');
    const upsertResult = await this.registry.upsert(entry);
    if (!this.options.sourceReadOnly && missingCanvasSteps(loaded.topology).length) {
      await this.ensureEditableTopology(upsertResult.entry.workingCopyId);
    }
    const context = await this.getProject(upsertResult.entry.workingCopyId);
    const diagnostics = upsertResult.warning ? [...context.diagnostics, upsertResult.warning] : context.diagnostics;
    await this.syncWatcher(upsertResult.entry.workingCopyId, context.contentRevision);
    return { ...context, diagnostics };
  }
  async ensureEditableTopology(workingCopyId: string): Promise<{ initialized: boolean }> {
    if (this.options.sourceReadOnly) throw new DesignError('forbidden', 'Published topology is read-only');
    const port = this.liveStatePort(this.entry(workingCopyId));
    for (let attempt = 0; ; attempt++) {
      const { topology, revision } = await port.refreshLiveState();
      const steps = missingCanvasSteps(topology);
      if (!steps.length) return { initialized: false };
      try {
        await mutateTopologyBatch(this, { workingCopyId, expectedRevision: revision.contentRevision, operationId: randomUUID(), steps });
        return { initialized: true };
      } catch (error) {
        if (attempt || !(error instanceof DesignError) || error.code !== 'source_conflict') throw error;
      }
    }
  }
  async cloneProject(input: { repository: string; destination: string; branch?: string; designSubdir?: string }): Promise<ProjectContext> { return this.openProject({ rootPath: await cloneRepository(input) }); }
  async getProject(workingCopyId: string): Promise<ProjectContext> {
    // Review writes need a fresh read even after external edits that leave the view marker unchanged.
    return (await this.getProjectRevision(workingCopyId, false)).project;
  }
  async getProjectRevision(workingCopyId: string, shareLiveRead = true): Promise<ProjectRevisionContext> {
    const entry = this.entry(workingCopyId);
    return readSourceView(entry.rootPath,
      view => shareLiveRead ? this.shareLiveProjectRevision(entry, view) : this.projectRevisionAt(entry, entry.rootPath),
      async revision => {
        const saved = await readSnapshotManifest(entry.rootPath, revision, undefined, this.fileCache);
        const root = await resolveProjectPath(entry.rootPath, historyPrefix(revision) + '/files', { internal: true });
        return this.projectRevisionAt(entry, root, saved);
      });
  }
  private shareLiveProjectRevision(entry: RegistryEntry, view: string | undefined): Promise<ProjectRevisionContext> {
    const key = JSON.stringify([entry.workingCopyId, view]);
    const existing = this.pendingProjectRevisions.get(key);
    if (existing) return existing;
    const read = this.projectRevisionAt(entry, entry.rootPath).finally(() => this.pendingProjectRevisions.delete(key));
    this.pendingProjectRevisions.set(key, read);
    return read;
  }
  private async projectRevisionAt(entry: RegistryEntry, root: string, saved?: RevisionRecord): Promise<ProjectRevisionContext> {
    const { workingCopyId } = entry;
    const startingCache = this.liveCache.get(workingCopyId);
    let designSystemRoot: string | undefined;
    const loaded = await loadProject(root, undefined, saved ? undefined : async (manifest) => {
      designSystemRoot = await this.resolveDesignSystemRootForManifest(manifest);
      return designSystemRoot;
    }, this.fileCache);
    if (loaded.manifest.projectId !== entry.projectId) throw new DesignError('source_conflict', 'Manifest projectId differs from the registered working copy');
    const manifestBytes = await readProjectBytes(root, 'design.manifest.json');
    const revision = saved ?? await scanRevision(root, loaded.manifest, (await inspectGit(root)).gitCommit, undefined, designSystemRoot, { loaded, cache: this.fileCache });
    const scannedManifest = revision.files.find((file) => file.path === 'design.manifest.json');
    if (!scannedManifest || scannedManifest.hash !== hashBytes(manifestBytes) || scannedManifest.size !== manifestBytes.length || !isDeepStrictEqual(loaded.manifest, parseDescriptor(JSON.parse(manifestBytes.toString('utf8')) as unknown, 'design.manifest.json', manifestSchema))) {
      throw new DesignError('source_conflict', 'Source changed while reading project context; retry the read.', { currentRevision: revision.contentRevision });
    }
    const project = { projectId: entry.projectId, workingCopyId, rootPath: entry.rootPath, manifest: loaded.manifest, contentRevision: revision.contentRevision, ...(revision.gitCommit ? { gitCommit: revision.gitCommit } : {}), diagnostics: loaded.diagnostics };
    if (!saved && this.liveCache.get(workingCopyId) === startingCache) {
      this.liveCache.set(workingCopyId, {
        manifest: loaded.manifest,
        topology: loaded.topology,
        revision,
        ...(designSystemRoot ? { designSystemRoot } : {}),
      });
    }
    return { project, revision };
  }
  async revision(workingCopyId: string, budget?: ProjectReadBudget): Promise<RevisionRecord> {
    const { rootPath } = this.entry(workingCopyId);
    return readSourceView(rootPath, () => this.liveRevision(rootPath, budget),
      revision => readSnapshotManifest(rootPath, revision, budget, this.fileCache));
  }
  private async liveRevision(rootPath: string, budget?: ProjectReadBudget) {
    const manifest = await parseFile(rootPath, 'design.manifest.json', manifestSchema, budget);
    const designSystemRoot = await this.resolveDesignSystemRootForManifest(manifest);
    return scanRevision(rootPath, manifest, (await inspectGit(rootPath, budget)).gitCommit, budget, designSystemRoot, { cache: this.fileCache });
  }
  /** Reads durable evidence only; absent history is never recreated from current source. */
  async getSnapshot(workingCopyId: string, revision: string): Promise<SnapshotRecord> { return readSnapshot(this.entry(workingCopyId).rootPath, revision, undefined, this.fileCache); }
  async readSnapshotBytes(workingCopyId: string, relative: string, revision: string): Promise<Uint8Array> {
    const record = await this.getSnapshot(workingCopyId, revision);
    return createSnapshotReader(this.entry(workingCopyId).rootPath, record).readBytes(relative);
  }
  ensureSnapshot(workingCopyId: string, revision: string): Promise<SnapshotRecord> {
    const key = JSON.stringify([workingCopyId, revision]);
    const pending = this.pendingSnapshots.get(key);
    if (pending) return pending;
    const snapshot = this.loadOrSaveSnapshot(workingCopyId, revision)
      .finally(() => this.pendingSnapshots.delete(key));
    this.pendingSnapshots.set(key, snapshot);
    return snapshot;
  }
  private async loadOrSaveSnapshot(workingCopyId: string, revision: string): Promise<SnapshotRecord> {
    const entry = this.entry(workingCopyId);
    try { return await readSnapshot(entry.rootPath, revision, undefined, this.fileCache); } catch (error) { if (!(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error; }
    const cached = this.options.watch !== false ? this.liveCache.get(workingCopyId) : undefined;
    if (cached && cached.revision.contentRevision === revision) {
      try {
        return await ensureRevisionSnapshot(entry.rootPath, cached.revision, undefined, cached.designSystemRoot);
      } catch (error) {
        if (!(error instanceof DesignError) || error.code !== 'source_conflict') throw error;
        this.liveCache.delete(workingCopyId);
      }
    }
    const current = await this.revision(workingCopyId);
    if (current.contentRevision !== revision) throw new DesignError('snapshot_unavailable', 'This historical source revision was not saved; a hash alone is not a snapshot');
    const designSystemRoot = await this.resolveLiveDesignSystemRoot(entry.rootPath);
    return ensureRevisionSnapshot(entry.rootPath, current, undefined, designSystemRoot);
  }
  /** Selected operations verify the manifest and only the members they consume. */
  async openSnapshot(workingCopyId: string, revision: string | undefined, options: SnapshotReadOptions = {}): Promise<SnapshotReader> {
    const root = this.entry(workingCopyId).rootPath;
    const { budget } = options;
    let current: RevisionRecord | undefined;
    if (revision === undefined) {
      current = await this.revision(workingCopyId, budget);
      revision = current.contentRevision;
    }
    let snapshot: SnapshotRecord;
    try { snapshot = await readSnapshotManifest(root, revision, budget, this.fileCache); }
    catch (error) {
      if (!(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error;
      if (options.requireSaved) throw error;
      const prefix = historyPrefix(revision);
      // A read-only caller can use live members only when this revision has no
      // history directory. A damaged saved manifest must still fail closed.
      const existing = await resolveProjectPath(root, prefix, { internal: true, budget });
      try { await lstat(existing); }
      catch (missing) {
        if (!isMissing(missing)) throw missing;
        const designSystemRoot = await this.resolveLiveDesignSystemRoot(root, budget);
        if (options.readOnly) {
          if (!current) {
            const cached = this.liveCache.get(workingCopyId);
            if (cached && cached.revision.contentRevision === revision) {
              current = cached.revision;
            } else {
              throw error;
            }
          }
          return createSnapshotReader(root, { ...current, available: false }, budget, designSystemRoot);
        }
        if (!budget) {
          snapshot = await this.ensureSnapshot(workingCopyId, revision);
          return createSnapshotReader(root, snapshot);
        }
        const record = current ?? await this.revision(workingCopyId, budget);
        if (record.contentRevision !== revision) throw new DesignError('snapshot_unavailable', 'This historical source revision was not saved; a hash alone is not a snapshot');
        snapshot = await ensureRevisionSnapshot(root, record, budget, designSystemRoot);
        return createSnapshotReader(root, snapshot, budget);
      }
      throw error;
    }
    return createSnapshotReader(root, snapshot, budget);
  }
  /** A candidate only. The renderer verifies the saved descriptors and their links. */
  selectionLocation(workingCopyId: string, artboardId: string, revision: string): SnapshotSelectionLocation | undefined {
    const cached = this.liveCache.get(workingCopyId);
    if (cached?.revision.contentRevision !== revision) return;
    const board = cached.topology.artboards.find(({ value }) => value.id === artboardId);
    const page = board && cached.topology.pages.find(({ value }) => value.id === board.value.pageId);
    const canvas = page && cached.topology.canvases.find(({ value }) => value.id === page.value.canvasId);
    if (board && page && canvas) return { artboardPath: board.path, pagePath: page.path, canvasPath: canvas.path, pageId: page.value.id, canvasId: canvas.value.id };
  }
  async readBytes(workingCopyId: string, relative: string, revision?: string): Promise<Uint8Array> {
    const entry = this.entry(workingCopyId);
    if (revision && isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'Private files are not snapshot source inputs');
    if (revision) return (await this.openSnapshot(workingCopyId, revision)).readBytes(relative);
    const designSystemRoot = await this.resolveDesignSystemRoot(workingCopyId);
    await resolveProjectPath(entry.rootPath, relative, { designSystemRoot });
    return readSourceView<Uint8Array>(entry.rootPath, async () => {
      const record = await this.liveRevision(entry.rootPath);
      if (!record.files.some((file) => file.path === relative)) throw new DesignError('forbidden_path', 'File is outside declared project source inputs', { path: relative });
      return readProjectBytes(entry.rootPath, relative, false, undefined, undefined, designSystemRoot);
    }, async pin => (await this.openSnapshot(workingCopyId, pin, { requireSaved: true })).readBytes(relative));
  }
  async readFile(workingCopyId: string, relative: string, revision?: string): Promise<FileContent> { const bytes = await this.readBytes(workingCopyId, relative, revision); return { path: relative, content: Buffer.from(bytes).toString('utf8'), hash: hashBytes(bytes) }; }
  async writeMetadata(workingCopyId: string, relative: string, content: string): Promise<void> {
    if (!relative.startsWith('.system/review/')) throw new DesignError('forbidden_path', 'Metadata writes are restricted to review storage');
    await atomicProjectWrite(this.entry(workingCopyId).rootPath, relative, content, true);
  }
  async writeExport(workingCopyId: string, relativeName: string, bytes: Uint8Array): Promise<void> { await atomicProjectWrite(this.entry(workingCopyId).rootPath, `exports/${relativeName}`, bytes, true); }
  async exportFiles(workingCopyId: string, revision: string, maximumBytes?: number): Promise<{ path: string; bytes: Uint8Array }[]> {
    return collectExportFiles(this.entry(workingCopyId).rootPath, await this.ensureSnapshot(workingCopyId, revision), maximumBytes);
  }
  async readLiveApprovalTopology(workingCopyId: string): Promise<{ manifest: Manifest; topology: ProjectTopology; contentRevision: string } | undefined> {
    this.entry(workingCopyId);
    const cached = this.options.watch === false ? undefined : this.liveCache.get(workingCopyId);
    return cached && { manifest: cached.manifest, topology: cached.topology, contentRevision: cached.revision.contentRevision };
  }
  private liveStatePort(entry: RegistryEntry) {
    const refreshLiveState = async (): Promise<LiveTopologyState> => {
      let designSystemRoot: string | undefined;
      const loaded = await loadProject(entry.rootPath, undefined, async (manifest) => (designSystemRoot = await this.resolveDesignSystemRootForManifest(manifest)), this.fileCache);
      if (loaded.manifest.projectId !== entry.projectId) throw new DesignError('source_conflict', 'Manifest projectId differs from the registered working copy');
      const revision = await scanRevision(entry.rootPath, loaded.manifest, (await inspectGit(entry.rootPath)).gitCommit, undefined, designSystemRoot, { loaded, cache: this.fileCache });
      const next: CachedLiveState = { manifest: loaded.manifest, topology: loaded.topology, revision, ...(designSystemRoot ? { designSystemRoot } : {}) };
      this.liveCache.set(entry.workingCopyId, next);
      return { ...next, fromCache: false };
    };
    const getLiveState = async (): Promise<LiveTopologyState> => {
      const cached = this.options.watch === false ? undefined : this.liveCache.get(entry.workingCopyId);
      return cached ? { ...cached, fromCache: true } : refreshLiveState();
    };
    const invalidateLiveState = (): void => {
      this.liveCache.delete(entry.workingCopyId);
    };
    return { root: entry.rootPath, workingCopyId: entry.workingCopyId, getLiveState, refreshLiveState, invalidateLiveState };
  }
  async applyCanvasEdit(edit: CanvasEdit): Promise<ApplyChangesResult | undefined> {
    const entry = this.entry(edit.input.workingCopyId);
    const commit = await applyCanvasEdit(this.liveStatePort(entry), edit);
    if (!commit) return;
    const existing = this.liveCache.get(entry.workingCopyId);
    if (existing?.revision.contentRevision === commit.result.previousRevision) {
      this.liveCache.set(entry.workingCopyId, { ...existing, manifest: commit.manifest ?? existing.manifest, revision: commit.revision, topology: commit.topology });
    }
    if (commit.written.length) {
      if (commit.result.changedPaths.includes('design.manifest.json')) await this.syncWatcher(entry.workingCopyId, commit.result.contentRevision);
      this.watchers.get(entry.workingCopyId)?.markWritten(commit.result.contentRevision, commit.written);
      this.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: commit.result.contentRevision,
        changedPaths: commit.result.changedPaths, diagnostics: [], artboardEdit: commit.result });
    }
    return commit.result;
  }
  async applyArtboardApproval(input: SetArtboardApprovalInput, actor: OperationActor): Promise<SetArtboardApprovalOutput> {
    const entry = this.entry(input.workingCopyId);
    return serializeSourceWrite(entry.rootPath, async () => {
      const release = await acquireSourceLock(entry.rootPath);
      try {
        await recoverTransactions(entry.rootPath);
        const { topology, revision } = await this.liveStatePort(entry).refreshLiveState();
        const currentRevision = revision.contentRevision;
        if (input.expectedRevision && input.expectedRevision !== currentRevision) {
          throw new DesignError('source_conflict', 'Source changed before updating artboard approval', { currentRevision });
        }
        const review = await storeApprovalChange(entry.rootPath, topology, input, actor.kind);
        const all = buildApprovalItems(review.topology);
        const updated = all.filter(item => review.ids.has(item.artboardId));
        if (review.changed) this.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: currentRevision,
          changedPaths: [], diagnostics: [], approvalUpdates: updated, reviewSequence: review.reviewSequence });
        return { workingCopyId: entry.workingCopyId, previousRevision: currentRevision, contentRevision: currentRevision,
          beforeSnapshot: currentRevision, afterSnapshot: currentRevision, changedPaths: [], impact: { artboardIds: [] }, diagnostics: [],
          reviewRevision: review.reviewRevision, reviewSequence: review.reviewSequence, updated, counts: countArtboardApprovals(all) };
      } finally { await release(); }
    });
  }

  async markMcpArtboardsInProgress(workingCopyId: string, receipt: string, select: (topology: ProjectTopology) => ReadonlySet<string>) {
    const entry = this.entry(workingCopyId);
    return serializeSourceWrite(entry.rootPath, async () => {
      const release = await acquireSourceLock(entry.rootPath);
      try {
        await recoverTransactions(entry.rootPath);
        const { topology, revision } = await this.liveStatePort(entry).refreshLiveState();
        const ids = select(topology);
        if (!ids.size) return;
        const review = await storeMcpArtboardsInProgress(entry.rootPath, topology, ids, receipt);
        if (!review) return;
        this.emit({ type: 'project-changed', workingCopyId, contentRevision: revision.contentRevision, changedPaths: [], diagnostics: [],
          approvalUpdates: buildApprovalItems(review.topology).filter(item => review.ids.has(item.artboardId)), reviewSequence: review.reviewSequence });
      } finally { await release(); }
    });
  }
  async applyArtboardAppearance(input: SetArtboardAppearanceInput, actor?: 'agent' | 'human'): Promise<SetArtboardAppearanceOutput> {
    const entry = this.entry(input.workingCopyId);
    const commit = await applyArtboardAppearanceTransaction(this.liveStatePort(entry), input, actor);
    const existing = this.liveCache.get(entry.workingCopyId);
    if (existing) this.liveCache.set(entry.workingCopyId, { ...existing, revision: commit.nextRevision, topology: commit.nextTopology });
    if (commit.changed) {
      this.watchers.get(entry.workingCopyId)?.markWritten(commit.output.contentRevision, commit.writtenStats);
      this.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: commit.output.contentRevision,
        previousRevision: commit.output.previousRevision, appearanceOperationId: input.operationId,
        changedPaths: commit.output.changedPaths, diagnostics: commit.output.diagnostics, ...(commit.output.artboard
        ? { appearanceUpdates: [{ artboardId: commit.output.artboardId, artboard: commit.output.artboard }] } : {}) });
    }
    return commit.output;
  }
  notifyReviewChanged(event: { workingCopyId: string; threadId?: string; artboardId?: string; action: 'created' | 'replied' | 'updated' | 'deleted' }): void {
    this.emit({ type: 'review_changed', ...event });
  }
  async applyScreenTransitions(input: SetScreenTransitionsInput, actor: OperationActor): Promise<SetScreenTransitionsOutput> {
    const entry = this.entry(input.workingCopyId);
    const commit = await applyScreenTransitionsTransaction(this.liveStatePort(entry), input, actor);
    const existing = this.liveCache.get(entry.workingCopyId);
    if (existing) this.liveCache.set(entry.workingCopyId, { ...existing, revision: commit.nextRevision, topology: commit.nextTopology });
    if (commit.changed) {
      this.watchers.get(entry.workingCopyId)?.markWritten(commit.output.contentRevision, commit.writtenStats);
      this.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: commit.output.contentRevision, previousRevision: commit.output.previousRevision, changedPaths: commit.output.changedPaths, diagnostics: commit.output.diagnostics, transitionUpdates: commit.output.updatedArtboards });
    }
    return commit.output;
  }
  async applyFiles(input: ApplyChangesInput, afterGuard?: () => Promise<void>): Promise<ApplyChangesResult> {
    const entry = this.entry(input.workingCopyId);
    const designSystemRoot = await this.resolveDesignSystemRoot(entry.workingCopyId);
    const result = await applyTransaction({ root: entry.rootPath, workingCopyId: entry.workingCopyId, revision: () => this.liveRevision(entry.rootPath), guard: this.mutationGuard, designSystemRoot, resolveDesignSystemRoot: (manifest) => this.resolveDesignSystemRootForManifest(manifest), onRecovered: () => { this.liveCache.delete(entry.workingCopyId); } }, input, afterGuard);
    this.liveCache.delete(entry.workingCopyId);
    if (result.changedPaths.includes('design.manifest.json')) await this.syncWatcher(entry.workingCopyId, result.contentRevision);
    return this.notifyWrite(entry, result);
  }
  async applyPreparedFiles(id: string, operationId: string, fingerprint: string, prepare: PrepareSourceChanges, validate?: ValidateStagedSource) {
    const entry = this.entry(id);
    const designSystemRoot = await this.resolveDesignSystemRoot(entry.workingCopyId);
    const result = await applyPreparedTransaction({ root: entry.rootPath, workingCopyId: id, revision: () => this.liveRevision(entry.rootPath), guard: this.mutationGuard, designSystemRoot, resolveDesignSystemRoot: (manifest) => this.resolveDesignSystemRootForManifest(manifest), onRecovered: () => { this.liveCache.delete(entry.workingCopyId); } }, operationId, fingerprint, prepare, validate);
    this.liveCache.delete(entry.workingCopyId);
    if (result.changedPaths.includes('design.manifest.json')) await this.syncWatcher(entry.workingCopyId, result.contentRevision);
    return this.notifyWrite(entry, result);
  }
  private notifyWrite(entry: RegistryEntry, result: ApplyChangesResult) {
    this.watchers.get(entry.workingCopyId)?.markWritten(result.contentRevision);
    this.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: result.contentRevision, changedPaths: result.changedPaths, diagnostics: result.diagnostics });
    this.emit({ type: 'preview-invalidated', workingCopyId: entry.workingCopyId, contentRevision: result.contentRevision, artboardIds: result.impact.artboardIds }); return result;
  }
  async restore(input: { workingCopyId: string; snapshotRevision: string; expectedRevision: string }): Promise<ApplyChangesResult> {
    const target = await this.ensureSnapshot(input.workingCopyId, input.snapshotRevision);
    const current = await this.revision(input.workingCopyId);
    const root = this.entry(input.workingCopyId).rootPath;
    const designSystemRoot = await this.resolveDesignSystemRoot(input.workingCopyId);
    const currentFiles = new Map(current.files.map((file) => [file.path, file]));
    const savedFiles = new Set(target.files.map((file) => file.path));
    const paths = new Set([...currentFiles.keys(), ...savedFiles]);
    const changes: ApplyChangesInput['changes'] = [];
    for (const relative of paths) {
      if (designSystemRoot && isDesignSystemPath(relative)) continue;
      const expectedHash = currentFiles.get(relative)?.hash ?? null;
      const saved = savedFiles.has(relative);
      const content = saved ? (await readProjectBytes(root, `${historyPrefix(input.snapshotRevision)}/files/${relative}`, true)).toString('base64') : null;
      changes.push({ path: relative, expectedHash, content, encoding: 'base64' });
    }
    return this.applyFiles({
      workingCopyId: input.workingCopyId,
      operationId: `restore-${randomUUID()}`,
      expectedRevision: input.expectedRevision,
      changeScope: { kind: 'project' },
      changes,
    });
  }
  async mutateTopology(input: TopologyInput, beforeCommit?: (deletedArtboardIds: readonly string[]) => Promise<void>): Promise<ApplyChangesResult> {
    const result = await mutateTopology(this, input, beforeCommit);
    if (input.kind === 'delete' && input.entity === 'canvas' && input.id) {
      try {
        await this.recents.removeCanvas(input.workingCopyId, input.id);
      } catch {
        process.emitWarning('Failed to update recents after canvas deletion; committed topology remains saved', {
          code: 'design_recents_failed',
        });
      }
    }
    return result;
  }
  async importProject(input: ImportInput): Promise<ImportReport> { return this.importer.importProject(input); }
  async saveUiState({ workingCopyId, ...state }: { workingCopyId: string } & UiState, session = this.internalUiSession): Promise<RegistryEntry> {
    const entry = this.entry(workingCopyId);
    await this.uiSessions.save(session, workingCopyId, state);
    return { ...entry, uiState: state };
  }
  onChange(listener: (event: WorkspaceEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private emit(event: WorkspaceEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch (error) {
        try { if(this.options.onSubscriberError) this.options.onSubscriberError(error); else process.emitWarning('Design event subscriber failed; committed source remains saved',{code:'design_listener_failed'}); } catch { /* Notification reporting cannot change an authored transaction receipt. */ }
      }
    }
  }
  async close(): Promise<void> { this.closed = true; await Promise.all([...this.watchers.values()].map((watcher) => watcher.close())); this.watchers.clear(); this.watcherDesignSystems.clear(); await Promise.allSettled([...this.pendingProjectRevisions.values(), ...this.pendingSnapshots.values()]); this.liveCache.clear(); this.fileCache.close(); this.listeners.clear(); }
}
export async function createWorkspaceService(options: WorkspaceOptions): Promise<ProjectWorkspace> { await mkdir(options.stateDir, { recursive: true }); const service = new ProjectWorkspace(options); await service.initialize(); return service; }
