import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../../../contracts/design-error.js';
import { gitOidSchema, type GitProfile, type GitSource } from '../../../contracts/external-integrations.js';
import { GitIntegrations } from '../integrations/git-service.js';
import type { IntegrationNetwork } from '../integrations/network.js';
import type { ExternalStore } from '../store.js';
import { withGitCredential } from './credential-helper.js';
import { GitProcess, syncError } from './git-process.js';
import { withGitTunnel } from './git-tunnel.js';
import type { SyncBinding } from './protocol.js';
import { GitPushRefused, pushRefStatus } from './push-result.js';
import { importedMetadataPaths, type ImportEntry } from './import-baseline.js';

export interface GitTreeEntry { mode: string; oid: string; size: number }
type InventoryEntry = Pick<GitTreeEntry, 'mode' | 'oid'>;
const maxBlobBytes = 64 * 1024 * 1024;
// The empty destination retains at most one pack. Its index adds at most 40
// bytes per object, each of which occupies at least nine bytes in the pack.
const snapshotTransferLimit = 40 * 1024 * 1024;
const snapshotObjectLimit = 256 * 1024 * 1024;
export const remoteConflict = () => syncError('git_non_fast_forward_conflict');

export class RemoteRef {
  private readonly ref: string;
  constructor(readonly git: GitProcess, private readonly url: URL, branch: string,
    private readonly options: string[], private readonly credentials: NodeJS.ProcessEnv,
    private readonly readProjectMetadata?: (oid: string, paths: readonly string[]) => Promise<Buffer | undefined>,
    private readonly readProjectInventory?: (oid: string, subdir: string) => Promise<(InventoryEntry & { path: string })[]>) {
    this.ref = 'refs/heads/' + branch;
  }

  async fetch(): Promise<string> {
    const head = await this.fetchOptional();
    if (!head) throw remoteConflict();
    return head;
  }

  async fetchOptional(): Promise<string | null> {
    return this.fetchRef(false);
  }

  async checkHead(): Promise<string | null> {
    const { code, stdout } = await this.git.bytes([...this.options, 'ls-remote', '--exit-code', '--refs', '--', this.url.href, this.ref],
      { env: this.credentials, ok: [2] });
    if (code === 2) return null;
    const [oid, ref] = stdout.toString('utf8').trim().split('\t');
    if (ref !== this.ref) throw syncError('git_source_paths');
    return gitOidSchema.parse(oid);
  }

  async fetchSnapshot(checkedOid?: string): Promise<string> {
    const head = await this.fetchRef(true, checkedOid);
    if (!head) throw remoteConflict();
    return head;
  }

  private async fetchRef(snapshot: boolean, checkedOid?: string): Promise<string | null> {
    const expected = checkedOid ?? await this.checkHead();
    if (!expected) return null;
    // With no local bases, a shallow pack can stay packed. Bound its input and
    // keep Git from inflating it into loose files or generating auxiliary indices.
    const config = snapshot ? ['-c', 'fetch.unpackLimit=1', '-c', 'pack.writeReverseIndex=false'] : [];
    await this.git.text([...this.options, ...config, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      ...(snapshot ? ['--depth=1'] : []), '--',
      this.url.href, '+' + this.ref + ':refs/helpra/remote'], { env: this.credentials });
    const head = gitOidSchema.parse(await this.git.text(['rev-parse', '--verify', 'refs/helpra/remote^{commit}']));
    if (checkedOid && head !== checkedOid) throw remoteConflict();
    return head;
  }

  async historicalTree(oid: string): Promise<Map<string, GitTreeEntry>> {
    const revision = gitOidSchema.parse(oid);
    const { code } = await this.git.bytes(['cat-file', '-e', revision + '^{commit}'], { ok: [1, 128] });
    if (code !== 0) {
      await this.git.text([...this.options, '-c', 'fetch.unpackLimit=1', '-c', 'pack.writeReverseIndex=false',
        'fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
        '--', this.url.href, revision], { env: this.credentials });
    }
    return this.tree(revision);
  }

