import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { jsonValueSchema } from '../../../contracts/common.js';
import type { ApplyChangesInput } from '../../../contracts/project.js';
import { manifestSchema } from '../../../contracts/project.js';
import type { SnapshotReader } from '../../../contracts/project-read.types.js';
import { loadProject, parseFile } from '../../../project/format.js';
import { atomicProjectWrite, jsonText } from '../../../project/paths.js';
import { scanRevision } from '../../../project/revisions.js';
import { createSnapshotReader } from '../../../project/snapshot-reader.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import { gitBlobOid, scopedGitTree } from './commit-object.js';
import { normalizeImportedProjectTree, projectManifestFile, type ImportBaseline } from './import-baseline.js';
import { normalizeIncomingProject } from './incoming-normalization.js';
import { syncError } from './git-process.js';
import { regularGitFile, type GitTreeEntry, type RemoteRef } from './remote-ref.js';
import { descriptorKinds, gitBaselineHash, gitSourceMembers, isGitSourcePath, projectGitBytes, type SourceKind } from './source-manifest.js';
import { assertCanonicalVisibility } from '../workflow/source-lifecycle.js';

const maxImportBytes = 256 * 1024 * 1024;
const maxChangeBytes = 32 * 1024 * 1024;
const jsonRecord = z.record(z.string(), jsonValueSchema);

function preserveLocalMetadata(remote: Uint8Array, local: Uint8Array | undefined, kind: SourceKind) {
  if (kind === 'plain' || !local) return remote;
  const protectedField = kind === 'artboard' ? 'approval' : 'annotations';
  const previous = jsonRecord.parse(JSON.parse(Buffer.from(local).toString('utf8')) as unknown);
  if (!Object.hasOwn(previous, protectedField)) return remote;
  const document = jsonRecord.parse(JSON.parse(Buffer.from(remote).toString('utf8')) as unknown);
  return Buffer.from(jsonText({ ...document, [protectedField]: previous[protectedField] }));
}

export async function materializeGitSource(remote: RemoteRef, entries: ReadonlyMap<string, GitTreeEntry>, root: string,
  { local, prepare, intoSeed = false }: {
    local?: SnapshotReader; prepare?: (file: string, incoming: Uint8Array) => Promise<Uint8Array>; intoSeed?: boolean;
  } = {}) {
  await mkdir(root, { mode: 0o700, recursive: intoSeed });
  const admitted = [...entries].filter(([file]) => isGitSourcePath(file));
  const folded = new Set<string>();
  let bytes = 0;
  if (admitted.length > 20_000) throw syncError('git_source_paths');
  for (const [file, entry] of admitted) {
    const key = file.normalize('NFC').toLowerCase();
    if (folded.has(key) || !regularGitFile(entry) || !Number.isSafeInteger(entry.size) || entry.size < 0) throw syncError('git_source_paths');
    folded.add(key);
    bytes += entry.size;
    if (bytes > maxImportBytes) throw syncError('git_source_paths');
  }
  for (let offset = 0; offset < admitted.length; offset += 8) {
    const written = await Promise.allSettled(admitted.slice(offset, offset + 8).map(async ([file, entry]) => {
      const localBytes = local?.members.get(file)?.size === entry.size ? await local.readBytes(file) : undefined;
      const selected = localBytes && gitBlobOid(localBytes, entry.oid.length) === entry.oid ? localBytes : await remote.blob(entry);
      const bytes = prepare ? await prepare(file, selected) : projectGitBytes(selected, 'plain');
      await atomicProjectWrite(root, file, bytes);
    }));
    for (const item of written) if (item.status === 'rejected') throw item.reason;
  }
}

/** Validate the portable inventory of the selected Git tree before writing a working copy. */
export async function incomingChanges(remote: RemoteRef, head: string, subdir: string, directory: string,
  local: SnapshotReader, designSystemRoot: string | undefined, hidden: ReadonlySet<string>, baseline: ImportBaseline) {
  const tree = normalizeImportedProjectTree(scopedGitTree(await remote.tree(head), subdir));
  const previous = await readSnapshotTopology(local);
  if (!tree.has(projectManifestFile)) throw syncError('git_baseline_conflict');
  const candidate = path.join(directory, 'incoming');
  const normalized = normalizeIncomingProject(local, baseline);
  await materializeGitSource(remote, tree, candidate, { local, prepare: normalized.file });
  const parsed = await parseFile(candidate, projectManifestFile, manifestSchema);
  if (parsed.projectId !== previous.manifest.projectId ||
      JSON.stringify(parsed.designSystemRef) !== JSON.stringify(previous.manifest.designSystemRef)) throw syncError('git_baseline_conflict');
  const loaded = await loadProject(candidate, undefined, designSystemRoot);
  const revision = await scanRevision(candidate, loaded.manifest, undefined, undefined, designSystemRoot, { loaded });
  const next = createSnapshotReader(candidate, { ...revision, available: false }, undefined, designSystemRoot);
  const topology = await readSnapshotTopology(next);
  const kinds = descriptorKinds(topology);
  const members = gitSourceMembers(next, topology);
  const paths = new Set(members.map(member => member.path));
  if (gitSourceMembers(local, previous).some(member => !paths.has(member.path))) throw syncError('git_baseline_conflict');

  const changes: ApplyChangesInput['changes'] = [];
  let writtenBytes = 0;
  for (const { path, hash } of members) {
    const before = local.members.get(path);
    if (before?.hash === hash) continue;
    const kind = kinds.get(path) ?? 'plain';
    const incoming = projectGitBytes(await next.readBytes(path), kind);
    const original = before && await local.readBytes(path);
    if (original && gitBaselineHash(original, kind) === gitBaselineHash(incoming, kind)) continue;
    const bytes = preserveLocalMetadata(incoming, original, kind);
    writtenBytes += bytes.byteLength;
    if (changes.length === 1000 || writtenBytes > maxChangeBytes) throw syncError('git_source_paths');
    changes.push({ path, content: Buffer.from(bytes).toString('base64'), expectedHash: before?.hash ?? null, encoding: 'base64' });
  }
  await assertCanonicalVisibility(local, next, hidden, new Set(changes.map(change => change.path)));
  return { changes, importBaseline: normalized.baseline.sort((a, b) => a.path.localeCompare(b.path)) };
}
