import { UiCacheLeases } from './ui-cache-leases.js';
import { homedir } from 'node:os';
import path from 'node:path';
import { realpath, readdir } from 'node:fs/promises';
import { DesignError } from '../../../contracts/design-error.js';
import {
  absentGitBranch, gitSourceSchema, type GitProfile, type GitSource, type UiLibrarySelection,
} from '../../../contracts/external-integrations.js';
import {
  defaultUiLibraryId, defaultUiPackageName, defaultUiLibrarySubdir, uiLibraryErrors,
  type InspectSystemSourceResponse, type SystemUiLibraryRef, type UiLibraryInspection,
} from '../../../contracts/system-ui-library.js';
import { hashBytes, isMissing, resolveProjectPath } from '../../../project/paths.js';
import { readDesignSystem } from '../../../project/design-system-transaction.js';
import type { SharedPackageRegistration } from '../../../project/shared-packages.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { GitIntegrations } from '../integrations/git-service.js';
import type { IntegrationNetwork } from '../integrations/network.js';
import { integrationConflict } from '../integrations/protocol.js';
import type { ExternalStore } from '../store.js';
import type { GitAutoTarget, UiBinding, UiPreviewPin } from './auto-sync-protocol.js';
import type { GitRepositoryFlights } from './auto-sync.js';
import { type GitTreeEntry, type GitRemote, type RemoteRef, remotePath } from './remote-ref.js';
import { sameRepoSubdir, UiPackageCache, uiPackageTree, validateUiPackage } from './ui-package-cache.js';
import { seedProfileSchema, type SeedProfile } from './seed-reservation-schema.js';
import { isAbandonedSeed, publishPreparedSeed } from './seed-publication.js';
import { editUiBinding } from './ui-binding-edit.js';
import { UiSeedJournal } from './ui-seed-journal.js';
import { assertManagedUiRoot, createUiSeedCommit, initializeLocalUi } from './ui-package-seed.js';

interface SystemSource {
  source: GitSource; profile: GitProfile; remote: RemoteRef; oid: string | null;
  tree: ReadonlyMap<string, GitTreeEntry>;
  seed?: ReadonlyMap<string, Buffer>;
}
export interface PreparedLibrary {
  reference?: SystemUiLibraryRef;
  registration?: SharedPackageRegistration;
  releaseSnapshot?(): Promise<void>;
  binding?: Omit<UiBinding, 'systemId' | 'version' | 'previousOid'>;
  profileVersion?: number;
  initialized: boolean;
  initialCommitOid?: string;
  oid?: string;
  localPath?: string;
  managedPath?: string;
}

export interface UiSeedPlan {
  source: GitSource;
  profile: SeedProfile;
  oid: string;
  expectedOid: string | null;
}
export type PrepareUiSeed = (seed: UiSeedPlan, prepared: PreparedLibrary, remote: RemoteRef) => Promise<{ started(): Promise<void>; rejected(): Promise<void> }>;

export function importRequiresLibrary(ref?: SystemUiLibraryRef) {
  return ref?.required ?? (ref?.kind === 'git_ui_package' || ref?.kind === 'shared_package');
}

function required(ref?: SystemUiLibraryRef): never {
  throw new DesignError(uiLibraryErrors.required, 'Connect the required UI library.', {
    requiredSourceId: ref?.sourceId, requiredPackageName: ref?.packageName,
  });
}

function assetKey(pin: UiPreviewPin) {
  return hashBytes(JSON.stringify([pin.systemId, pin.sourceId, pin.oid, pin.sameRepo, pin.profileId, pin.repositoryPath, pin.branch, pin.subdir]));
}

export class SystemUiLibraries {
  readonly cache: UiPackageCache;
  readonly integrations: GitIntegrations;
  readonly seedJournal: UiSeedJournal;
  private readonly activeAssets = new Map<string, { pin: UiPreviewPin; root: string }>();
  private readonly providers = new Map<string, { sourceId: string; oid?: string; assetKey?: string }>();

