import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import type { RevisionFile, RevisionRecord, SnapshotRecord } from '../contracts/project.js';
import { atomicProjectWrite, hashBytes, isMissing, jsonText, readProjectFile, resolveProjectPath } from './paths.js';
import { historyPrefix, readSnapshotManifest } from './revisions.js';
import { markRollbackCheckpoint, retainCheckpoint } from './snapshot-retention.js';

async function existingSnapshot(root: string, revision: string): Promise<SnapshotRecord | undefined> {
  try { return await readSnapshotManifest(root, revision); }
  catch (error) {
    if (!(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error;
  }
}

interface SnapshotStaging {
  write(file: RevisionFile, bytes: Buffer): Promise<void>;
  publish(): Promise<SnapshotRecord>;
  dispose(): Promise<void>;
}

async function staging(root: string, revision: RevisionRecord): Promise<SnapshotStaging> {
  const temporary = '.system/history/pending-' + randomUUID();
  const output = await resolveProjectPath(root, temporary + '/files', { internal: true, createParents: true });
  await mkdir(output);
  const directories = new Map<string, Promise<string | undefined>>();
  const snapshot: SnapshotRecord = { ...revision, available: true };
  return {
    async write(file, bytes) {
      const target = path.join(output, file.path);
      const parent = path.dirname(target);
      if (!directories.has(parent)) directories.set(parent, mkdir(parent, { recursive: true }));
      await directories.get(parent);
      await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
    },
    async publish() {
      await atomicProjectWrite(root, temporary + '/manifest.json', jsonText(snapshot), true);
      await markRollbackCheckpoint(root, temporary, revision.contentRevision);
      const finalPath = await resolveProjectPath(root, historyPrefix(revision.contentRevision), { internal: true, createParents: true });
      try { await rename(path.dirname(output), finalPath); }
      catch (error) {
        if (isMissing(error)) throw error;
        const saved = await readSnapshotManifest(root, revision.contentRevision);
        await retainCheckpoint(root, revision.contentRevision);
        return saved;
      }
      return snapshot;
    },
    async dispose() { await rm(path.dirname(output), { recursive: true, force: true }); },
  };
}

async function inBatches<T>(files: readonly T[], visit: (file: T) => Promise<void>) {
  for (let start = 0; start < files.length; start += 64) {
    const results = await Promise.allSettled(files.slice(start, start + 64).map(visit));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}

function verify(file: RevisionFile, bytes: Buffer) {
  if (hashBytes(bytes) !== file.hash) throw new DesignError('snapshot_unavailable', 'Revision member changed while saving history', { path: file.path });
  return bytes;
}

async function member(root: string, file: RevisionFile, designSystemRoot?: string) {
  return readProjectFile(root, file.path, { requireCanonicalRoot: true, expectedSize: file.size, designSystemRoot }, bytes => verify(file, bytes));
}

/** Build the next immutable revision from verified saved files and changed bytes. */
export async function saveDerivedSnapshot(root: string, before: SnapshotRecord, next: RevisionRecord, replacements: ReadonlyMap<string, Buffer>): Promise<void> {
  if (await existingSnapshot(root, next.contentRevision)) {
    await retainCheckpoint(root, next.contentRevision);
    return;
  }
  const oldFiles = await resolveProjectPath(root, historyPrefix(before.contentRevision) + '/files', { internal: true });
  const stage = await staging(root, next);
  try {
    await inBatches(next.files, async file => {
      const edited = replacements.get(file.path);
      await stage.write(file, edited ? verify(file, edited) : await member(oldFiles, file));
    });
    await stage.publish();
  } finally { await stage.dispose(); }
}
