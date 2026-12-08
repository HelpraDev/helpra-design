import { WorkspaceReads } from './workspace-reads.js';
import { WorkspaceSystems } from './workspace-systems.js';
import { WorkspaceEdits } from './workspace-edits.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { UiState } from '../contracts/ui-session.js';
import { LocalUiSessions } from './ui-sessions.js';
import { attachWorkspaceFileCache, FileCache } from './file-cache.js';
import { mkdir, realpath, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { manifestSchema } from '../contracts/project.js';
import type { ApplyChangesInput, ApplyChangesResult, FileContent, ImportInput, ImportReport, OpenProjectInput, ProjectContext, RegistryEntry, TopologyInput, WorkspaceEvent, WorkspaceService } from '../contracts/project.js';
import type { RenameCanvasInput } from '../contracts/canvas-name.js';
import type { ListRecentsOutput, RecentItem, TouchRecentInput } from '../contracts/recents.js';
import { createSkeleton } from './demo.js';
import { loadProject, parseFile } from './format.js';
import { atomicProjectWrite, hashBytes, isDesignSystemPath, isMissing, readProjectBytes, resolveProjectPath, sameFilesystemPath } from './paths.js';
import { historyPrefix } from './revisions.js';
import { createSnapshotReader } from './snapshot-reader.js';
import { collectExportFiles } from './export-files.js';
import { LocalRegistry } from './registry.js';
import { LocalRecents } from './recents.js';
import { listValidatedRecents, recordRecentVisit } from './catalog-summary.js';
import { createConcurrencyLimiter } from '../shared/concurrency.js';
import { DesignSystemsRegistry } from './design-systems.js';
import { sourceReceiptContext } from './source-receipt-context.js';
import { applyPreparedTransaction, applyTransaction, recoverProject, type PrepareSourceChanges, type ValidateStagedSource } from './transactions.js';
import { editCanvasName, editProjectMetadata, type MetadataEdit } from './project-metadata.js';
import { verifiedSourceChange } from './verified-source-change.js';
import { watchProject } from './watch.js';
import { cloneRepository, inspectGit } from './git.js';
import { mutateTopology, mutateTopologyBatch } from './topology.js';
import { missingCanvasSteps } from './initial-canvas.js';
import { createImporter } from './imports.js';
import { readSourceView } from './source-view.js';
import type { SourceMutationGuard, WorkspaceOptions } from './workspace.types.js';
import { usesCanonicalWorkflowSource, type WorkflowView } from './workflow/projection.js';
import { SharedPackages } from './shared-packages.js';
import { directoryIdentity } from './checkpoint-directories.js';
import { withSnapshotReadScope } from './snapshot-read-scope.js';

export type { WorkspaceOptions } from './workspace.types.js';
export class ProjectWorkspace implements WorkspaceService {
  readonly sharedPackages: SharedPackages;
  private readonly registry: LocalRegistry;
  private readonly uiSessions: LocalUiSessions;
  private readonly internalUiSession = createHash('sha256').update(randomUUID()).digest('hex');
  private readonly designSystems: DesignSystemsRegistry;
  private readonly systems: WorkspaceSystems;
  private readonly recents: LocalRecents;
  private readonly listeners = new Set<(event: WorkspaceEvent) => void>();
  private readonly watchers = new Map<string, ReturnType<typeof watchProject>>();
  private readonly watcherDesignSystems = new Map<string, string | undefined>();
  private readonly fileCache = new FileCache();
  private readonly catalogReadLimiter = createConcurrencyLimiter(8);
  private readonly importer = createImporter(this);
  private closed = false;
  private openQueue: Promise<void> = Promise.resolve();
  private mutationGuard?: SourceMutationGuard;
  private workflow?: WorkflowView;
  setWorkflowView(view: WorkflowView): void { this.workflow = view; }
  workflowView(): WorkflowView | undefined { return usesCanonicalWorkflowSource() ? undefined : this.workflow; }
  setMutationGuard(guard: SourceMutationGuard): void { this.mutationGuard = guard; }
  get stateDir(): string { return this.options.stateDir; }
  get workspaceRoot(): string { return this.options.registryDir ?? this.stateDir; }
  private readonly reads: WorkspaceReads = new WorkspaceReads({
    entry: id => this.entry(id), findWorkingCopy: id => this.findWorkingCopy(id), watch: () => this.options.watch,
    sourceReadOnly: () => this.options.sourceReadOnly, checkpointIdentity: id => this.registry.checkpointIdentity(id),
    revision: (id, budget, signal, topologyRevision) => this.revision(id, budget, signal, topologyRevision),
    ensureSnapshot: (id, revision, options) => this.ensureSnapshot(id, revision, options),
    workflowView: () => this.workflowView(), checkpointWorkflow: () => this.workflow, resolveSystemRoot: async ref => (await this.designSystems.resolveForProject(ref)).rootPath,
    fileCache: this.fileCache, sharedPackages: () => this.sharedPackages, catalogReadLimiter: this.catalogReadLimiter,
  });
  private readonly edits = new WorkspaceEdits({
    entry: id => this.entry(id), emit: event => this.emit(event), reads: this.reads,
    syncWatcher: (id, revision) => this.syncWatcher(id, revision), watcher: id => this.watchers.get(id),
  });

  invalidateDesignSystemCache(canonicalRoot: string): void { this.reads.invalidateSystem(canonicalRoot); }
  constructor(private readonly options: WorkspaceOptions) {
    attachWorkspaceFileCache(this, this.fileCache);
    const registryDir = options.registryDir ?? options.stateDir;
    this.registry = new LocalRegistry(registryDir, options.managedRegistry);
    this.sharedPackages = new SharedPackages(registryDir, options.stateDir, options.sharedPackages !== false && !options.sourceReadOnly);
    this.designSystems = new DesignSystemsRegistry(registryDir, options.managedRegistry);
    this.recents = new LocalRecents(options.stateDir);
    this.systems = new WorkspaceSystems({
      closed: () => this.closed, listCopies: () => this.registry.list(),
      readManifest: id => this.reads.readManifestDescriptor(id), readFile: (id, file) => this.readFile(id, file),
      applyFiles: input => this.applyFiles(input), restartWatchers: id => this.restartWatchersForSystem(id),
      syncWatcher: (id, revision) => this.syncWatcher(id, revision), removeRecent: id => this.recents.removeDesignSystem(id).then(() => undefined),
      registry: this.designSystems, fileCache: this.fileCache, catalogReadLimiter: this.catalogReadLimiter,
    });
    this.uiSessions = new LocalUiSessions(options.uiSessionsDir ?? path.join(options.stateDir, 'ui-sessions'));
  }
  resolveDesignSystemRoot = (...args: Parameters<WorkspaceReads['resolveDesignSystemRoot']>) => this.reads.resolveDesignSystemRoot(...args);
  readManifest = (...args: Parameters<WorkspaceReads['readManifest']>) => this.reads.readManifest(...args);
  summarizeProjectCatalog = (...args: Parameters<WorkspaceReads['summarizeProjectCatalog']>) => this.reads.summarizeProjectCatalog(...args);
  getProject = (...args: Parameters<WorkspaceReads['getProject']>) => this.reads.getProject(...args);
  getProjectRevision = (...args: Parameters<WorkspaceReads['getProjectRevision']>) => this.reads.getProjectRevision(...args);
  revision = (...args: Parameters<WorkspaceReads['revision']>) => this.reads.revision(...args);
  getSnapshot = (...args: Parameters<WorkspaceReads['getSnapshot']>) => this.reads.getSnapshot(...args);
  async readSnapshotBytes(workingCopyId: string, relative: string, revision: string): Promise<Uint8Array> {
    return withSnapshotReadScope(async () => {
      const record = await this.getSnapshot(workingCopyId, revision);
      return createSnapshotReader(this.entry(workingCopyId).rootPath, record, undefined, undefined, this.fileCache).readBytes(relative);
    });
  }
  ensureSnapshot = (...args: Parameters<WorkspaceReads['ensureSnapshot']>) => this.reads.ensureSnapshot(...args);
  scheduleCheckpointMaintenance = (...args: Parameters<WorkspaceReads['scheduleCheckpointMaintenance']>) => this.reads.scheduleCheckpointMaintenance(...args);
  leaseSnapshots = (...args: Parameters<WorkspaceReads['leaseSnapshots']>) => this.reads.leaseSnapshots(...args);
  openSnapshot = (...args: Parameters<WorkspaceReads['openSnapshot']>) => this.reads.openSnapshot(...args);
  openCanonicalSnapshot = (...args: Parameters<WorkspaceReads['openCanonicalSnapshot']>) => this.reads.openCanonicalSnapshot(...args);
  selectionLocation = (...args: Parameters<WorkspaceReads['selectionLocation']>) => this.reads.selectionLocation(...args);
  readBytes = (...args: Parameters<WorkspaceReads['readBytes']>) => this.reads.readBytes(...args);
  readLiveApprovalTopology = (...args: Parameters<WorkspaceReads['readLiveApprovalTopology']>) => this.reads.readLiveApprovalTopology(...args);
  designSystemAvailable = (...args: Parameters<WorkspaceSystems['designSystemAvailable']>) => this.systems.designSystemAvailable(...args);
  listDesignSystems = (...args: Parameters<WorkspaceSystems['listDesignSystems']>) => this.systems.listDesignSystems(...args);
  registerDesignSystem = (...args: Parameters<WorkspaceSystems['registerDesignSystem']>) => this.systems.registerDesignSystem(...args);
  cloneDesignSystem = (...args: Parameters<WorkspaceSystems['cloneDesignSystem']>) => this.systems.cloneDesignSystem(...args);
  updateDesignSystem = (...args: Parameters<WorkspaceSystems['updateDesignSystem']>) => this.systems.updateDesignSystem(...args);
  removeDesignSystem = (...args: Parameters<WorkspaceSystems['removeDesignSystem']>) => this.systems.removeDesignSystem(...args);
  resolveRegisteredDesignSystem = (...args: Parameters<WorkspaceSystems['resolveRegisteredDesignSystem']>) => this.systems.resolveRegisteredDesignSystem(...args);
  resolveBrowsableDesignSystem = (...args: Parameters<WorkspaceSystems['resolveBrowsableDesignSystem']>) => this.systems.resolveBrowsableDesignSystem(...args);
  designSystemRegistration = (systemId: string) => this.systems.designSystemRegistration(systemId);
  designSystemRegistrationOwner = (systemId: string) => this.systems.designSystemRegistrationOwner(systemId);
  designSystemRoot = (...args: Parameters<WorkspaceSystems['designSystemRoot']>) => this.systems.designSystemRoot(...args);
  touchRegisteredDesignSystem = (...args: Parameters<WorkspaceSystems['touchRegisteredDesignSystem']>) => this.systems.touchRegisteredDesignSystem(...args);
  skeletonOptions = (...args: Parameters<WorkspaceSystems['skeletonOptions']>) => this.systems.skeletonOptions(...args);
  setProjectDesignSystem = (...args: Parameters<WorkspaceSystems['setProjectDesignSystem']>) => this.systems.setProjectDesignSystem(...args);
  applyCanvasEdit = (...args: Parameters<WorkspaceEdits['applyCanvasEdit']>) => this.edits.applyCanvasEdit(...args);
  applyArtboardLayout = (...args: Parameters<WorkspaceEdits['applyArtboardLayout']>) => this.edits.applyArtboardLayout(...args);
  applyArtboardApproval = (...args: Parameters<WorkspaceEdits['applyArtboardApproval']>) => this.edits.applyArtboardApproval(...args);
  markMcpArtboardsInProgress = (...args: Parameters<WorkspaceEdits['markMcpArtboardsInProgress']>) => this.edits.markMcpArtboardsInProgress(...args);
  applyArtboardAppearance = (...args: Parameters<WorkspaceEdits['applyArtboardAppearance']>) => this.edits.applyArtboardAppearance(...args);
  applyScreenTransitions = (...args: Parameters<WorkspaceEdits['applyScreenTransitions']>) => this.edits.applyScreenTransitions(...args);
  async initialize(): Promise<void> {
    await this.registry.load();
    await this.designSystems.load();
    const copies = this.registry.list();
    await this.recents.load(new Map(copies.map(copy => [copy.workingCopyId, copy.projectId])),
      async items => {
        const deferred: RecentItem[] = [];
        const available = await listValidatedRecents(items, copies, this.readRecentSystem,
          id => this.summarizeProjectCatalog(id), undefined, item => deferred.push(item));
        return [...available, ...deferred];
      });
    await this.sharedPackages.load();
  }
  private entry(id: string): RegistryEntry { if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped'); return this.registry.get(id); }
  findWorkingCopy(id: string): RegistryEntry | undefined { return this.closed ? undefined : this.registry.find(id); }
  async listWorkingCopies(session?: string): Promise<RegistryEntry[]> {
    const entries = this.registry.list();
    if (!session) return entries;
    const projects = await this.uiSessions.read(session);
    return entries.map(entry => {
      const uiState = projects[entry.workingCopyId];
      return uiState ? { ...entry, uiState } : entry;
    });
  }
  private async restartWatchersForSystem(systemId: string): Promise<void> {
    for (const [workingCopyId] of this.watchers) {
      try {
        const manifest = await this.readManifest(workingCopyId);
        if (manifest.designSystemRef?.systemId === systemId) await this.syncWatcher(workingCopyId);
      } catch { /* Ignore closed or unreachable working copies during watcher sync. */ }
    }
  }
  async watchSource(workingCopyId: string): Promise<void> {
    if (!this.watchers.has(workingCopyId) && this.options.watch !== false) {
      const base = this.reads.liveCache.get(workingCopyId)?.revision ?? await this.revision(workingCopyId).catch(() => undefined);
      await this.syncWatcher(workingCopyId, base?.contentRevision);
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
    if (this.closed) return;
    const watcher = watchProject({
      root: entry.rootPath,
      ...(designSystemRoot ? { designSystemRoot } : {}),
      workingCopyId: entry.workingCopyId,
      revision: () => this.revision(entry.workingCopyId),
      artboardIds: async () => {
        const cached = this.reads.liveCache.get(entry.workingCopyId);
        if (cached) return cached.topology.artboards.map(board => board.value.id);
        return (await loadProject(entry.rootPath, undefined, await this.resolveDesignSystemRoot(entry.workingCopyId), this.fileCache)).topology.artboards.map(board => board.value.id);
      },
      emit: (event) => this.emit(event),
      onExternalChange: () => { this.reads.liveCache.delete(entry.workingCopyId); },
    });
    if (writtenRevision) watcher.markWritten(writtenRevision);
    this.watchers.set(entry.workingCopyId, watcher);
    this.watcherDesignSystems.set(entry.workingCopyId, designSystemRoot);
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
      const state = this.reads.liveCache.get(input.workingCopyId);
      return state ? { ...state, fromCache: true } : undefined;
    };
    const commit = await editProjectMetadata(this.reads.liveStatePort(entry), entry.projectId, input, cached);
    if (commit.written) {
      const state = cached();
      if (state && commit.revision && state.revision.contentRevision === commit.previousRevision) {
        this.reads.liveCache.set(input.workingCopyId, { ...state, manifest: commit.manifest, revision: commit.revision, verification: undefined });
      } else {
        this.reads.liveCache.delete(input.workingCopyId);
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
    const { result, revision, topology, written } = await editCanvasName(this.reads.liveStatePort(entry), input);
    if (written) {
      const cached = this.reads.liveCache.get(input.workingCopyId);
      if (cached?.revision.contentRevision === result.previousRevision) {
        this.reads.liveCache.set(input.workingCopyId, { ...cached, topology, revision, verification: undefined });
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
    this.reads.liveCache.delete(workingCopyId);
    const removed = await this.registry.remove(workingCopyId);
    if (removed) this.reads.forgetTopology(workingCopyId);
    await this.recents.removeProject(workingCopyId);
    return { removed, workingCopyId };
  }
  async listRecents(limit?: number): Promise<RecentItem[]> {
    return (await this.readRecentHistory(limit)).items;
  }
  async readRecentHistory(limit?: number, workingCopyId?: string): Promise<ListRecentsOutput> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    const unavailableSystemIds = new Set<string>();
    const readSystem = async (id: string) => {
      const system = await this.readRecentSystem(id).catch(() => undefined);
      if (!system) unavailableSystemIds.add(id);
      return system;
    };
    const history = this.recents.list().filter(item => !workingCopyId || item.kind === 'canvas' && item.workingCopyId === workingCopyId);
    const items = await listValidatedRecents(history, this.registry.list(), readSystem,
      id => this.summarizeProjectCatalog(id), limit);
    for (const item of items) if (item.kind === 'design_system') unavailableSystemIds.delete(item.systemId);
    return unavailableSystemIds.size ? { items, unavailableSystemIds: [...unavailableSystemIds] } : { items };
  }
  private readRecentSystem = async (systemId: string) => {
    const entry = this.designSystems.find(systemId);
    if (!entry) return;
    await this.resolveBrowsableDesignSystem(systemId);
    return entry;
  };
  async touchRecent(input: TouchRecentInput): Promise<RecentItem> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    return recordRecentVisit(this.recents, input, (id) => this.designSystems.get(id), (id) => this.summarizeProjectCatalog(id));
  }
  async openProject(input: OpenProjectInput): Promise<ProjectContext> {
    const job=this.openQueue.then(()=>this.openProjectNow(input)); this.openQueue=job.then(()=>undefined,()=>undefined); return job;
  }
  async openRestoredProject(rootPath: string, workingCopyId: string): Promise<ProjectContext> {
    const job = this.openQueue.then(() => this.openProjectNow({ rootPath }, workingCopyId));
    this.openQueue = job.then(() => undefined, () => undefined);
    return job;
  }
  private async openProjectNow(input: OpenProjectInput, restoredId?: string): Promise<ProjectContext> {
    if (this.closed) throw new DesignError('service_unavailable', 'The local design service has stopped');
    if (input.create) await createSkeleton(input.rootPath, input.name, { ...await this.skeletonOptions(input.designSystemId), initialCanvas: true });
    const rootPath = await realpath(input.rootPath).catch(error => {
      if (isMissing(error) || (error instanceof Error && 'code' in error && error.code === 'ENOTDIR')) {
        throw new DesignError('folder_not_found', 'Folder not found.');
      }
      throw error;
    });
    const rootStat = await lstat(rootPath, { bigint: true });
    if (!rootStat.isDirectory()) throw new DesignError('invalid_input', 'Select a project directory');
    if (await recoverProject(rootPath)) {
      for (const existingEntry of this.registry.list()) {
        if (sameFilesystemPath(existingEntry.rootPath, rootPath)) this.reads.liveCache.delete(existingEntry.workingCopyId);
      }
    }
    const liveManifest = await readSourceView(rootPath,
      () => parseFile(rootPath, 'design.manifest.json', manifestSchema),
      async pin => parseFile(await resolveProjectPath(rootPath, historyPrefix(pin) + '/files', { internal: true }), 'design.manifest.json', manifestSchema));
    const designSystemRoot = await this.reads.resolveDesignSystemRootForManifest(liveManifest);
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
    const upsertResult = await this.registry.upsert(entry, directoryIdentity(rootStat));
    if (!this.options.sourceReadOnly && missingCanvasSteps(loaded.topology).length) {
      await this.ensureEditableTopology(upsertResult.entry.workingCopyId);
    }
    const context = await this.getProject(upsertResult.entry.workingCopyId);
    const diagnostics = upsertResult.warning ? [...context.diagnostics, upsertResult.warning] : context.diagnostics;
    await this.syncWatcher(upsertResult.entry.workingCopyId, context.contentRevision);
    this.reads.scheduleCheckpointMaintenance(upsertResult.entry.workingCopyId, context.contentRevision);
    return { ...context, diagnostics };
  }
  async ensureEditableTopology(workingCopyId: string): Promise<{ initialized: boolean }> {
    if (this.options.sourceReadOnly) throw new DesignError('forbidden', 'Published topology is read-only');
    const port = this.reads.liveStatePort(this.entry(workingCopyId));
    for (let attempt = 0; ; attempt++) {
      const { topology, revision } = await port.refreshLiveState();
      const steps = missingCanvasSteps(topology);
      if (!steps.length) return { initialized: false };
      try {
        const capture = sourceReceiptContext();
        await mutateTopologyBatch(this, { workingCopyId, expectedRevision: capture?.baseRevision ?? revision.contentRevision,
          operationId: capture?.operationId ?? randomUUID(), steps });
        return { initialized: true };
      } catch (error) {
        if (attempt || !(error instanceof DesignError) || error.code !== 'source_conflict') throw error;
      }
    }
  }
  async cloneProject(input: { repository: string; destination: string; branch?: string; designSubdir?: string }): Promise<ProjectContext> { return this.openProject({ rootPath: await cloneRepository(input) }); }
  async readFile(workingCopyId: string, relative: string, revision?: string): Promise<FileContent> { const bytes = await this.readBytes(workingCopyId, relative, revision); return { path: relative, content: Buffer.from(bytes).toString('utf8'), hash: hashBytes(bytes) }; }
  async writeMetadata(workingCopyId: string, relative: string, content: string): Promise<void> {
    if (!relative.startsWith('.system/review/')) throw new DesignError('forbidden_path', 'Metadata writes are restricted to review storage');
    await atomicProjectWrite(this.entry(workingCopyId).rootPath, relative, content, true);
  }
  async writeExport(workingCopyId: string, relativeName: string, bytes: Uint8Array): Promise<void> { await atomicProjectWrite(this.entry(workingCopyId).rootPath, `exports/${relativeName}`, bytes, true); }
  async exportFiles(workingCopyId: string, revision: string, maximumBytes?: number): Promise<{ path: string; bytes: Uint8Array }[]> {
    return collectExportFiles(this.entry(workingCopyId).rootPath, await this.ensureSnapshot(workingCopyId, revision), maximumBytes);
  }
  notifyReviewChanged(event: { workingCopyId: string; threadId?: string; artboardId?: string; action: 'created' | 'replied' | 'updated' | 'deleted' }): void {
    this.emit({ type: 'review_changed', ...event });
  }
  notifyWorkflowChanged(workingCopyId: string): void {
    this.emit({ type: 'workflow-changed', workingCopyId });
  }
  notifyVisibilityChanged(workingCopyId: string, contentRevision: string, artboardIds: string[]): void {
    this.emit({ type: 'project-changed', workingCopyId, contentRevision, changedPaths: [], diagnostics: [] });
    if (!artboardIds.length) return;
    this.emit({ type: 'preview-invalidated', workingCopyId, contentRevision, artboardIds });
    this.notifyReviewChanged({ workingCopyId, action: 'updated' });
  }
  async applyFiles(input: ApplyChangesInput, afterGuard?: () => Promise<void>): Promise<ApplyChangesResult> {
    const entry = this.entry(input.workingCopyId);
    const designSystemRoot = await this.resolveDesignSystemRoot(entry.workingCopyId);
    const result = await applyTransaction({ root: entry.rootPath, workingCopyId: entry.workingCopyId, revision: () => this.reads.liveRevision(entry.rootPath), guard: this.mutationGuard, designSystemRoot, resolveDesignSystemRoot: (manifest) => this.reads.resolveDesignSystemRootForManifest(manifest), onRecovered: () => { this.reads.liveCache.delete(entry.workingCopyId); } }, input, afterGuard);
    this.reads.liveCache.delete(entry.workingCopyId);
    if (result.changedPaths.includes('design.manifest.json')) await this.syncWatcher(entry.workingCopyId, result.contentRevision);
    return this.notifyWrite(entry, result);
  }
  async applyPreparedFiles(id: string, operationId: string, fingerprint: string, prepare: PrepareSourceChanges, validate?: ValidateStagedSource) {
    const entry = this.entry(id);
    const designSystemRoot = await this.resolveDesignSystemRoot(entry.workingCopyId);
    const result = await applyPreparedTransaction({ root: entry.rootPath, workingCopyId: id, revision: () => this.reads.liveRevision(entry.rootPath), guard: this.mutationGuard, designSystemRoot, resolveDesignSystemRoot: (manifest) => this.reads.resolveDesignSystemRootForManifest(manifest), onRecovered: () => { this.reads.liveCache.delete(entry.workingCopyId); } }, operationId, fingerprint, prepare, validate);
    this.reads.liveCache.delete(entry.workingCopyId);
    if (result.changedPaths.includes('design.manifest.json')) await this.syncWatcher(entry.workingCopyId, result.contentRevision);
    return this.notifyWrite(entry, result);
  }
  private async notifyWrite(entry: RegistryEntry, result: ApplyChangesResult) {
    this.watchers.get(entry.workingCopyId)?.markWritten(result.contentRevision);
    const change = await verifiedSourceChange(entry.rootPath, result.previousRevision, result.contentRevision);
    this.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: result.contentRevision, changedPaths: result.changedPaths, ...change, diagnostics: result.diagnostics });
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
  async close(): Promise<void> { this.closed = true; await Promise.all([...this.watchers.values()].map((watcher) => watcher.close())); this.watchers.clear(); this.watcherDesignSystems.clear(); await this.reads.close(); this.fileCache.close(); this.listeners.clear(); }
}
export async function createWorkspaceService(options: WorkspaceOptions): Promise<ProjectWorkspace> { await mkdir(options.stateDir, { recursive: true }); const service = new ProjectWorkspace(options); await service.initialize(); return service; }