  private readonly cacheLeases = new UiCacheLeases();

  constructor(readonly store: ExternalStore, readonly workspace: ProjectWorkspace, network: IntegrationNetwork,
    readonly remote: GitRemote, private readonly flights: GitRepositoryFlights, private readonly external: boolean,
    private readonly onChange: (systemId: string, value: string | null) => void) {
    this.cache = new UiPackageCache(workspace.stateDir);
    this.integrations = new GitIntegrations(store, network);
    this.seedJournal = new UiSeedJournal(this);
  }

  withRepository<T>(source: GitSource, run: () => Promise<T>): Promise<T> {
    return this.flights.run(source, run);
  }

  withCache<T>(run: () => Promise<T>): Promise<T> { return this.cacheLeases.run(run); }

  assertMode(selection?: UiLibrarySelection): void {
    if (this.external && selection?.mode === 'local') {
      throw new DesignError(uiLibraryErrors.localForbidden, 'Local UI libraries are available in local mode.');
    }
  }

  private managedPath(systemId: string): string {
    return path.join(homedir(), '.helpra', 'design', 'systems', systemId, 'ui');
  }

  async inspect(ref: SystemUiLibraryRef | undefined, source: SystemSource, scratch: string,
    options: { systemName?: string; systemId?: string; uiSubdir?: string }): Promise<InspectSystemSourceResponse> {
    const { systemName, systemId, uiSubdir } = options;
    const suggested = uiSubdir ?? (ref?.kind === 'in_same_repo' ? ref.subdir : undefined);
    let destination: UiLibraryInspection;
    try {
      const subdir = sameRepoSubdir(source.source.subdir, suggested);
      destination = await this.inspectPackage(source, subdir, scratch, ref?.packageName, ref?.sourceId);
    } catch (error) {
      if (!(error instanceof DesignError) || error.code !== uiLibraryErrors.invalidSubdir) throw error;
      destination = { remoteOid: source.oid, packageState: 'invalid' };
    }
    const resolved = ref && ref.kind !== 'in_same_repo' && await this.workspace.sharedPackages.capture(ref.sourceId, systemId);
    const alreadyResolved = destination.packageState === 'valid' && (ref?.kind === 'in_same_repo' || uiSubdir !== undefined) ||
      Boolean(resolved && (!ref?.packageName || ref.packageName === resolved.packageName));
    return { isEmpty: uiPackageTree(source.tree, source.source.subdir).size === 0, systemName, destination,
      uiLibraryRequirement: { required: importRequiresLibrary(ref), alreadyResolved, sourceId: ref?.sourceId,
        packageName: ref?.packageName, suggestedMode: ref?.kind === 'local' && !this.external ? 'local'
          : ref?.kind === 'git_ui_package' || ref?.kind === 'shared_package' ? 'git_ui_package' : 'in_same_repo',
        inSameRepoSubdir: ref?.kind === 'in_same_repo' ? ref.subdir : defaultUiLibrarySubdir } };
  }

  async inspectPackage(source: SystemSource, subdir: string, scratch: string, expected?: string,
    sourceId = defaultUiLibraryId): Promise<UiLibraryInspection> {
    const packageState = await this.cache.inspect(source.remote, source.tree, { ...source.source, subdir }, scratch, sourceId, expected);
    return { remoteOid: source.oid, packageState };
  }