  async projectMetadata(oid: string, subdir: string, file: ImportEntry['path']): Promise<Buffer | undefined> {
    const revision = gitOidSchema.parse(oid);
    const paths = importedMetadataPaths(subdir, file);
    const { code } = await this.git.bytes(['cat-file', '-e', revision + '^{commit}'], { ok: [1, 128] });
    // A shallow incoming snapshot has no historical objects. The provider reads
    // only the named metadata files, without adding a second pack to the tunnel.
    if (code !== 0) return this.readProjectMetadata?.(revision, paths);
    const entries = await this.tree(revision, paths);
    for (const file of paths) {
      const entry = entries.get(file);
      if (entry) return this.blob(entry);
    }
  }

  async projectInventory(oid: string, subdir: string): Promise<Map<string, InventoryEntry>> {
    const revision = gitOidSchema.parse(oid);
    const { code } = await this.git.bytes(['cat-file', '-e', revision + '^{commit}'], { ok: [1, 128] });
    const prefix = subdir ? subdir + '/' : '';
    const entries = code === 0
      ? [...await this.tree(revision, subdir ? [subdir] : [])].map(([path, entry]) => ({ path, ...entry }))
      : await this.readProjectInventory?.(revision, subdir);
    if (!entries || entries.length > 20_000) throw remoteConflict();
    const files = new Map<string, InventoryEntry>();
    for (const { path, ...entry } of entries) {
      if (!path.startsWith(prefix) || files.has(path.slice(prefix.length))) throw remoteConflict();
      files.set(path.slice(prefix.length), entry);
    }
    return files;
  }

  async isEmptyRepository(): Promise<boolean> {
    return !await this.git.text([...this.options, 'ls-remote', '--refs', '--', this.url.href], { env: this.credentials });
  }

  async contains(tip: string, commit: string): Promise<boolean> {
    if (tip === commit) return true;
    const { code } = await this.git.bytes(['cat-file', '-e', commit + '^{commit}'], { ok: [1, 128] });
    if (code !== 0) return false;
    return (await this.git.bytes(['merge-base', '--is-ancestor', commit, tip], { ok: [1] })).code === 0;
  }

  async push(commit: string, expected: string | null, beforeSend?: () => Promise<void>): Promise<void> {
    await this.reconcilePush(commit, expected, async () => {
      const { send } = await this.preparePush(commit, expected);
      await beforeSend?.();
      await send();
    });
  }

  private async reconcilePush(commit: string, expected: string | null, send: () => Promise<void>): Promise<void> {
    try {
      await send();
    } catch (error) {
      if (error instanceof DesignError && ['git_push_rejected', 'integration_network_unavailable', 'git_non_fast_forward_conflict'].includes(error.code) && !this.git.signal.aborted) {
        const head = await this.fetch().catch(() => undefined);
        if (head && await this.contains(head, commit).catch(() => false)) return;
        if (head && head !== expected) {
          const conflict = remoteConflict();
          throw error instanceof GitPushRefused ? new GitPushRefused(conflict.code, conflict.message) : conflict;
        }
      }
      throw error;
    }
  }

  async preparePush(commit: string, expected: string | null) {
    const parents = await this.git.text(['rev-list', '--parents', '-n', '1', commit]);
    if (parents !== (expected ? commit + ' ' + expected : commit)) throw remoteConflict();
    // A lease is a remote CAS. Only a commit whose single parent is the
    // expected ref can reach it. The empty lease allows only an initial branch.
    const args = [...this.options, 'push', '--porcelain', '--no-verify',
      `--force-with-lease=${this.ref}:${expected ?? ''}`, '--', this.url.href, commit + ':' + this.ref];
    const send = async () => {
      const { stdout } = await this.git.bytes(args, { env: this.credentials, pushRef: this.ref });
      // Preserve the leading space in the porcelain fast-forward status.
      const status = pushRefStatus(stdout.toString('utf8'), this.ref);
      if (status && ['=', ' ', '*', '+'].includes(status.flag)) return;
      throw syncError('integration_network_unavailable');
    };
    return { send, sendWithReconciliation: () => this.reconcilePush(commit, expected, send) };
  }

