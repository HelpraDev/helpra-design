import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { DesignError, relativePathSchema, type Diagnostic } from '../contracts/common.js';
import { manifestSchema } from '../contracts/project.js';
import type { Manifest, ProjectContext, ProjectRevisionContext, ProjectTopology, RegistryEntry, RevisionRecord, SnapshotRecord } from '../contracts/project.js';
import type { ProjectReadBudget, SnapshotCheckpointOptions, SnapshotReader, SnapshotReadOptions, SnapshotSelectionLocation } from '../contracts/project-read.types.js';
import { overlayApprovals, readApprovalState } from './approval-state.js';
import { liveCatalogUpdatedAt, readLiveCatalogTopology, summarizeTopologyCanvases, type ProjectCatalogSummary } from './catalog-summary.js';
import type { FileCache } from './file-cache.js';
import { loadProject, parseDescriptor, parseFile } from './format.js';
import { inspectGit } from './git.js';
import { acquireSourceLock } from './locks.js';
import { buildLiveVerificationFromTrace, createLiveScanTrace, hasLiveTraceConflict, verifyLiveSnapshot, type LiveCacheVerification } from './live-cache-verify.js';
import type { LiveTopologyState } from './live-topology.js';
import { entryStat, hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, readProjectFile, resolveProjectPath } from './paths.js';
import { ensureRevisionSnapshot, historyPrefix, readSnapshot, readSnapshotManifest, scanRevision } from './revisions.js';
import { admitReadCheckpoint, AutomaticSnapshotCapacityError, CheckpointRotationDeferred, maintainCheckpointHistory, tryAutomaticSnapshot } from './snapshot-capacity.js';
import { leaseCheckpoints, retainCheckpoint } from './snapshot-retention.js';
import { registeredDirectoryIdentity, type DirectoryIdentity } from './checkpoint-directories.js';
import { CheckpointMaintenance } from './checkpoint-maintenance.js';
import { protectSnapshotInScope, withSnapshotReadScope } from './snapshot-read-scope.js';
import type { SharedPackages } from './shared-packages.js';
import { createSnapshotReader } from './snapshot-reader.js';
import { readSnapshotTopology } from './snapshot-topology.js';
import { readSourceView } from './source-view.js';
import { recoverTransactions, serializeSourceWrite } from './transactions.js';
import type { WorkflowView } from './workflow/projection.js';
import { LiveTopologyInventory, rethrowTopologyRead } from './live-topology-inventory.js';
import { DescriptorReadBudget } from './descriptor-read-budget.js';

const manifestDescriptorKey = {};
interface CachedLiveState {
  manifest: Manifest;
  topology: ProjectTopology;
  revision: RevisionRecord;
  diagnostics?: Diagnostic[];
  verification?: LiveCacheVerification;
  designSystemRoot?: string;
}

export class WorkspaceReads {
  readonly liveCache = new Map<string, CachedLiveState>();
  private readonly pendingProjectRevisions = new Map<string, Promise<ProjectRevisionContext>>();
  private readonly pendingSnapshots = new Map<string, Promise<SnapshotRecord>>();
  private readonly topologyInventory = new LiveTopologyInventory(entry => this.ports.findWorkingCopy(entry.workingCopyId)?.rootPath === entry.rootPath);
  private readonly checkpointMaintenance = new CheckpointMaintenance();

  constructor(private readonly ports: {
    entry(id: string): RegistryEntry;
    findWorkingCopy(id: string): RegistryEntry | undefined;
    watch(): boolean | undefined;
    sourceReadOnly(): boolean | undefined;
    revision(id: string, budget?: ProjectReadBudget, signal?: AbortSignal, topologyRevision?: string): Promise<RevisionRecord>;
    ensureSnapshot(id: string, revision: string, options?: SnapshotCheckpointOptions): Promise<SnapshotRecord>;
    workflowView(): WorkflowView | undefined;
    checkpointWorkflow(): WorkflowView | undefined;
    checkpointIdentity(id: string): DirectoryIdentity | undefined;
    resolveSystemRoot(ref: NonNullable<Manifest['designSystemRef']>): Promise<string>;
    fileCache: FileCache;
    sharedPackages(): SharedPackages;
    catalogReadLimiter<T>(task: () => Promise<T>): Promise<T>;
  }) {}