  async prepare(systemId: string, ref: SystemUiLibraryRef | undefined, selection: UiLibrarySelection | undefined,
    author: string, creating: boolean, system?: SystemSource, importing = creating, beforeSeed?: PrepareUiSeed): Promise<PreparedLibrary> {
    this.assertMode(selection);
    if (!selection) {
      if (ref?.kind === 'in_same_repo') selection = { mode: 'in_same_repo', subdir: ref.subdir, initializeIfEmpty: false };
      else if (ref) {
        const resolved = await this.workspace.sharedPackages.capture(ref.sourceId, systemId);
        if (resolved && (!ref.packageName || resolved.packageName === ref.packageName)) return { reference: { ...ref, required: importRequiresLibrary(ref) }, initialized: false };
      } else if (!ref && system && (system.seed || uiPackageTree(system.tree, sameRepoSubdir(system.source.subdir)).size)) {
        selection = { mode: 'in_same_repo' };
      }
    }
    if (!selection || selection.mode === 'none') {
      if (importing && importRequiresLibrary(ref)) required(ref);
      return { initialized: false };
    }
    const sourceId = ref?.sourceId ?? defaultUiLibraryId;
    const expected = ref?.packageName;
    const packageName = expected ?? defaultUiPackageName;
    const requiredFlag = importRequiresLibrary(ref);
    const initialize = selection.initializeIfEmpty ?? (creating && !(ref?.kind === 'in_same_repo' && importRequiresLibrary(ref)));
    if (selection.mode === 'local') {
      const managed = !selection.localPath;
      const localPath = selection.localPath || this.managedPath(systemId);
      if (!path.isAbsolute(localPath)) throw new DesignError('invalid_input', 'An absolute local UI library directory is required.');
      if (managed) await assertManagedUiRoot(localPath);
      const result = await initializeLocalUi(localPath, packageName, selection.initializeIfEmpty ?? (managed || initialize));
      const registration = await validateUiPackage(result.root, sourceId, expected);
      return { reference: { kind: 'local', sourceId, packageName: registration.packageName, managed, required: requiredFlag },
        registration, initialized: result.initialized, localPath: managed ? undefined : result.root, managedPath: managed ? result.root : undefined };
    }
    if (selection.mode === 'in_same_repo') {
      if (!system) throw new DesignError(uiLibraryErrors.invalidSubdir, 'The design system has no Git source.');
      const subdir = sameRepoSubdir(system.source.subdir, selection.subdir ?? (ref?.kind === 'in_same_repo' ? ref.subdir : undefined));
      const source = { ...system.source, subdir };
      const prepared = await this.prepareGit(source, system, sourceId, expected, packageName, initialize, author, true, ref);
      const library: PreparedLibrary = { ...prepared, reference: { kind: 'in_same_repo', sourceId,
        packageName: prepared.registration.packageName, required: requiredFlag, subdir } };
      if (prepared.initialCommitOid) await this.publishSeed(source, system.profile, system.remote, system.oid, prepared.initialCommitOid, library, beforeSeed);
      return library;
    }
    const { mode: _mode, initializeIfEmpty: _initialize, expectedRemoteOid, ...selected } = selection;
    const initializeGit = _initialize === true;
    let binding = gitSourceSchema.parse({ ...selected, subdir: selected.subdir ?? '' });
    const profile = await this.integrations.profile(binding.profileId);
    return this.flights.run(binding, async () => {
      const signal = AbortSignal.timeout(60_000);
      const resolved = await this.integrations.resolveUiPackage(profile, binding, initializeGit, signal);
      binding = resolved.binding;
      const oid = resolved.oid === absentGitBranch ? null : resolved.oid;
      if (expectedRemoteOid !== oid) {
        throw new DesignError('git_baseline_conflict', 'The remote branch changed after inspection.');
      }
      const apply = async (remote: RemoteRef) => {
        const tree = oid ? await remote.tree(oid) : new Map();
        const prepared = await this.prepareGit(binding, { source: binding, profile, remote, oid, tree },
          sourceId, expected, packageName, initializeGit, author, false, ref);
        const library: PreparedLibrary = { ...prepared, reference: { kind: 'git_ui_package', sourceId,
          packageName: prepared.registration.packageName, required: requiredFlag }, profileVersion: profile.version,
          binding: { ...binding, sourceId, packageName: prepared.registration.packageName, oid: prepared.oid } };
        if (prepared.initialCommitOid) await this.publishSeed(binding, profile, remote, oid, prepared.initialCommitOid, library, beforeSeed);
        return library;
      };
      return oid ? this.remote.useSnapshot(profile, binding, oid, signal, apply)
        : this.remote.useSource(profile, binding, absentGitBranch, signal, apply);
    });
  }

