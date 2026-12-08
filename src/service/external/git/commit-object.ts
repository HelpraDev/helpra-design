import { createHash } from 'node:crypto';
import type { SnapshotReader } from '../../../contracts/project-read.types.js';
import { absentGitBranch, gitOidSchema } from '../../../contracts/external-integrations.js';
import { hashBytes } from '../../../project/paths.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import { syncError } from './git-process.js';
import type { GitJob, SourceManifest } from './protocol.js';
import { regularGitFile, remotePath, type GitTreeEntry, type RemoteRef } from './remote-ref.js';
import { importedProjectPath, matchesImportBaseline, type ImportBaseline } from './import-baseline.js';
import { descriptorKinds, gitBaselineHash, gitSourceMembers, isGitSourcePath, projectGitBytes } from './source-manifest.js';
import { assertGitDirectoryPath, assertVacantGitFiles, verifyExistingSeedFile } from './initial-tree.js';

const serviceIdentity = 'Helpra Design';
const serviceEmail = 'design-sync@users.noreply.invalid';
const neutralMode = '100644';

export function gitBlobOid(bytes: Uint8Array, length: number): string {
  return createHash(length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

export async function verifyBaseline(remote: RemoteRef, tree: ReadonlyMap<string, GitTreeEntry>, subdir: string,
  reader: SnapshotReader, changedPaths?: ReadonlySet<string>, importBaseline: ImportBaseline = []): Promise<void> {
  const topology = await readSnapshotTopology(reader);
  const kinds = descriptorKinds(topology);
  for (const file of gitSourceMembers(reader, topology)) {
    if (changedPaths?.has(file.path)) continue;
    const entry = tree.get(importedProjectPath(tree, subdir, file.path));
    if (!entry || !regularGitFile(entry)) throw syncError('git_baseline_conflict');
    const original = await reader.readBytes(file.path);
    if (gitBlobOid(original, entry.oid.length) === entry.oid) continue;
    const kind = kinds.get(file.path) ?? 'plain';
    const remoteBytes = await remote.blob(entry);
    if (gitBaselineHash(original, kind) === gitBaselineHash(remoteBytes, kind) ||
        matchesImportBaseline(importBaseline, file.path, file.hash, remoteBytes)) continue;
    throw syncError('git_baseline_conflict');
  }
}

export function scopedGitTree(tree: ReadonlyMap<string, GitTreeEntry>, subdir: string) {
  const entries = new Map<string, GitTreeEntry>();
  for (const [file, entry] of tree) {
    if (subdir && !file.startsWith(subdir + '/')) continue;
    entries.set(subdir ? file.slice(subdir.length + 1) : file, entry);
  }
  return entries;
}

async function addFrozenPath(remote: RemoteRef, tree: ReadonlyMap<string, GitTreeEntry>, source: SnapshotReader,
  subdir: string, change: SourceManifest[number], importBaseline: ImportBaseline) {
  const file = importedProjectPath(tree, subdir, change.path);
  if (!isGitSourcePath(change.path) || source.members.get(change.path)?.hash !== change.snapshotHash) throw syncError('git_source_unavailable');
  const existing = tree.get(file);
  const original = await source.readBytes(change.path);
  const bytes = projectGitBytes(original, change.kind);
  // Old manifests used raw hashes for detached descriptors. Validate the
  // frozen bytes, then apply the same metadata projection as new jobs.
  if (hashBytes(bytes) !== change.afterHash && (change.kind !== 'plain' || change.snapshotHash !== change.afterHash)) {
    throw syncError('git_source_unavailable');
  }
  if (existing) {
    if (!regularGitFile(existing)) throw syncError('git_baseline_conflict');
    if (gitBlobOid(bytes, existing.oid.length) === existing.oid) return null;
    const previous = await remote.blob(existing);
    if (gitBaselineHash(previous, change.kind) !== change.beforeHash &&
        (change.kind !== 'plain' || hashBytes(previous) !== change.beforeHash) &&
        !matchesImportBaseline(importBaseline, change.path, change.beforeHash, previous)) throw syncError('git_baseline_conflict');
  } else if (change.beforeHash !== null) {
    throw syncError('git_baseline_conflict');
  }
  const oid = gitOidSchema.parse(await remote.git.text(['hash-object', '-w', '--stdin', '--no-filters'], { input: bytes }));
  if (oid !== gitBlobOid(bytes, oid.length)) throw syncError('git_source_unavailable');
  return { file, oid, mode: existing?.mode ?? neutralMode };
}

export async function createCommit(remote: RemoteRef, job: GitJob, before: SnapshotReader, after: SnapshotReader): Promise<string> {
  const { baseOid, binding: { subdir }, intent, manifest } = job;
  if (!manifest.length || hashBytes(JSON.stringify(manifest)) !== intent.manifestHash) throw syncError('git_source_unavailable');
  const isFirstBranch = baseOid === absentGitBranch;
  const existing = isFirstBranch ? new Map<string, GitTreeEntry>() : await remote.tree(baseOid);
  const initialCreate = Boolean(intent.initialSnapshotRevision && job.binding.initialCreate);
  if (intent.initialSnapshotRevision) {
    if (initialCreate) {
      assertGitDirectoryPath(existing, subdir);
      assertVacantGitFiles(existing, manifest.map(change => remotePath(subdir, change.path)).filter(file => !existing.has(file)));
    } else if (existing.has(subdir) || scopedGitTree(existing, subdir).size) throw syncError('git_baseline_conflict');
  } else if (job.binding.lastCommitOid === null) {
    // Each changed path is checked against its frozen delta below.
    await verifyBaseline(remote, existing, subdir, before, new Set(manifest.map(change => change.path)));
  }
  const index: { file: string; oid: string; mode: string }[] = [];
  for (const change of manifest) {
    const preserved = initialCreate && existing.get(remotePath(subdir, change.path));
    if (preserved) {
      if (after.members.get(change.path)?.hash !== change.snapshotHash) throw syncError('git_source_unavailable');
      await verifyExistingSeedFile(remote, preserved, projectGitBytes(await after.readBytes(change.path), change.kind));
      continue;
    }
    const entry = await addFrozenPath(remote, existing, after, subdir, change, job.binding.importBaseline);
    if (entry) index.push(entry);
  }
  if (!index.length) {
    if (isFirstBranch || intent.initialSnapshotRevision) throw syncError('git_source_paths');
    return baseOid;
  }
  return writeGitCommit(remote, isFirstBranch ? null : baseOid, index, intent.actorName, intent.now);
}

export async function writeGitCommit(remote: RemoteRef, parentOid: string | null, index: readonly { file: string; oid: string; mode: string }[],
  actor: string, now: number) {
  const { git } = remote;
  await git.text(['read-tree', parentOid ?? '--empty']);
  await git.text(['update-index', '-z', '--index-info'], { input: index.map(({ mode, oid, file }) => `${mode} ${oid}\t${file}\0`).join('') });
  const treeOid = gitOidSchema.parse(await git.text(['write-tree']));
  const author = actor.replace(/[<>\p{Cc}]/gu, '').trim() || serviceIdentity;
  const date = `@${Math.floor(now / 1000)} +0000`;
  const parent = parentOid ? ['-p', parentOid] : [];
  const oid = gitOidSchema.parse(await git.text(['commit-tree', treeOid, ...parent, '-m', 'Update design sources'], { env: {
    GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: serviceEmail, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: serviceIdentity, GIT_COMMITTER_EMAIL: serviceEmail, GIT_COMMITTER_DATE: date,
  } }));
  const { stdout } = await git.bytes(['diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', '-z',
    parentOid ?? '--root', oid]);
  const allowed = new Set(index.map(({ file }) => file));
  const paths = stdout.toString('utf8').split('\0').filter(Boolean);
  if (paths.length !== allowed.size || paths.some(file => !allowed.has(file))) throw syncError('git_source_paths');
  const verified = await remote.tree(oid);
  if (index.some(item => verified.get(item.file)?.oid !== item.oid || verified.get(item.file)?.mode !== item.mode)) throw syncError('git_source_paths');
  return oid;
}
