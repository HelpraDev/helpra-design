import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { ArtboardTopologyPatch } from '../contracts/artboard-topology.js';
import type { Manifest, RevisionRecord, SnapshotRecord } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { atomicProjectWrite, hashBytes, isDesignSystemPath, isMissing, readProjectBytes, resolveProjectPath } from './paths.js';
import { scanRevision, sourcePaths } from './revisions.js';
import { createSnapshotReader } from './snapshot-reader.js';
import type { FileCache } from './file-cache.js';

export interface DetachedTopologySources { reader: SnapshotReader; paths: string[] }
interface TopologySourceEdit {
  manifest: Manifest;
  patch: ArtboardTopologyPatch;
  replacements: ReadonlyMap<string, Buffer | null>;
  detachedSources?: DetachedTopologySources;
  admittedSources?: RevisionRecord['files'];
}

/** Derive membership from the CAS snapshot and the transaction's own bytes. */
export async function expectedTopologyMembers(root: string, snapshot: SnapshotRecord, edit: TopologySourceEdit, designSystemRoot?: string) {
  const before = createSnapshotReader(root, snapshot);
  const members = new Map(snapshot.files.map(file => [file.path, { hash: file.hash, reader: before }]));
  if (edit.detachedSources) {
    const { reader, paths } = edit.detachedSources;
    for (const path of paths) {
      if (members.has(path)) continue;
      const file = reader.members.get(path);
      if (!file) throw new DesignError('snapshot_unavailable', 'Detached source is missing from the saved artboard revision', { path });
      members.set(path, { hash: file.hash, reader });
    }
  }
  const expected = new Map([...members].map(([path, { hash }]) => [path, hash]));
  for (const file of edit.admittedSources ?? []) {
    if (!expected.has(file.path)) expected.set(file.path, file.hash);
  }
  for (const [path, bytes] of edit.replacements) {
    if (bytes === null) expected.delete(path);
    else expected.set(path, hashBytes(bytes));
  }
  // Creating an empty sketch and reattaching a descriptor backed by existing
  // members leave the dependency closure intact.
  if (edit.patch.artboard && !edit.detachedSources) return expected;

  const staging = await resolveProjectPath(root, `.system/local/transactions/${randomUUID()}`, { internal: true, createParents: true });
  await mkdir(staging);
  try {
    const paths = [...expected.keys()].filter(path => !designSystemRoot || !isDesignSystemPath(path));
    for (let start = 0; start < paths.length; start += 8) {
      const batch = await Promise.allSettled(paths.slice(start, start + 8).map(async path => {
        const replacement = edit.replacements.get(path);
        const bytes = replacement ?? await members.get(path)?.reader.readBytes(path);
        if (!bytes) throw new DesignError('snapshot_unavailable', 'Source is missing from the saved revision', { path });
        await atomicProjectWrite(staging, path, bytes);
      }));
      for (const result of batch) if (result.status === 'rejected') throw result.reason;
    }
    const selected = new Set(await sourcePaths(staging, edit.manifest, undefined, [], designSystemRoot));
    return new Map([...expected].filter(([path]) => selected.has(path)));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const conflict = (path?: string) => new DesignError('source_conflict', 'External source changed during the artboard edit', { path });

export function scanTopologyRevision(root: string, manifest: Manifest, gitCommit?: string, designSystemRoot?: string, cache?: FileCache): Promise<RevisionRecord> {
  return scanRevision(root, manifest, gitCommit, undefined, designSystemRoot, { cache }).catch(error => {
    if (isMissing(error) || error instanceof DesignError) {
      const details = error instanceof DesignError ? error.details : undefined;
      throw conflict(details && typeof details === 'object' && 'path' in details && typeof details.path === 'string' ? details.path : undefined);
    }
    throw error;
  });
}

export async function verifyTopologyMembers(root: string, edit: TopologySourceEdit, before: RevisionRecord,
  expected: ReadonlyMap<string, string>, designSystemRoot?: string, cache?: FileCache): Promise<RevisionRecord> {
  const after = await scanTopologyRevision(root, edit.manifest, before.gitCommit, designSystemRoot, cache);
  const actual = new Map(after.files.map(file => [file.path, file.hash]));
  for (const [path, hash] of actual) if (expected.get(path) !== hash) throw conflict(path);
  for (const path of expected.keys()) if (!actual.has(path)) throw conflict(path);
  // Deleting a descriptor can detach an entrypoint or its dependencies.
  // They must still be present on disk for Undo.
  for (const file of before.files) {
    if (expected.has(file.path) || edit.replacements.has(file.path)) continue;
    const bytes = await readProjectBytes(root, file.path, false, undefined, undefined, designSystemRoot)
      .catch(error => { if (isMissing(error)) throw conflict(file.path); throw error; });
    if (hashBytes(bytes) !== file.hash) throw conflict(file.path);
  }
  return after;
}