  private async prepareGit(source: GitSource, context: SystemSource, sourceId: string, expected: string | undefined,
    seedName: string, initialize: boolean, author: string, sameRepo: boolean, ref?: SystemUiLibraryRef) {
    const { remote, profile } = context;
    let { oid, tree } = context;
    let initialCommitOid: string | undefined;
    const empty = uiPackageTree(tree, source.subdir).size === 0;
    if (empty && initialize) {
      if (!oid && await remote.checkHead()) throw new DesignError('git_baseline_conflict', 'The Git branch already exists.');
      if (oid) {
        const write = await this.integrations.resolveBinding(profile, source, remote.git.signal);
        if (write.oid !== oid) throw new DesignError('git_baseline_conflict', 'The Git branch changed during UI library initialization.');
      }
      initialCommitOid = await createUiSeedCommit(remote, oid, tree, source.subdir, seedName, author, context.seed);
      oid = initialCommitOid;
      tree = await remote.tree(oid);
    }
    if (!oid || empty && !initialCommitOid) {
      if (importRequiresLibrary(ref) || ref?.kind === 'in_same_repo') required(ref);
      throw new DesignError('missing_reference', 'The UI library directory is empty.');
    }
    const snapshot = oid;
    return this.withCache(async () => {
      const registration = await this.cache.materialize(remote, tree, source, snapshot, sourceId, expected, sameRepo);
      return { registration, initialized: Boolean(initialCommitOid), initialCommitOid, oid: snapshot,
        releaseSnapshot: this.cacheLeases.hold(source, snapshot, sameRepo) };
    });
  }

  private async publishSeed(source: GitSource, profile: GitProfile, remote: RemoteRef, expectedOid: string | null, oid: string,
    prepared: PreparedLibrary, reserve?: PrepareUiSeed): Promise<void> {
    try {
      if (!reserve) throw new DesignError('git_source_reconciliation', 'A publication receipt is required before initializing a Git package.');
      const receipt = await reserve({ source, profile: seedProfileSchema.parse(profile), expectedOid, oid }, prepared, remote);
      try { await publishPreparedSeed(remote, oid, expectedOid, receipt.started); }
      catch (error) {
        if (isAbandonedSeed(error)) await receipt.rejected();
        throw error;
      }
    } catch (error) {
      await prepared.releaseSnapshot?.();
      throw error;
    }
  }

  async restore(): Promise<void> {
    const now = Date.now();
    for (const pin of await this.store.integration({ action: 'listUiPreviewPins' })) {
      if (pin.expiresAt > now) this.addAsset(pin);
    }
    for (const entry of await this.workspace.listDesignSystems()) {
      if (!entry.available) continue;
      try { await this.reload(entry.systemId); }
      catch (error) {
        if (!isMissing(error) && !(error instanceof DesignError &&
          ['missing_reference', 'invalid_input', 'forbidden_path', 'source_conflict'].includes(error.code))) throw error;
      }
    }
  }

  async reload(systemId: string, explicit?: SharedPackageRegistration): Promise<void> {
    const oldSourceId = this.providers.get(systemId)?.sourceId;
    const files = await readDesignSystem(this.workspace, systemId);
    const ref = files.system.uiLibrary;
    if (oldSourceId && oldSourceId !== ref?.sourceId) this.drop(systemId);
    if (!ref) { this.drop(systemId); return; }
    if (ref.kind === 'local' && !this.external) {
      const version = await this.store.integration({ action: 'readUiVersion', systemId });
      const root = ref.managed ? this.managedPath(systemId) : version.localPath;
      if (!root) return;
      const entry = explicit ?? await realpath(root).then(canonical => validateUiPackage(canonical, ref.sourceId, ref.packageName))
        .catch(error => {
          if (isMissing(error) || error instanceof DesignError) return undefined;
          throw error;
        });
      this.install(systemId, ref.sourceId, entry);
    }
    if (ref.kind === 'git_ui_package' || ref.kind === 'in_same_repo') await this.reloadGit(systemId, ref, explicit);
  }