  invalidateSystem(canonicalRoot: string): void {
    for (const [workingCopyId, cached] of this.liveCache) {
      if (cached.designSystemRoot === canonicalRoot) this.liveCache.delete(workingCopyId);
    }
  }
  forgetTopology(workingCopyId: string): void { this.topologyInventory.forget(workingCopyId); }

  async close(): Promise<void> {
    await this.checkpointMaintenance.close();
    await Promise.allSettled([...this.pendingProjectRevisions.values(), ...this.pendingSnapshots.values()]);
    this.liveCache.clear();
  }

  async resolveDesignSystemRootForManifest(manifest: Manifest): Promise<string | undefined> {
    if (!manifest.designSystemRef) return undefined;
    return this.ports.resolveSystemRoot(manifest.designSystemRef);
  }
  async resolveLiveDesignSystemRoot(rootPath: string, budget?: ProjectReadBudget, signal?: AbortSignal, known?: ReadonlySet<string>): Promise<string | undefined> {
    const manifest = await parseFile(rootPath, 'design.manifest.json', manifestSchema, budget, undefined, undefined, undefined, undefined, signal, known);
    return this.resolveDesignSystemRootForManifest(manifest);
  }
  async resolveDesignSystemRoot(workingCopyId: string): Promise<string | undefined> {
    const entry = this.ports.entry(workingCopyId);
    return this.resolveLiveDesignSystemRoot(entry.rootPath);
  }
  async readManifest(workingCopyId: string, revision?: string, { canonical = false } = {}) {
    return this.readManifestDescriptor(workingCopyId, { revision, projectVisibility: !canonical });
  }
  async readManifestDescriptor(workingCopyId: string, { revision, projectVisibility = false }:
    { revision?: string | undefined; projectVisibility?: boolean } = {}) {
    const entry = this.ports.entry(workingCopyId);
    if (await realpath(entry.rootPath) !== entry.rootPath || !(await lstat(entry.rootPath)).isDirectory()) throw new DesignError('symlink_escape', 'Registered project root changed');
    const savedManifest = async (pin: string) =>
      (await this.openCanonicalSnapshot(workingCopyId, pin, { requireSaved: true })).readBytes('design.manifest.json');
    const parseManifest = (bytes: Uint8Array): Manifest => {
      let value: unknown;
      try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new DesignError('invalid_input', 'Project manifest is invalid JSON'); }
      return parseDescriptor(value, 'design.manifest.json', manifestSchema);
    };
    const manifest = projectVisibility && this.ports.workflowView()
      ? parseManifest(await this.readBytes(workingCopyId, 'design.manifest.json', revision))
      : revision
        ? parseManifest(await savedManifest(revision))
        : await readSourceView<Manifest>(
          entry.rootPath,
          () => readProjectFile(entry.rootPath, 'design.manifest.json', { memo: { cache: this.ports.fileCache, key: manifestDescriptorKey } }, parseManifest),
          async pin => parseManifest(await savedManifest(pin)),
        );
    if (manifest.projectId !== entry.projectId) throw new DesignError('source_conflict', 'Manifest projectId differs from the registered working copy');
    return manifest;
  }
  async summarizeProjectCatalog(workingCopyId: string, { revision, includeMetadata = false }:
    { revision?: string | undefined; includeMetadata?: boolean } = {}): Promise<ProjectCatalogSummary> {
    const { rootPath, projectId, designSubdir } = this.ports.entry(workingCopyId);
    if (await realpath(rootPath) !== rootPath || !(await lstat(rootPath)).isDirectory()) throw new DesignError('symlink_escape', 'Registered project root changed');
    const workflow = this.ports.workflowView();
    const folder = includeMetadata && !workflow ? relativePathSchema.safeParse(designSubdir ?? path.basename(rootPath)) : undefined;
    const read = async (pin?: string): Promise<ProjectCatalogSummary> => {
      const saved = pin ? await this.openCanonicalSnapshot(workingCopyId, pin, { requireSaved: true, readOnly: true }) : undefined;
      const { source: { manifest, topology }, modified } = saved
        ? { source: await readSnapshotTopology(saved, undefined, this.ports.catalogReadLimiter), modified: undefined }
        : await readLiveCatalogTopology(rootPath, this.ports.fileCache, this.ports.catalogReadLimiter);
      if (manifest.projectId !== projectId) throw new DesignError('source_conflict', 'Manifest projectId differs from the registered working copy');
      const visible = workflow ? await workflow.catalog(workingCopyId, rootPath, topology)
        : revision ? topology : overlayApprovals(topology, await readApprovalState(rootPath, this.ports.fileCache));
      let updatedAt: string | undefined;
      if (includeMetadata) updatedAt = modified
         ? await liveCatalogUpdatedAt(rootPath, { manifest, topology: visible }, modified, this.ports.catalogReadLimiter)
        : saved?.record.createdAt;
      return {
        manifest, ...summarizeTopologyCanvases(visible), updatedAt, projectFolder: folder?.data,
        selectableIds: new Set([...visible.canvases, ...visible.artboards].map(({ value }) => value.id)),
        pageIds: new Set(visible.pages.map(({ value }) => value.id)),
        pagesById: new Map(visible.pages.map(({ value }) => [value.id, value])),
      };
    };
    return revision ? read(revision) : readSourceView(rootPath, () => read(), read);
  }
  async getProject(workingCopyId: string): Promise<ProjectContext> {
    // Review writes need a fresh read even after external edits that leave the view marker unchanged.
    return (await this.getProjectRevision(workingCopyId, false)).project;
  }
  async getProjectRevision(workingCopyId: string, shareLiveRead = true, signal?: AbortSignal, topologyRead = false): Promise<ProjectRevisionContext> {
    signal?.throwIfAborted();
    const entry = this.ports.entry(workingCopyId);
    const known = topologyRead ? this.topologyInventory.members(entry) : undefined;
    return readSourceView(entry.rootPath,
      view => shareLiveRead && !signal && !known ? this.shareLiveProjectRevision(entry, view)
        : this.projectRevisionAt(entry, entry.rootPath, undefined, signal, known).catch(error => rethrowTopologyRead(error, known)),
      async revision => {
        protectSnapshotInScope(entry.rootPath, revision);
        const saved = await readSnapshotManifest(entry.rootPath, revision, undefined, this.ports.fileCache, signal);
        const root = await resolveProjectPath(entry.rootPath, historyPrefix(revision) + '/files', { internal: true });
        return this.projectRevisionAt(entry, root, saved, signal);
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
  private async verifyCachedLiveState(entry: RegistryEntry, cached: CachedLiveState | undefined, signal?: AbortSignal): Promise<CachedLiveState | undefined> {
    if (!cached?.verification || cached.manifest.projectId !== entry.projectId) return undefined;
    let designSystemRoot: string | undefined;
    try {
      designSystemRoot = await this.resolveDesignSystemRootForManifest(cached.manifest);
    } catch {
      return undefined;
    }
    if (designSystemRoot !== cached.designSystemRoot) return undefined;
    const [filesOk, gitInfo] = await Promise.all([
      verifyLiveSnapshot(entry.rootPath, cached.verification, designSystemRoot, signal),
      inspectGit(entry.rootPath),
    ]);
    if (!filesOk || gitInfo.gitCommit !== cached.revision.gitCommit) return undefined;
    return cached;
  }
  private async projectRevisionAt(entry: RegistryEntry, root: string, saved?: RevisionRecord, signal?: AbortSignal, known?: ReadonlySet<string>): Promise<ProjectRevisionContext> {
    const { workingCopyId } = entry;
    const startingCache = this.liveCache.get(workingCopyId);
    if (!saved && this.ports.watch() !== false && startingCache?.diagnostics && startingCache.verification) {
      const verified = await this.verifyCachedLiveState(entry, startingCache, signal);
      signal?.throwIfAborted();
      if (verified?.diagnostics && this.liveCache.get(workingCopyId) === startingCache) {
        this.topologyInventory.remember(entry, verified.revision);
        const project = {
          projectId: entry.projectId,
          workingCopyId,
          rootPath: entry.rootPath,
          manifest: verified.manifest,
          contentRevision: verified.revision.contentRevision,
          ...(verified.revision.gitCommit ? { gitCommit: verified.revision.gitCommit } : {}),
          diagnostics: verified.diagnostics,
        };
        return { project, revision: verified.revision };
      }
    }
    const scanTrace = !saved && this.ports.watch() !== false ? createLiveScanTrace() : undefined;
    let designSystemRoot: string | undefined;
    const loaded = await loadProject(root, undefined, saved ? undefined : async (manifest) => {
      designSystemRoot = await this.resolveDesignSystemRootForManifest(manifest);
      return designSystemRoot;
    }, this.ports.fileCache, scanTrace, signal, known);
    if (loaded.manifest.projectId !== entry.projectId) throw new DesignError('source_conflict', 'Manifest projectId differs from the registered working copy');
    const manifestBytes = await readProjectBytes(root, 'design.manifest.json', false, undefined, undefined, undefined, undefined, signal, known?.has('design.manifest.json'));
    const revision = saved ?? await scanRevision(root, loaded.manifest, (await inspectGit(root)).gitCommit, undefined, designSystemRoot, { loaded, cache: this.ports.fileCache, signal, knownLive: known, ...(scanTrace ? { trace: scanTrace } : {}) });
    signal?.throwIfAborted();
    const scannedManifest = revision.files.find((file) => file.path === 'design.manifest.json');
    if (!scannedManifest || scannedManifest.hash !== hashBytes(manifestBytes) || scannedManifest.size !== manifestBytes.length || !isDeepStrictEqual(loaded.manifest, parseDescriptor(JSON.parse(manifestBytes.toString('utf8')) as unknown, 'design.manifest.json', manifestSchema))) {
      throw new DesignError('source_conflict', 'Source changed while reading project context; retry the read.', { currentRevision: revision.contentRevision });
    }
    const project = { projectId: entry.projectId, workingCopyId, rootPath: entry.rootPath, manifest: loaded.manifest, contentRevision: revision.contentRevision, ...(revision.gitCommit ? { gitCommit: revision.gitCommit } : {}), diagnostics: loaded.diagnostics };
    if (!saved) await this.ports.sharedPackages().rememberRevision(workingCopyId, revision.contentRevision, loaded.manifest.componentDirs, loaded.manifest.designSystemRef?.systemId);
    if (!saved && this.liveCache.get(workingCopyId) === startingCache && (!scanTrace || !hasLiveTraceConflict(scanTrace))) {
      const verification = scanTrace
        ? await buildLiveVerificationFromTrace(root, scanTrace, revision.files, designSystemRoot, signal)
        : undefined;
      signal?.throwIfAborted();
      if (this.liveCache.get(workingCopyId) === startingCache) {
        this.liveCache.set(workingCopyId, {
          manifest: loaded.manifest,
          topology: loaded.topology,
          revision,
          diagnostics: loaded.diagnostics,
          ...(verification ? { verification } : {}),
          ...(designSystemRoot ? { designSystemRoot } : {}),
        });
      }
    }
    signal?.throwIfAborted();
    if (!saved) this.topologyInventory.remember(entry, revision);
    return { project, revision };
  }
  async revision(workingCopyId: string, budget?: ProjectReadBudget, signal?: AbortSignal, topologyRevision?: string): Promise<RevisionRecord> {
    signal?.throwIfAborted();
    const entry = this.ports.entry(workingCopyId);
    const { rootPath } = entry;
    const known = topologyRevision ? this.topologyInventory.members(entry, topologyRevision) : undefined;
    return readSourceView(rootPath, () => this.liveRevision(rootPath, budget, workingCopyId, signal, known)
      .then(record => { if (topologyRevision) this.topologyInventory.remember(entry, record); return record; })
      .catch(error => rethrowTopologyRead(error, known)), revision => {
      protectSnapshotInScope(rootPath, revision);
      return readSnapshotManifest(rootPath, revision, budget, this.ports.fileCache, signal);
    });
  }
  async liveRevision(rootPath: string, budget?: ProjectReadBudget, workingCopyId?: string, signal?: AbortSignal, known?: ReadonlySet<string>) {
    if (!budget && workingCopyId && this.ports.watch() !== false) {
      const entry = this.ports.findWorkingCopy(workingCopyId);
      const cached = this.liveCache.get(workingCopyId);
      if (entry && cached?.verification) {
        const verified = await this.verifyCachedLiveState(entry, cached, signal);
        signal?.throwIfAborted();
        if (verified && this.liveCache.get(workingCopyId) === cached) return verified.revision;
      }
    }
    const manifest = await parseFile(rootPath, 'design.manifest.json', manifestSchema, budget, undefined, undefined, undefined, new DescriptorReadBudget(), signal, known);
    const designSystemRoot = await this.resolveDesignSystemRootForManifest(manifest);
    const revision = await scanRevision(rootPath, manifest, (await inspectGit(rootPath, budget)).gitCommit, budget, designSystemRoot, { cache: this.ports.fileCache, signal, knownLive: known });
    signal?.throwIfAborted();
    if (workingCopyId) await this.ports.sharedPackages().rememberRevision(workingCopyId, revision.contentRevision, manifest.componentDirs, manifest.designSystemRef?.systemId);
    return revision;
  }
  /** Reads durable evidence only; absent history is never recreated from current source. */
  async getSnapshot(workingCopyId: string, revision: string): Promise<SnapshotRecord> {
    const { rootPath } = this.ports.entry(workingCopyId);
    return withSnapshotReadScope(async () => {
      protectSnapshotInScope(rootPath, revision);
      if (!this.ports.sourceReadOnly()) await leaseCheckpoints(rootPath, [revision]);
      return readSnapshot(rootPath, revision, undefined, this.ports.fileCache);
    });
  }

  leaseSnapshots(workingCopyId: string, revisions: readonly string[], deadline: number, signal?: AbortSignal): Promise<boolean> {
    if (this.ports.sourceReadOnly()) return Promise.resolve(true);
    return leaseCheckpoints(this.ports.entry(workingCopyId).rootPath, revisions, true, deadline, signal);
  }

  scheduleCheckpointMaintenance(workingCopyId: string, revision: string, admission = false): void {
    if (this.ports.sourceReadOnly()) return;
    const entry = this.ports.findWorkingCopy(workingCopyId);
    const identity = this.ports.checkpointIdentity(workingCopyId);
    if (!entry || !identity) return;
    this.checkpointMaintenance.schedule(entry.rootPath, admission ? revision : undefined, async incoming => {
      const currentIdentity = this.ports.checkpointIdentity(workingCopyId);
      if (identity.dev !== currentIdentity?.dev || identity.ino !== currentIdentity.ino) return 'abandoned';
      const current = await this.ports.revision(workingCopyId);
      const needSnapshot = incoming === current.contentRevision &&
        !await entryStat(await resolveProjectPath(entry.rootPath, `${historyPrefix(current.contentRevision)}/manifest.json`, { internal: true }));
      await this.maintain(entry, current, needSnapshot, action => this.withCheckpointSource(entry.rootPath, action));
      if (!needSnapshot) return !incoming || incoming === current.contentRevision ? 'present' : 'abandoned';
      return this.withCheckpointSource(entry.rootPath, async () => {
        const actual = await registeredDirectoryIdentity(entry.rootPath);
        if (identity.dev !== actual.dev || identity.ino !== actual.ino ||
            (await this.ports.revision(workingCopyId)).contentRevision !== current.contentRevision) return 'abandoned';
        await this.saveSnapshot(entry, current, { automatic: true });
        return 'saved';
      });
    });
  }

  private withCheckpointSource<T>(root: string, run: () => Promise<T>): Promise<T> {
    return serializeSourceWrite(root, async () => {
      const release = await acquireSourceLock(root);
      try { await recoverTransactions(root); return await run(); }
      finally { await release(); }
    });
  }

  private async maintain(entry: RegistryEntry, current: RevisionRecord, admission: boolean,
    lockSourceForBatch = <T>(action: () => Promise<T>) => this.withCheckpointSource(entry.rootPath, action)): Promise<void> {
    const identity = this.ports.checkpointIdentity(entry.workingCopyId);
    if (!identity) throw new AutomaticSnapshotCapacityError('Checkpoint root is not registered for rotation');
    const workflow = this.ports.checkpointWorkflow();
    await maintainCheckpointHistory({ root: entry.rootPath, identity, currentRevision: current.contentRevision,
      incoming: admission ? current : undefined,
      external: workflow && (() => workflow.checkpointRevisions(entry.workingCopyId)), lockSourceForBatch,
      verifyCurrent: async signal => {
        if ((await this.ports.revision(entry.workingCopyId, undefined, signal)).contentRevision !== current.contentRevision) {
          throw new DesignError('writer_busy', 'The current revision changed while planning checkpoint rotation');
        }
      } });
  }
  ensureSnapshot(workingCopyId: string, revision: string, options: SnapshotCheckpointOptions = {}): Promise<SnapshotRecord> {
    const key = JSON.stringify([workingCopyId, revision, Boolean(options.automatic), Boolean(options.transient),
      Boolean(options.deferRotation), Boolean(options.boundedAdmission)]);
    const pending = this.pendingSnapshots.get(key);
    if (pending) return pending;
    const snapshot = this.loadOrSaveSnapshot(workingCopyId, revision, options)
      .finally(() => this.pendingSnapshots.delete(key));
    this.pendingSnapshots.set(key, snapshot);
    return snapshot;
  }
  private async loadOrSaveSnapshot(workingCopyId: string, revision: string, options: SnapshotCheckpointOptions): Promise<SnapshotRecord> {
    const entry = this.ports.entry(workingCopyId);
    const { automatic, ioConcurrency } = options;
    const retain = !this.ports.sourceReadOnly();
    if (automatic && options.deferRotation) {
      this.scheduleCheckpointMaintenance(workingCopyId, revision, true);
      throw new CheckpointRotationDeferred('Project checkpoint maintenance was scheduled');
    }
    if (retain) {
      protectSnapshotInScope(entry.rootPath, revision);
      await leaseCheckpoints(entry.rootPath, [revision], false);
    }
    try {
      const snapshot = await readSnapshot(entry.rootPath, revision, undefined, this.ports.fileCache, ioConcurrency);
      if (retain && !automatic && !options.transient) await retainCheckpoint(entry.rootPath, revision);
      if (automatic) this.scheduleCheckpointMaintenance(workingCopyId, revision);
      return snapshot;
    } catch (error) { if (!(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error; }
    const current = await this.ports.revision(workingCopyId);
    if (current.contentRevision !== revision) throw new DesignError('snapshot_unavailable', 'This historical source revision was not saved; a hash alone is not a snapshot');
    if (automatic && !options.boundedAdmission) await this.maintain(entry, current, true);
    const save = async () => {
      if (automatic && (await this.ports.revision(workingCopyId)).contentRevision !== revision) {
        throw new DesignError('source_conflict', 'Source changed before saving its automatic checkpoint');
      }
      if (automatic && options.boundedAdmission) await admitReadCheckpoint(entry.rootPath, current);
      const snapshot = await this.saveSnapshot(entry, current, options);
      if (retain && options.transient) await leaseCheckpoints(entry.rootPath, [revision]);
      return snapshot;
    };
    try { return await (automatic ? this.withCheckpointSource(entry.rootPath, save) : save()); }
    catch (error) {
      if (automatic && options.boundedAdmission) this.scheduleCheckpointMaintenance(workingCopyId, revision, true);
      throw error;
    }
  }

  private async saveSnapshot(entry: RegistryEntry, current: RevisionRecord, { ioConcurrency, automatic, transient }: SnapshotCheckpointOptions): Promise<SnapshotRecord> {
    const cached = this.liveCache.get(entry.workingCopyId);
    const designSystemRoot = cached?.revision.contentRevision === current.contentRevision
      ? cached.designSystemRoot : await this.resolveLiveDesignSystemRoot(entry.rootPath);
    return ensureRevisionSnapshot(entry.rootPath, current, {
      provenance: automatic ? 'automatic' : transient || this.ports.sourceReadOnly() ? 'transient' : 'rollback',
      designSystemRoot, ioConcurrency,
    });
  }
  /** Selected operations verify the manifest and only the members they consume. */
  async openSnapshot(workingCopyId: string, revision: string | undefined, options: SnapshotReadOptions = {}): Promise<SnapshotReader> {
    const reader = await this.openCanonicalSnapshot(workingCopyId, revision, options);
    return this.ports.workflowView()?.snapshot(workingCopyId, reader, options.sourceChunk) ?? reader;
  }

  async openCanonicalSnapshot(workingCopyId: string, revision: string | undefined, options: SnapshotReadOptions = {}): Promise<SnapshotReader> {
    const entry = this.ports.entry(workingCopyId);
    const root = entry.rootPath;
    const { budget, signal } = options;
    signal?.throwIfAborted();
    let current: RevisionRecord | undefined;
    if (revision === undefined) {
      current = await this.ports.revision(workingCopyId, budget, signal);
      revision = current.contentRevision;
      signal?.throwIfAborted();
    }
    let snapshot: SnapshotRecord;
    protectSnapshotInScope(root, revision);
    if (!this.ports.sourceReadOnly()) await leaseCheckpoints(root, [revision], false, undefined, signal);
    try { snapshot = await readSnapshotManifest(root, revision, budget, this.ports.fileCache, signal); }
    catch (error) {
      if (!(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error;
      if (options.requireSaved) throw error;
      const prefix = historyPrefix(revision);
      // A live read is allowed only when this revision has no
      // history directory. A damaged saved manifest must still fail closed.
      const existing = await resolveProjectPath(root, prefix, { internal: true, budget });
      try { await lstat(existing); }
      catch (missing) {
        if (!isMissing(missing)) throw missing;
        signal?.throwIfAborted();
        const boundedCheckpoint = !budget && options.allowLiveOnCheckpointLimit;
        if (!budget && !options.readOnly) {
          const saved = boundedCheckpoint
            ? await tryAutomaticSnapshot(this.ports, workingCopyId, revision, options.snapshotIoConcurrency, true)
            : await this.ports.ensureSnapshot(workingCopyId, revision, { ioConcurrency: options.snapshotIoConcurrency, transient: true });
          signal?.throwIfAborted();
          if (saved) return createSnapshotReader(root, saved, undefined, undefined, this.ports.fileCache, { signal });
        }
        const known = options.liveConflicts ? this.topologyInventory.members(entry, revision) : undefined;
        const designSystemRoot = await this.resolveLiveDesignSystemRoot(root, budget, signal, known);
        signal?.throwIfAborted();
        if (options.readOnly || boundedCheckpoint) {
          if (!current) {
            const cached = this.liveCache.get(workingCopyId);
            if (cached && cached.revision.contentRevision === revision) {
              current = cached.revision;
            } else {
              const live = await this.ports.revision(workingCopyId, budget, signal, options.liveConflicts ? revision : undefined);
              if (live.contentRevision === revision) current = live;
              else if (options.liveConflicts) throw new DesignError('source_conflict', 'Project source changed while opening topology', { retryable: true, currentRevision: live.contentRevision });
              else throw error;
            }
          }
          return createSnapshotReader(root, { ...current, available: false }, budget, designSystemRoot, this.ports.fileCache, { signal, liveConflicts: options.liveConflicts });
        }
        const record = current ?? await this.ports.revision(workingCopyId, budget, signal);
        if (record.contentRevision !== revision) throw new DesignError('snapshot_unavailable', 'This historical source revision was not saved; a hash alone is not a snapshot');
        snapshot = await ensureRevisionSnapshot(root, record, { provenance: 'transient', budget, designSystemRoot });
        return createSnapshotReader(root, snapshot, budget, undefined, this.ports.fileCache, { signal });
      }
      throw error;
    }
    if (options.allowLiveOnCheckpointLimit) this.scheduleCheckpointMaintenance(workingCopyId, revision);
    return createSnapshotReader(root, snapshot, budget, undefined, this.ports.fileCache, { signal });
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
    const entry = this.ports.entry(workingCopyId);
    if (revision && isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'Private files are not snapshot source inputs');
    if (revision || this.ports.workflowView()) return (await this.openSnapshot(workingCopyId, revision, { readOnly: !revision })).readBytes(relative);
    const designSystemRoot = await this.resolveDesignSystemRoot(workingCopyId);
    await resolveProjectPath(entry.rootPath, relative, { designSystemRoot });
    return readSourceView<Uint8Array>(entry.rootPath, async () => {
      const record = await this.liveRevision(entry.rootPath);
      if (!record.files.some((file) => file.path === relative)) throw new DesignError('forbidden_path', 'File is outside declared project source inputs', { path: relative });
      return readProjectBytes(entry.rootPath, relative, false, undefined, undefined, designSystemRoot);
    }, async pin => (await this.openSnapshot(workingCopyId, pin, { requireSaved: true })).readBytes(relative));
  }
  async readLiveApprovalTopology(workingCopyId: string): Promise<{ manifest: Manifest; topology: ProjectTopology; contentRevision: string } | undefined> {
    this.ports.entry(workingCopyId);
    if (this.ports.workflowView()) return;
    const cached = this.ports.watch() === false ? undefined : this.liveCache.get(workingCopyId);
    return cached && { manifest: cached.manifest, topology: cached.topology, contentRevision: cached.revision.contentRevision };
  }
  liveStatePort(entry: RegistryEntry) {
    const refreshLiveState = async (): Promise<LiveTopologyState> => {
      let designSystemRoot: string | undefined;
      const loaded = await loadProject(entry.rootPath, undefined, async (manifest) => (designSystemRoot = await this.resolveDesignSystemRootForManifest(manifest)), this.ports.fileCache);
      if (loaded.manifest.projectId !== entry.projectId) throw new DesignError('source_conflict', 'Manifest projectId differs from the registered working copy');
      const revision = await scanRevision(entry.rootPath, loaded.manifest, (await inspectGit(entry.rootPath)).gitCommit, undefined, designSystemRoot, { loaded, cache: this.ports.fileCache });
      const next: CachedLiveState = { manifest: loaded.manifest, topology: loaded.topology, revision, ...(designSystemRoot ? { designSystemRoot } : {}) };
      this.liveCache.set(entry.workingCopyId, next);
      return { ...next, fromCache: false };
    };
    const getLiveState = async (): Promise<LiveTopologyState> => {
      const cached = this.ports.watch() === false ? undefined : this.liveCache.get(entry.workingCopyId);
      return cached ? { ...cached, fromCache: true } : refreshLiveState();
    };
    const invalidateLiveState = (): void => {
      this.liveCache.delete(entry.workingCopyId);
    };
    return { root: entry.rootPath, workingCopyId: entry.workingCopyId, fileCache: this.ports.fileCache, getLiveState, refreshLiveState, invalidateLiveState };
  }
}
