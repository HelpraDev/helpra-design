import { designSystemTreeMembers } from '../../../publication/digests.js';
import { readDesignSystem } from '../../../project/design-system-transaction.js';
import { requiresSameRepoUi } from '../../../contracts/system-ui-library.js';
import { systemSchema } from '../../../contracts/system.js';
import { type PreparedLibrary, type SystemUiLibraries, type PrepareUiSeed, systemSourceFiles } from '../git/ui-library.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DesignError, relativePathSchema } from '../../../contracts/common.js';
import { designLockSchema, manifestSchema } from '../../../contracts/project.js';
import { projectNameKey } from '../../../contracts/managed-project.js';
import { absentGitBranch, gitImportSystemRequired, type GitImport, type GitSeedResolution, type GitProfile, type GitSource } from '../../../contracts/external-integrations.js';
import { validateDesignSystemRoot } from '../../../project/design-systems.js';
import { createSkeleton } from '../../../project/demo.js';
import { newDesignSystemId, writeDesignSystemSeed } from '../../../project/design-system-seed.js';
import { loadProject, parseFile } from '../../../project/format.js';
import { missingCanvasSteps, withoutInitialCanvas } from '../../../project/initial-canvas.js';
import { portableProject } from '../../../project/managed-projects.js';
import { atomicProjectWrite, entryStat, hashBytes, isDesignSystemPath, jsonText, readProjectBytes, validateCanonicalDirectory } from '../../../project/paths.js';
import { serializeSourceWrite } from '../../../project/transactions.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { validateBrowserConfiguration } from '../../../system/browser-config.js';
import { displayManifest } from '../result-dto.js';
import type { ExternalStore } from '../store.js';
import { unavailableTarget } from '../policy.js';
import { scopedGitTree } from '../git/commit-object.js';
import { importBaselineEntry, initialTopologyOperation, normalizeImportedProjectTree, projectManifestFile, type ImportBaseline } from '../git/import-baseline.js';
import { materializeGitSource } from '../git/incoming.js';
import { ownedGitRevisionDigest } from '../git/source-manifest.js';
import { assertGitDirectoryPath, assertVacantGitFiles } from '../git/initial-tree.js';
import { GitRemote, gitSourceUrl, remoteConflict, type GitTreeEntry, type RemoteRef } from '../git/remote-ref.js';
import { isAbandonedSeed, saveSeedObjects } from '../git/seed-publication.js';
import { seedProfileSchema } from '../git/seed-reservation-schema.js';
import type { SourceIntents } from '../git/source-intents.js';
import { syncDirectory } from '../private-storage.js';
import type { GitRequestAccess } from './profiles-http.js';
import { GitIntegrations } from './git-service.js';
import type { IntegrationNetwork } from './network.js';
import { integrationConflict, publicationPending } from './protocol.js';
import { beginImport, recoverImportStages, serializeGitImport, type GitImportStage, type ImportActor, type ImportJournal } from './import-journal.js';
import { holdSystemReservation, releaseSystemReservation, reservedSystem, withSystemReservation } from '../../../project/design-system-reservations.js';
import { validateStagedSystem } from '../../../project/design-system-validation.js';
import { checkImportReservedRoot, markImportPublicationStarted, pinImportPublication, verifyImportPublication } from './import-publication.js';
import { importReceipt } from './import-receipts.js';
import { abandonImport, completedAbandon, listPendingImports, resolveImportSeed } from './import-resolution.js';

type ResolvedSource = { binding: GitSource; oid: string; profileVersion: number };
type RegisteredSource = ResolvedSource & { seeded: boolean; receipt: ReturnType<typeof importReceipt> };
type SystemReceipt = Extract<ImportJournal, { kind: 'system' }>;

const requiredSystem = () => new DesignError(gitImportSystemRequired.code, gitImportSystemRequired.message);

function missingSystemFile(error: unknown): boolean {
  if (!(error instanceof DesignError) || error.code !== 'missing_reference') return false;
  const details = error.details;
  if (!details || typeof details !== 'object') return false;
  const file = 'dependency' in details ? details.dependency : 'path' in details ? details.path : undefined;
  return typeof file === 'string' && isDesignSystemPath(file);
}