  private async reloadGit(systemId: string, ref: Extract<SystemUiLibraryRef, { kind: 'git_ui_package' | 'in_same_repo' }>,
    explicit?: SharedPackageRegistration, strict = false) {
    const sameRepo = ref.kind === 'in_same_repo';
    const binding = sameRepo ? (await this.store.integration({ action: 'readSystemGitBinding', systemId }))?.source
      : await this.store.integration({ action: 'readUiBinding', systemId });
    const cache = sameRepo ? await this.store.integration({ action: 'readSystemUiCache', systemId })
      : await this.store.integration({ action: 'readUiBinding', systemId });
    if (!binding || !cache?.oid) { this.drop(systemId); return; }
    const source = { ...binding, subdir: sameRepo ? ref.subdir : binding.subdir };
    const root = this.cache.root(source, cache.oid, sameRepo);
    const registration = explicit ?? await validateUiPackage(root, ref.sourceId, ref.packageName).catch(error => {
      if (strict) throw error;
      return undefined;
    });
    if (!registration) return;
    const previous = this.providers.get(systemId);
    const { profileId, repositoryId, repositoryPath, branch, subdir } = source;
    const pin = { profileId, repositoryId, repositoryPath, branch, subdir, systemId, sourceId: ref.sourceId, sameRepo, expiresAt: 0 };
    this.install(systemId, ref.sourceId, registration, cache.oid, assetKey({ ...pin, oid: cache.oid }));
    if (previous && previous.sourceId !== ref.sourceId) {
      this.workspace.sharedPackages.reloadSource(previous.sourceId, systemId);
    }
    for (const [key, asset] of this.activeAssets) {
      if (asset.pin.systemId === systemId && asset.pin.expiresAt <= Date.now()) this.activeAssets.delete(key);
    }
    for (const oid of [cache.oid, cache.previousOid]) if (oid) this.addAsset({ ...pin, oid });
  }

  private install(systemId: string, sourceId: string, entry?: SharedPackageRegistration, oid?: string, key?: string) {
    this.workspace.sharedPackages.reloadSource(sourceId, systemId, entry);
    this.providers.set(systemId, { sourceId, oid, assetKey: key });
  }

  drop(systemId: string): void {
    const sourceId = this.providers.get(systemId)?.sourceId;
    if (sourceId) this.workspace.sharedPackages.reloadSource(sourceId, systemId);
    this.providers.delete(systemId);
    for (const [key, asset] of this.activeAssets) if (asset.pin.systemId === systemId && asset.pin.expiresAt <= Date.now()) this.activeAssets.delete(key);
  }

  private addAsset(pin: UiPreviewPin) {
    const key = assetKey(pin);
    const expiry = Math.max(pin.expiresAt, this.activeAssets.get(key)?.pin.expiresAt ?? 0);
    this.activeAssets.set(key, { pin: { ...pin, expiresAt: expiry }, root: this.cache.root(pin, pin.oid, pin.sameRepo) });
  }

  asset(sourceId: string, oid: string, systemId: string, key = this.providers.get(systemId)?.assetKey) {
    const asset = key && this.activeAssets.get(key);
    if (!asset || asset.pin.systemId !== systemId || asset.pin.sourceId !== sourceId || asset.pin.oid !== oid) return;
    return { root: asset.root, systemId };
  }