  async tree(commit: string, paths: readonly string[] = []): Promise<Map<string, GitTreeEntry>> {
    const { stdout } = await this.git.bytes(['--literal-pathspecs', 'ls-tree', '-r', '-z', '-l', '--full-tree', commit, '--', ...paths]);
    const entries = new Map<string, GitTreeEntry>();
    for (const line of new TextDecoder('utf-8', { fatal: true }).decode(stdout).split('\0')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      const [mode = '', , oid, size] = line.slice(0, tab).trim().split(/ +/u);
      const file = line.slice(tab + 1);
      if (tab < 1 || !file || entries.has(file)) throw syncError('git_source_paths');
      entries.set(file, { mode, oid: gitOidSchema.parse(oid), size: size === '-' ? -1 : Number(size) });
    }
    return entries;
  }

  async blob(entry: GitTreeEntry): Promise<Buffer> {
    if (!regularGitFile(entry) || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > maxBlobBytes) {
      throw syncError('git_source_paths');
    }
    const { stdout } = await this.git.bytes(['cat-file', 'blob', entry.oid], { buffer: maxBlobBytes + 1024 });
    if (stdout.length !== entry.size) throw syncError('git_source_unavailable');
    return stdout;
  }
}

export function regularGitFile(entry: InventoryEntry): boolean {
  return entry.mode === '100644' || entry.mode === '100755';
}

export const remotePath = (subdir: string, file: string) => subdir ? subdir + '/' + file : file;
export const gitSourceUrl = (baseOrigin: string, repositoryPath: string) => new URL('/' + repositoryPath + '.git', baseOrigin);

export class GitRemote {
  private readonly integrations: GitIntegrations;
  constructor(private readonly store: ExternalStore, private readonly network: IntegrationNetwork, private readonly scratch: string) {
    this.integrations = new GitIntegrations(store, network);
  }

  async use<T>(binding: SyncBinding, signal: AbortSignal, operation: (remote: RemoteRef, directory: string) => Promise<T>): Promise<T> {
    const profile = await this.integrations.profile(binding.profileId);
    if (profile.provider !== binding.provider || profile.baseOrigin !== binding.baseOrigin) throw syncError('git_binding_conflict');
    await this.integrations.verifyDestination(profile, binding);
    return this.useSource(profile, binding, binding.expectedRemoteOid, signal, operation);
  }

  async useSource<T>(profile: GitProfile, source: GitSource, oid: string, signal: AbortSignal,
    operation: (remote: RemoteRef, directory: string) => Promise<T>, maxDownloadBytes?: number): Promise<T> {
    const secret = await this.store.integration({ action: 'gitCredential', id: profile.id, version: profile.version });
    if (!secret) throw syncError('git_credentials');
    const url = gitSourceUrl(profile.baseOrigin, source.repositoryPath);
    const directory = await mkdtemp(path.join(this.scratch, 'repo-'));
    try {
      const git = new GitProcess(directory, signal);
      await git.text(['init', '--bare', '--template=', '--object-format=' + (oid.length === 40 ? 'sha1' : 'sha256'), '.']);
      return await withGitTunnel(this.network, url, directory, signal, options =>
        withGitCredential(url, profile.provider === 'github' ? 'x-access-token' : 'oauth2', secret, directory, env =>
          operation(new RemoteRef(git, url, source.branch, options, env,
            (revision, paths) => this.integrations.projectMetadata(profile, source, revision, paths, signal),
            (revision, subdir) => this.integrations.projectInventory(profile, source, revision, subdir, signal)), directory)), maxDownloadBytes);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async useSnapshot<T>(profile: GitProfile, source: GitSource, oid: string, signal: AbortSignal,
    operation: (remote: RemoteRef, directory: string) => Promise<T>, transferLimit = snapshotTransferLimit, checked = false): Promise<T> {
    return this.useSource(profile, source, oid, signal, async (remote, directory) => {
      if (await remote.fetchSnapshot(checked ? oid : undefined) !== oid) throw remoteConflict();
      const objects = path.join(directory, 'objects');
      let size = 0;
      for (const entry of await readdir(objects, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) continue;
        if (!entry.isFile()) throw syncError('git_source_paths');
        size += (await stat(path.join(entry.parentPath, entry.name))).size;
        if (size > snapshotObjectLimit) throw syncError('git_import_budget');
      }
      return operation(remote, directory);
    }, transferLimit);
  }
}