export class GitSourceImport {
  private readonly git: GitIntegrations;
  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace,
    private readonly network: IntegrationNetwork, private readonly sources?: SourceIntents,
    private readonly ui?: () => Promise<SystemUiLibraries>) {
    this.git = new GitIntegrations(store, network);
  }

  async run(input: GitImport, access: GitRequestAccess, defaultUi = false) {
    const root = this.workspace.workspaceRoot;
    return serializeGitImport(root, async () => {
      await recoverImportStages(root, (stage, record) => this.recoverStage(stage, record));
      await access.requireCurrent();
      const libraries = input.kind === 'system' ? await this.ui?.() : undefined;
      if (input.kind === 'system') libraries?.assertMode(input.uiLibrary);
      const receipt = importReceipt(input, access.actor);
      if (receipt) {
        const saved = await this.store.integration({ action: 'readGitImportReceipt', actor: receipt.actor, requestId: receipt.requestId });
        if (saved) {
          if (saved.fingerprint !== receipt.fingerprint) throw new DesignError('operation_conflict', 'This Git import ID is already in use.');
          if (saved.kind === 'system') await libraries?.ensureActive(saved.targetId);
          return this.replay(saved.kind, saved.targetId, access.actor);
        }
      }
      const stage = await beginImport(root, input.kind, randomUUID());
      let prepared: PreparedLibrary | undefined;
      try {
        const profile = await this.git.profile(input.source.profileId);
        const signal = AbortSignal.timeout(60_000);
        const resolved = await this.git.resolveImport(profile, input.source, Boolean(access.actor && input.kind === 'project'), signal);
        const source = { ...resolved, profileVersion: profile.version };
        const materialized = input.kind === 'system' ? async (ref: RemoteRef, tree: ReadonlyMap<string, GitTreeEntry>, seeded: boolean) => {
          const descriptor = await parseFile(stage.candidate, 'system.json', systemSchema);
          await this.reserveSystemId(stage, descriptor.id, access);
          if (!libraries) return;
          const reserve: PrepareUiSeed = async (seed, library, remote) => {
            const reference = library.reference;
            if (!reference || !library.oid) throw integrationConflict();
            const registered = reference.kind === 'in_same_repo'
              ? { ...source, oid: seed.oid, seeded: false, receipt } : { ...source, seeded, receipt };
            await access.write(async () => {
              await this.assertSystemVacant(stage, descriptor.id);
              await validateStagedSystem(stage.candidate, Boolean(access.actor), reference);
              await saveSeedObjects(path.join(stage.directory, 'seed.pack'), remote, seed.oid, seed.expectedOid);
              const record = { kind: 'system', systemId: descriptor.id, publication: {
                name: input.name, actor: access.actor, system: registered, library: reference,
                uiBinding: library.binding, uiProfileVersion: library.profileVersion, uiOid: seed.oid,
                destination: seed.source, expectedOid: seed.expectedOid, phase: 'prepared',
                originProfile: seedProfileSchema.parse(profile), destinationProfile: seed.profile,
                rootIdentity: await stage.identity(stage.candidate),
              } } as const;
              await stage.prepare(record);
              try { await pinImportPublication(this.store, stage, record.publication); }
              catch (error) { await stage.prepare({ kind: 'system', systemId: descriptor.id }); throw error; }
            });
            return { started: () => access.write(() => markImportPublicationStarted(stage)), rejected: () => access.write(() => abandonImport(stage, () => this.clearStage(stage))) };
          };
          const result = await this.systemLibrary(libraries, stage, profile, source, input, seeded, ref, tree,
            reserve, access.actor?.name, defaultUi);
          prepared = result.prepared;
          if (result.systemOid) source.oid = result.systemOid;
        } : undefined;
        const fetch = () => this.fetch(profile, source, signal, stage, input, materialized);
        const originallySeeded = libraries && input.kind === 'system' && input.uiLibrary?.mode !== 'git_ui_package'
          ? await libraries.withRepository(source.binding, fetch) : await fetch();
        const seeded = originallySeeded && (prepared?.reference?.kind !== 'in_same_repo' || !prepared.initialCommitOid);
        if (seeded && source.oid !== absentGitBranch && (!access.actor || input.kind === 'system')) {
          const writable = await this.git.resolveBinding(profile, input.source, signal);
          if (writable.oid !== source.oid) throw integrationConflict();
        }
        const output = await access.write(() => serializeSourceWrite(stage.group, async () => input.kind === 'project'
          ? this.project(input, stage, { ...source, seeded, receipt }, access.actor)
          : this.system(input, stage, { ...source, seeded, receipt }, profile, access.actor?.userId, libraries, prepared)));
        await this.clearStage(stage);
        return output;
      } catch (error) {
        const pending = await stage.record();
        if (!pending || pending.kind !== 'system' || !pending.publication) await this.recoverStage(stage, pending);
        if (input.kind === 'project' && input.designSystemId === null && missingSystemFile(error)) throw requiredSystem();
        throw error;
      } finally { await prepared?.releaseSnapshot?.(); }
    });
  }

  private async replay(kind: GitImport['kind'], targetId: string, actor?: ImportActor) {
    if (kind === 'project') {
      if (actor) {
        const target = await this.store.access({ action: 'readTarget', userId: actor.userId, target: { workingCopyId: targetId } });
        if (target?.lifecycle !== 'active') throw unavailableTarget();
      }
      const project = portableProject(await this.workspace.getProject(targetId));
      return actor ? { ...project, manifest: displayManifest(project.manifest, false), designSystemRef: undefined } : project;
    }
    if (actor) {
      const system = await this.store.access({ action: 'readSystem', systemId: targetId });
      if (!system || system.archiveId) throw unavailableTarget();
    }
    const entry = (await this.workspace.listDesignSystems()).find(system => system.systemId === targetId);
    if (!entry) throw unavailableTarget();
    return this.systemResult(entry);
  }

  recover(): Promise<void> {
    const root = this.workspace.workspaceRoot;
    return serializeGitImport(root, () => recoverImportStages(root, (stage, record) => this.recoverStage(stage, record)));
  }

  private async recoverStage(stage: GitImportStage, record?: ImportJournal) {
    if (record?.kind === 'system' && record.publication) {
      if (record.publication.phase === 'abandoning') return this.clearStage(stage);
      if (!await this.store.integration({ action: 'hasImportSystem', importId: stage.id, systemId: record.systemId })) {
        const recovered = await this.recoverPublication(stage, record).catch(async error => {
          if (isAbandonedSeed(error)) { await abandonImport(stage); return true; }
          console.warn('Pending Git import publication:', error instanceof DesignError ? error.code : 'git_source_reconciliation');
          return false;
        });
        if (!recovered) return;
      }
      await this.clearStage(stage);
      return;
    }
    if (record && !await entryStat(stage.candidate)) {
      if (record.kind === 'project') {
        const committed = await this.store.integration({ action: 'readImportProject', importId: stage.id });
        if (committed) {
          await this.initializeTopology(stage.id, committed.workingCopyId, record.topology);
        } else {
          const target = await stage.target(record);
          const copy = (await this.workspace.listWorkingCopies()).find(entry => entry.rootPath === target);
          if (copy) await this.workspace.removeProject(copy.workingCopyId);
          await this.discardPublishedSource(stage, target);
        }
      } else if (!await this.store.integration({ action: 'hasImportSystem', importId: stage.id, systemId: record.systemId })) {
        const target = await stage.target(record);
        if ((await this.workspace.listDesignSystems()).some(entry => entry.systemId === record.systemId && entry.rootPath === target)) {
          await this.workspace.removeDesignSystem(record.systemId);
        }
        await this.discardPublishedSource(stage, target);
      }
    }
    await this.clearStage(stage);
  }

  pendingPublications() { return listPendingImports(this.workspace.workspaceRoot); }

  async resolvePublication(decision: GitSeedResolution, access: GitRequestAccess): Promise<void> {
    const root = this.workspace.workspaceRoot;
    const libraries = await this.ui?.();
    return serializeGitImport(root, () => resolveImportSeed({ workspace: this.workspace, store: this.store, libraries, access,
      recover: (stage, record) => this.recoverPublication(stage, record, decision, access),
      clear: stage => this.clearStage(stage) }, decision));
  }

  private async recoverPublication(stage: GitImportStage, record: SystemReceipt, decision?: GitSeedResolution, access?: GitRequestAccess): Promise<boolean> {
    const publication = record.publication;
    if (!publication) throw publicationPending();
    const { actor, system, uiOid, library } = publication;
    const authorize = async () => {
      if (access) return access.requireCurrent();
      if (actor && (await this.store.access({ action: 'readUser', userId: actor.userId }))?.user.globalRole !== 'Admin') {
        throw new DesignError('forbidden', 'Git profile access is required.');
      }
    };
    const { origin, profile, outcome } = await verifyImportPublication({ store: this.store, git: this.git,
      remote: new GitRemote(this.store, this.network, stage.directory), root: this.workspace.workspaceRoot, authorize }, stage, record, decision);
    if (outcome === 'abandoned') return true;
    if (!origin) throw publicationPending();
    const prepared: PreparedLibrary = { reference: library, binding: publication.uiBinding, profileVersion: publication.uiBinding ? profile.version : undefined,
      initialized: true, initialCommitOid: uiOid, oid: uiOid };
    const complete = () => serializeSourceWrite(stage.group, () => this.system({ name: publication.name }, stage,
      { ...system, profileVersion: origin.version, receipt: system.receipt }, origin, actor?.userId, undefined, prepared));
    if (access) await access.write(complete);
    else await complete();
    return true;
  }

  private async discardPublishedSource(stage: GitImportStage, target: string) {
    if (!await entryStat(target)) return;
    await rm(await validateCanonicalDirectory(target, { requireCanonical: true }), { recursive: true });
    await syncDirectory(stage.group);
  }

  private async initializeTopology(projectKey: string, workingCopyId: string, topology: Extract<ImportJournal, { kind: 'project' }>['topology']) {
    if (!topology) return;
    if (!this.sources) throw integrationConflict();
    const { actor, revision } = topology;
    await this.sources.apply({ projectKey, workingCopyId, actorId: actor.userId, actorName: actor.name,
      actorKind: 'human', channel: 'http', action: 'design_ensure_project_canvas', input: { workingCopyId },
      operationId: initialTopologyOperation(projectKey), expectedRevision: revision },
    () => this.workspace.ensureEditableTopology(workingCopyId),
    async () => ({ initialized: true }));
    if (!await this.store.integration({ action: 'finishImportProject', importId: projectKey })) throw integrationConflict();
  }

  private async fetch(profile: GitProfile, source: ResolvedSource, signal: AbortSignal, stage: GitImportStage, input: GitImport,
    materialized?: (ref: RemoteRef, tree: ReadonlyMap<string, GitTreeEntry>, seeded: boolean) => Promise<void>) {
    const remote = new GitRemote(this.store, this.network, stage.directory);
    if (source.oid === absentGitBranch) {
      return remote.useSource(profile, source.binding, source.oid, signal, async ref => {
        if (!await ref.isEmptyRepository()) throw remoteConflict();
        await this.seed(stage.candidate, input);
        await materialized?.(ref, new Map(), true);
        return true;
      });
    }
    return remote.useSnapshot(profile, source.binding, source.oid, signal, async ref => {
      const tree = await ref.tree(source.oid);
      const { subdir } = source.binding;
      const entries = scopedGitTree(tree, subdir);
      const portable = input.kind === 'project' ? normalizeImportedProjectTree(entries) : entries;
      if (input.kind === 'system' && !subdir && this.ui) {
        const descriptor = entries.get('system.json');
        if (descriptor && descriptor.size <= 256 * 1024) {
          const parsed = systemSchema.safeParse(JSON.parse((await ref.blob(descriptor)).toString('utf8')));
          const library = parsed.data?.uiLibrary;
          const prior = parsed.success ? await this.store.integration({ action: 'listUiExclusions', systemId: parsed.data.id }) : [];
          const roots = [...prior, library?.kind === 'in_same_repo' ? library.subdir : 'ui',
            input.uiLibrary?.mode === 'in_same_repo' ? input.uiLibrary.subdir || 'ui' : undefined];
          for (const file of portable.keys()) if (roots.some(root => root && file.startsWith(root + '/'))) portable.delete(file);
        }
      }
      const manifest = input.kind === 'project' ? projectManifestFile : 'system.json';
      assertGitDirectoryPath(tree, subdir);
      if (portable.has(manifest)) {
        await materializeGitSource(ref, portable, stage.candidate);
        await materialized?.(ref, tree, false);
        return false;
      }
      await this.seed(stage.candidate, input);
      if (portable.size) {
        // Keep the repository's README in place of the starter documentation.
        if (portable.has('README.md')) await rm(path.join(stage.candidate, 'README.md'), { force: true });
        const files = await readdir(stage.candidate, { recursive: true, withFileTypes: true });
        assertVacantGitFiles(portable, files.filter(file => file.isFile()).map(file =>
          path.relative(stage.candidate, path.join(file.parentPath, file.name)).split(path.sep).join('/')));
        await materializeGitSource(ref, portable, stage.candidate, { intoSeed: true });
      }
      await materialized?.(ref, tree, true);
      return true;
    });
  }

  private async systemLibrary(libraries: SystemUiLibraries, stage: GitImportStage, profile: GitProfile,
    source: ResolvedSource, input: Extract<GitImport, { kind: 'system' }>, seeded: boolean, ref: RemoteRef,
    tree: ReadonlyMap<string, GitTreeEntry>, reserve: PrepareUiSeed, author = 'Helpra Design', defaultUi = false) {
    const system = await parseFile(stage.candidate, 'system.json', systemSchema);
    if (!input.uiLibrary && !system.uiLibrary && !defaultUi) return { prepared: undefined, systemOid: undefined };
    const previous = await this.store.integration({ action: 'readUiVersion', systemId: system.id });
    const previousUnlink = previous.explicitNone || previous.version > 0 && !system.uiLibrary;
    const suggested = previousUnlink ? { mode: 'none' as const }
      : defaultUi && !system.uiLibrary ? { mode: 'in_same_repo' as const, subdir: undefined } : undefined;
    const selection = input.uiLibrary ?? suggested;
    if (seeded && (defaultUi || input.uiLibrary)) {
      await atomicProjectWrite(stage.candidate, 'design.lock.json', jsonText({
        schemaVersion: 1, renderer: { name: 'helpra-web', version: '1' }, tokenProfile: 'dtcg-2025.10-core-v1', dependencies: {},
      }));
      await atomicProjectWrite(stage.candidate, 'tokens.json', await readProjectBytes(stage.candidate, 'tokens/foundation.tokens.json'));
    }
    const oid = source.oid === absentGitBranch ? null : source.oid;
    const prepare = async () => {
      const sameRepo = selection?.mode === 'in_same_repo' || !selection && system.uiLibrary?.kind === 'in_same_repo';
      const files = new Map<string, Buffer>();
      if (seeded && sameRepo) {
        const sameRepoSelection = selection?.mode === 'in_same_repo' ? selection : undefined;
        const ui = { kind: 'in_same_repo', sourceId: system.uiLibrary?.sourceId ?? 'helpra-ui',
          packageName: system.uiLibrary?.packageName ?? '@helpra/ui', subdir: sameRepoSelection?.subdir || 'ui',
          required: system.uiLibrary?.required } as const;
        await atomicProjectWrite(stage.candidate, 'system.json', jsonText({ ...system, uiLibrary: ui }));
        for (const member of await designSystemTreeMembers(stage.candidate)) {
          files.set(member.path, await readProjectBytes(stage.candidate, member.path, false, member.size));
        }
      }
      const prepared = await libraries.prepare(system.id, system.uiLibrary, selection, author, true,
        { source: source.binding, profile, remote: ref, oid, tree, seed: seeded && sameRepo ? systemSourceFiles(source.binding.subdir, files) : undefined }, true, reserve);
      try {
        if (prepared.reference) await atomicProjectWrite(stage.candidate, 'system.json', jsonText({ ...system, uiLibrary: prepared.reference }));
        return { prepared, systemOid: sameRepo ? prepared.initialCommitOid : undefined };
      } catch (error) { await prepared.releaseSnapshot?.(); throw error; }
    };
    if (selection && selection.mode !== 'in_same_repo') return { prepared: await libraries.prepare(system.id, system.uiLibrary,
      selection, author, true, undefined, true, reserve), systemOid: undefined };
    return prepare();
  }

  private async assertSystemVacant(stage: GitImportStage, systemId: string) {
    const target = await stage.target({ kind: 'system', systemId });
    if (await entryStat(target) || await this.store.access({ action: 'readSystem', systemId }) ||
      await this.store.integration({ action: 'readSystemGitBinding', systemId }) ||
      (await this.workspace.listDesignSystems()).some(system => system.systemId === systemId)) {
      throw new DesignError('source_conflict', 'The design system ID is already registered.');
    }
  }

  private async clearStage(stage: GitImportStage) {
    const record = await stage.record();
    if (record?.kind === 'system') {
      if (record.publication?.phase === 'abandoning') await completedAbandon(this.workspace, stage, record);
      await releaseSystemReservation(this.workspace.workspaceRoot, record.systemId, stage.id,
        () => this.store.integration({ action: 'releaseSystem', systemId: record.systemId, owner: stage.id }));
      await this.store.integration({ action: 'unpinSeed', key: stage.id });
    }
    await stage.clear();
  }

  private async reserveSystemId(stage: GitImportStage, systemId: string, access: GitRequestAccess): Promise<void> {
    const root = this.workspace.workspaceRoot;
    await access.write(() => withSystemReservation(root, systemId, async () => {
      await this.assertSystemVacant(stage, systemId);
      await stage.prepare({ kind: 'system', systemId });
      const destination = hashBytes(await stage.target({ kind: 'system', systemId }));
      if (!await this.store.integration({ action: 'reserveSystem', systemId, owner: stage.id, destination })) throw reservedSystem();
      await holdSystemReservation(root, systemId, stage.id);
    }));
  }

  private async seed(candidate: string, input: GitImport) {
    if (input.kind === 'project') {
      await createSkeleton(candidate, input.name, { ...await this.workspace.skeletonOptions(input.designSystemId ?? undefined), initialCanvas: true });
    } else {
      const options = { name: input.name, preset: input.uiLibrary ? 'minimal-dtcg' as const : 'helpra-calm' as const };
      await mkdir(candidate, { mode: 0o700 });
      await writeDesignSystemSeed(candidate, newDesignSystemId(options), options);
    }
  }

  private async project(input: Extract<GitImport, { kind: 'project' }>, stage: GitImportStage,
    source: RegisteredSource, actor?: ImportActor) {
    const { candidate, id } = stage;
    const manifest = await parseFile(candidate, projectManifestFile, manifestSchema);
    const importBaseline: ImportBaseline = [];
    const nameKey = projectNameKey(input.name);
    const matches = (await this.workspace.listWorkingCopies()).filter(copy => copy.name && projectNameKey(copy.name) === nameKey);
    if (matches.length) throw new DesignError('project_name_conflict', 'A project with this name already exists.');
    const changeSystem = input.designSystemId !== undefined;
    const rewriteManifest = manifest.name !== input.name || (changeSystem && Boolean(input.designSystemId || manifest.designSystemRef));
    const originalManifest = await readProjectBytes(candidate, projectManifestFile);
    let importedManifest: Uint8Array | string = originalManifest;
    if (changeSystem) {
      const options = await this.workspace.skeletonOptions(input.designSystemId ?? undefined);
      const lock = await parseFile(candidate, 'design.lock.json', designLockSchema);
      const { designSystem: _pin, ...portableLock } = lock;
      const pin = options?.designSystemPin;
      const originalLock = await readProjectBytes(candidate, 'design.lock.json');
      let importedLock: Uint8Array | string = originalLock;
      if (lock.designSystem || pin) {
        const nextLock = jsonText({ ...portableLock, ...(pin && { designSystem: pin }) });
        await atomicProjectWrite(candidate, 'design.lock.json', nextLock);
        importedLock = nextLock;
      }
      importBaseline.push(importBaselineEntry('design.lock.json', originalLock, importedLock, ['designSystem']));
      manifest.designSystemRef = options?.designSystemRef;
    }
    const systemId = manifest.designSystemRef?.systemId;
    if (actor && systemId) {
      const system = await this.store.access({ action: 'readSystem', systemId });
      if (!system || system.archiveId) {
        if (input.designSystemId === undefined) throw requiredSystem();
        throw new DesignError('missing_design_system', 'The selected design system is unavailable.');
      }
    }
    if (rewriteManifest) {
      manifest.name = input.name;
      importedManifest = jsonText(manifest);
      await atomicProjectWrite(candidate, projectManifestFile, importedManifest);
    }
    importBaseline.push(importBaselineEntry(projectManifestFile, originalManifest, importedManifest,
      changeSystem ? ['name', 'designSystemRef'] : ['name']));
    const systemRoot = systemId && this.workspace.designSystemRoot(systemId);
    const loaded = await loadProject(candidate, undefined, systemRoot);
    const initialize = actor && missingCanvasSteps(loaded.topology).length > 0 ? actor : undefined;
    const record = { kind: 'project' } as const;
    await stage.prepare(record);
    const rootPath = await stage.publish(record);
    const register = () => this.workspace.openProject({ rootPath });
    const registered = await (initialize ? withoutInitialCanvas(register) : register());
    const topology = initialize && { actor: initialize, revision: registered.contentRevision };
    if (topology) await stage.prepare({ ...record, topology });
    const revision = await this.workspace.revision(registered.workingCopyId);
    if (revision.contentRevision !== registered.contentRevision) throw integrationConflict();
    const ownedDigest = ownedGitRevisionDigest(revision.files, Boolean(registered.manifest.designSystemRef));
    const result = await this.store.integration({ action: 'registerGitProject', ...source, importId: id,
      workingCopyId: registered.workingCopyId, portableProjectId: registered.projectId, name: input.name,
      managedLocator: relativePathSchema.parse('projects/git-' + id), revision: registered.contentRevision,
      importBaseline, ownedDigest, initializeTopology: Boolean(topology) });
    if (result === 'overlap') throw new DesignError('git_binding_overlap_conflict', 'A project already uses this directory or an overlapping directory.');
    if (result !== 'saved') throw integrationConflict();
    await this.initializeTopology(id, registered.workingCopyId, topology);
    const project = portableProject(topology ? await this.workspace.getProject(registered.workingCopyId) : registered);
    return actor ? { ...project, manifest: displayManifest(project.manifest, false), designSystemRef: undefined } : project;
  }

  private async system(input: { name: string }, stage: GitImportStage,
    source: RegisteredSource, profile: GitProfile, userId?: string, libraries?: SystemUiLibraries, prepared?: PreparedLibrary) {
    const { id } = stage;
    const pending = await stage.record();
    const recovering = pending?.kind === 'system' && pending.publication;
    if (pending?.kind === 'system') await checkImportReservedRoot(this.store, this.workspace.workspaceRoot, stage, pending);
    const published = recovering && !await entryStat(stage.candidate);
    const candidate = published ? await stage.target(pending) : stage.candidate;
    if (prepared) {
      const document = await parseFile(candidate, 'system.json', systemSchema);
      if (JSON.stringify(document.uiLibrary) !== JSON.stringify(prepared.reference)) {
        await atomicProjectWrite(candidate, 'system.json', jsonText({ ...document, uiLibrary: prepared.reference }));
      }
    }
    const { system } = await validateDesignSystemRoot(candidate);
    await validateBrowserConfiguration(candidate, system, { mode: userId ? 'external' : 'local' });
    const record = { kind: 'system', systemId: system.id } as const;
    const target = await stage.target(record);
    if (!published && await entryStat(target)) throw new DesignError('source_conflict', 'Design system directory already exists.');
    if (!recovering) await stage.prepare(record);
    if (!published) await stage.publish(record);
    const remote = gitSourceUrl(profile.baseOrigin, source.binding.repositoryPath).href;
    const known = published ? (await this.workspace.listDesignSystems()).find(entry => entry.systemId === system.id && entry.rootPath === target) : undefined;
    const entry = known ?? await this.workspace.registerDesignSystem({ rootPath: target, name: input.name, remote, exclusive: true, reservationOwner: id });
    if (!entry.available) throw new DesignError('invalid_input', 'Design system sources are unavailable.');
    const result = await this.store.integration({ action: 'registerGitSystem', ...source, importId: id, systemId: system.id, userId, name: input.name,
      revision: (await readDesignSystem(this.workspace, system.id)).revision,
      uiBinding: prepared ? { binding: prepared.binding ?? null, localPath: prepared.localPath ?? null, explicitNone: !prepared.reference,
        profileVersion: prepared.profileVersion, sameRepo: prepared.reference?.kind === 'in_same_repo' } : undefined,
      uiCacheOid: prepared?.reference?.kind === 'in_same_repo' ? prepared.oid : undefined, uiRequiresGitRepo: requiresSameRepoUi(system.uiLibrary),
      uiDependencyRegistration: this.workspace.designSystemRegistration(system.id)?.identity });
    if (result === 'overlap') throw new DesignError('git_binding_overlap_conflict', 'A Git source already uses this directory or an overlapping directory.');
    if (result !== 'saved') throw integrationConflict();
    if (prepared?.reference?.kind === 'in_same_repo') await this.store.integration({
      action: 'trackUiExclusions', systemId: system.id, subdirs: [prepared.reference.subdir],
    });
    if (prepared && libraries) await libraries.activate(system.id, prepared);
    return this.systemResult(entry);
  }

  private systemResult(entry: Awaited<ReturnType<ProjectWorkspace['registerDesignSystem']>>) {
    return { systemId: entry.systemId, name: entry.name, available: entry.available, lastOpenedAt: entry.lastOpenedAt,
      connectedProjects: entry.connectedProjects };
  }
}