  async pinPreview(systemId: string, sourceId: string, oid: string, expiresAt: number): Promise<string> {
    const key = this.providers.get(systemId)?.assetKey;
    const candidate = key && this.activeAssets.get(key);
    if (!key || !candidate || candidate.pin.sourceId !== sourceId || candidate.pin.oid !== oid) {
      throw new DesignError('missing_reference', 'The preview snapshot is no longer available.');
    }
    return this.flights.run(candidate.pin, async () => {
      if (!this.activeAssets.has(key)) throw new DesignError('missing_reference', 'The preview snapshot is no longer available.');
      const pin = { ...candidate.pin, expiresAt };
      await this.store.integration({ action: 'pinUiPreview', ...pin });
      this.addAsset(pin);
      return key;
    });
  }

  async sweepPreviews(): Promise<void> {
    const now = Date.now();
    const expired = (await this.store.integration({ action: 'listUiPreviewPins' })).filter(pin => pin.expiresAt <= now);
    await this.store.integration({ action: 'removeExpiredUiPreviewPins', now });
    for (const pin of expired) await this.flights.run(pin, async () => {
      const key = assetKey(pin);
      const asset = this.activeAssets.get(key);
      if (asset && asset.pin.expiresAt <= now) {
        const current = this.providers.get(pin.systemId)?.assetKey;
        if (current !== key) this.activeAssets.delete(key);
      }
      await this.collect(pin, pin.sameRepo);
    });
  }

  release(systemId: string): void {
    const obsolete = [...this.activeAssets.values()].filter(asset => asset.pin.systemId === systemId);
    this.drop(systemId);
    for (const { pin } of obsolete) void this.flights.run(pin, () => this.collect(pin, pin.sameRepo)).catch(error => {
      console.warn('UI package cache cleanup failed:', error instanceof DesignError ? error.code : 'git_source_unavailable');
    });
  }

  currentAssetOid(systemId: string) {
    return this.providers.get(systemId)?.oid;
  }

  async read(systemId: string) {
    const { system } = await readDesignSystem(this.workspace, systemId);
    const ref = system.uiLibrary;
    const { version, localPath } = await this.store.integration({ action: 'readUiVersion', systemId });
    const systemSource = (await this.store.integration({ action: 'readSystemGitBinding', systemId }))?.source;
    const binding = ref?.kind === 'git_ui_package' ? await this.store.integration({ action: 'readUiBinding', systemId }) : null;
    const oid = this.currentAssetOid(systemId);
    const root = ref && oid ? this.asset(ref.sourceId, oid, systemId)?.root : undefined;
    const dist = root && await readdir(await resolveProjectPath(root, 'dist'), { recursive: true, withFileTypes: true }).catch(() => []);
    const syncStatus = ref?.kind === 'git_ui_package' || ref?.kind === 'in_same_repo'
      ? await this.store.integration({ action: 'readAutoSync', kind: ref.kind === 'git_ui_package' ? 'ui' : 'system', targetId: systemId }) : null;
    return { mode: ref?.kind ?? 'none', sourceId: ref?.sourceId, packageName: ref?.packageName, version,
      required: importRequiresLibrary(ref), systemSource, available: Boolean(ref && await this.workspace.sharedPackages.capture(ref.sourceId, systemId)), distAvailable: Boolean(dist && dist.some(file => file.isFile() && /\.(js|mjs|css|woff2|svg)$/u.test(file.name))),
      binding: binding ? gitSourceSchema.parse({ profileId: binding.profileId, repositoryId: binding.repositoryId,
        repositoryPath: binding.repositoryPath, branch: binding.branch, subdir: binding.subdir })
        : ref?.kind === 'in_same_repo' && systemSource ? { ...systemSource, subdir: ref.subdir } : undefined,
      localPath: !this.external ? localPath ?? undefined : undefined,
      syncStatus: syncStatus ?? undefined, managedPath: !this.external && ref?.kind === 'local' && ref.managed ? this.managedPath(systemId) : undefined };
  }

  async activate(systemId: string, prepared: PreparedLibrary) {
    await this.reload(systemId, prepared.registration);
    if (prepared.reference?.kind === 'in_same_repo' || prepared.reference?.kind === 'git_ui_package') await this.ensureActive(systemId);
    this.onChange(systemId, prepared.reference ? prepared.reference.sourceId + ':' + (prepared.oid ?? '') : null);
  }

  async edit(systemId: string, expectedVersion: number, prepared: PreparedLibrary) {
    const current = await readDesignSystem(this.workspace, systemId);
    if (importRequiresLibrary(current.system.uiLibrary) && !prepared.reference) {
      throw new DesignError(uiLibraryErrors.unlinkRequired, 'Replace the required library before unlinking it.');
    }
    const previous = [...this.activeAssets.values()].filter(asset => asset.pin.systemId === systemId);
    await editUiBinding(this, systemId, expectedVersion, prepared);
    for (const { pin } of previous) void this.flights.run(pin, () => this.collect(pin, pin.sameRepo)).catch(error => {
      console.warn('UI package cache cleanup failed:', error instanceof DesignError ? error.code : 'git_source_unavailable');
    });
  }

  async ensureActive(systemId: string): Promise<void> {
    const git = await this.store.integration({ action: 'readUiBinding', systemId });
    const oid = git?.oid ?? (await this.store.integration({ action: 'readSystemUiCache', systemId }))?.oid;
    if (!oid) return;
    const reference = (await readDesignSystem(this.workspace, systemId)).system.uiLibrary;
    if (!reference || reference.kind !== 'in_same_repo' && reference.kind !== 'git_ui_package') return;
    const active = this.providers.get(systemId);
    if (active?.sourceId === reference.sourceId && active.oid === oid) return;
    await this.reloadGit(systemId, reference, undefined, true);
    this.onChange(systemId, reference.sourceId + ':' + oid);
  }

  async syncUi(target: GitAutoTarget, oid: string, remote: RemoteRef) {
    const binding = await this.store.integration({ action: 'readUiBinding', systemId: target.targetId });
    if (!binding || binding.version !== target.version) throw integrationConflict();
    const tree = await remote.tree(oid);
    await this.withCache(async () => {
      await this.cache.materialize(remote, tree, binding, oid, binding.sourceId, binding.packageName);
      if (!await this.store.integration({ action: 'advanceUiCache', systemId: binding.systemId, version: binding.version,
        oldOid: binding.oid, oid })) throw integrationConflict();
    });
    return { oid, changed: true, afterCommit: async () => {
      await this.ensureActive(binding.systemId);
      await this.collect(binding, false);
    } };
  }

  async syncSameRepo(target: GitAutoTarget, oid: string, remote: RemoteRef, reference?: SystemUiLibraryRef) {
    if (reference?.kind !== 'in_same_repo') return undefined;
    const source = { ...target, subdir: sameRepoSubdir(target.subdir, reference.subdir) };
    await this.cache.materialize(remote, await remote.tree(oid), source, oid, reference.sourceId, reference.packageName, true);
    return async () => {
      await this.ensureActive(target.targetId);
      await this.collect(source, true);
    };
  }

  private collect(source: GitSource, sameRepo: boolean) {
    const { profileId, repositoryPath, branch, subdir } = source;
    return this.withCache(async () => {
      const durable = await this.store.integration({
        action: 'listUiCacheReferences', profileId, repositoryPath, branch, subdir, sameRepo, now: Date.now(),
      });
      const keep = new Set([...durable, ...this.cacheLeases.kept(source, sameRepo)]);
      await this.cache.collect(source, keep, sameRepo);
    });
  }

}

export const systemSourceFiles = (subdir: string, files: ReadonlyMap<string, Buffer>) =>
  new Map([...files].map(([file, bytes]) => [remotePath(subdir, file), bytes]));
