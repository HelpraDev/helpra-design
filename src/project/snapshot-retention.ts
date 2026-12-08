import { lstat, opendir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { DesignError, revisionSchema } from '../contracts/common.js';
import { acquireSourceLock } from './locks.js';
import { atomicProjectWrite, entryStat, isMissing, jsonText, readProjectFile, resolveProjectPath } from './paths.js';
import { activeReviewRevisions, activeThreadRevisions } from './snapshot-review-retention.js';
import { readSnapshotManifest, verifySnapshotManifest } from './revisions.js';
import { sourceCheckpointRevisions } from './source-history-references.js';
import { snapshotIsInUse } from './snapshot-read-scope.js';
import type { CheckpointDirectoryPort, DirectoryIdentity } from './checkpoint-directories.js';

export const SNAPSHOT_HISTORY_PATH = '.system/history';
export const checkpointRotationsPath = '.system/review/checkpoint-rotations.json';
export const checkpointRotationsSchema = z.array(revisionSchema);
export const AUTOMATIC_CHECKPOINT_WINDOW = 20;
export const SNAPSHOT_LEASE_MS = 15 * 60 * 1000;
const metadataRoot = '.system/local';
const markerName = 'automatic-checkpoint.json';
export const rollbackCheckpointMarker = 'rollback-checkpoint.json';
const historyLock = `${metadataRoot}/checkpoint-retention.lock`;
const queues = new Map<string, Promise<unknown>>();

const revisionName = (revision: string) => revisionSchema.parse(revision).slice(7);
const snapshotPath = (revision: string) => `${SNAPSHOT_HISTORY_PATH}/${revisionName(revision)}`;
const pinPath = (revision: string) => `${metadataRoot}/checkpoint-pins/${revisionName(revision)}`;
const leasePath = (revision: string) => `${metadataRoot}/checkpoint-leases/${revisionName(revision)}`;
const internal = { internal: true } as const;

const finalWitnessMs = 5_000;
const removalWitnesses = new Map<string, { controller: AbortController; revision?: string }>();

export function withCheckpointRetentionLock<T>(root: string, action: () => Promise<T>, signal?: AbortSignal, revisions?: readonly string[]): Promise<T> {
  const witness = removalWitnesses.get(root);
  if (witness && (!revisions || !witness.revision || revisions.includes(witness.revision))) witness.controller.abort(new DesignError('writer_busy', 'Checkpoint removal yielded to a retention writer'));
  return queueRetention(root, action, signal);
}

/** Foreground writers may interrupt the last source check, up to the first unlink. */
export async function withCheckpointRemovalLock<T>(root: string, action: (signal: AbortSignal) => Promise<T>, revision?: string): Promise<T> {
  const controller = new AbortController();
  removalWitnesses.set(root, { controller, revision });
  try {
    return await queueRetention(root, () => action(AbortSignal.any([controller.signal, AbortSignal.timeout(finalWitnessMs)])), controller.signal);
  }
  finally { if (removalWitnesses.get(root)?.controller === controller) removalWitnesses.delete(root); }
}

async function queueRetention<T>(root: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const pending = (queues.get(root) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    signal?.throwIfAborted();
    const release = await acquireSourceLock(root, historyLock).catch(async error => {
      if (!(error instanceof DesignError) || error.code !== 'writer_busy') throw error;
      for (let attempt = 0; attempt < 50; attempt++) {
        await delay(100, undefined, { signal });
        try { return await acquireSourceLock(root, historyLock); }
        catch (busy) { if (!(busy instanceof DesignError) || busy.code !== 'writer_busy') throw busy; }
      }
      throw error;
    });
    try { signal?.throwIfAborted(); return await action(); }
    finally { await release(); }
  });
  queues.set(root, pending);
  try { return await pending; }
  finally { if (queues.get(root) === pending) queues.delete(root); }
}

/** Written into staging, alongside the immutable source manifest. */
export async function markAutomaticCheckpoint(root: string, staging: string, contentRevision: string): Promise<void> {
  await atomicProjectWrite(root, `${staging}/${markerName}`, jsonText({ automatic: true, contentRevision }), true);
}

export async function markRollbackCheckpoint(root: string, staging: string, contentRevision: string): Promise<void> {
  await atomicProjectWrite(root, `${staging}/${rollbackCheckpointMarker}`, jsonText({ contentRevision }), true);
}

export async function retainCheckpoint(root: string, revision: string): Promise<void> {
  await withCheckpointRetentionLock(root, async () => {
    await readSnapshotManifest(root, revision);
    if (!await entryStat(await resolveProjectPath(root, pinPath(revision), internal))) {
      await atomicProjectWrite(root, pinPath(revision), '', true);
    }
    if (!await entryStat(await resolveProjectPath(root, `${snapshotPath(revision)}/${rollbackCheckpointMarker}`, internal))) {
      await markRollbackCheckpoint(root, snapshotPath(revision), revision);
    }
  }, undefined, [revision]);
}

async function leaseUntil(root: string, revision: string): Promise<number> {
  try {
    return await readProjectFile(root, leasePath(revision), { ...internal, maxBytes: 64 },
      bytes => z.number().int().nonnegative().parse(JSON.parse(bytes.toString('utf8'))));
  } catch (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
}


export function checkpointStorageUnavailable(error: unknown): boolean {
  return error instanceof Error && 'code' in error && ['ENOSPC', 'EDQUOT', 'EROFS'].includes(String(error.code));
}

/** A durable cursor may be issued only after its deadline is protected. */
export async function leaseCheckpoints(root: string, revisions: readonly string[], requireSaved = true, deadline?: number, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const saved = (revision: string) => resolveProjectPath(root, `${snapshotPath(revision)}/manifest.json`, internal).then(entryStat);
  if (!requireSaved) {
    revisions = (await Promise.all(revisions.map(async revision => await saved(revision) ? revision : undefined)))
      .filter(revision => revision !== undefined);
  }
  if (!revisions.length) return false;
  try {
    const minimum = deadline ?? Date.now() + SNAPSHOT_LEASE_MS / 2;
    // A sufficient durable lease already excludes rotation. Reading it does not
    // publish a reference and must not cancel a concurrent removal witness.
    let covered = true;
    for (const revision of revisions) {
      signal?.throwIfAborted();
      if (await leaseUntil(root, revision) < minimum || !await saved(revision)) { covered = false; break; }
    }
    if (covered) return true;
    return await withCheckpointRetentionLock(root, async () => {
      const now = Date.now();
      const expires = deadline ?? now + SNAPSHOT_LEASE_MS;
      const required = deadline ?? now + SNAPSHOT_LEASE_MS / 2;
      for (const revision of revisions) {
        signal?.throwIfAborted();
        if (!await saved(revision)) {
          if (requireSaved) throw new DesignError('snapshot_unavailable', 'The project checkpoint is no longer available');
          return false;
        }
        if (await leaseUntil(root, revision) < required) await atomicProjectWrite(root, leasePath(revision), jsonText(expires), true);
      }
      return true;
    }, signal, revisions);
  } catch (error) {
    if (checkpointStorageUnavailable(error)) return false;
    throw error;
  }
}

export interface RotationCandidate { revision: string; name: string; directory: string; createdAt: number; identity: DirectoryIdentity }
interface RetiredCheckpoint { name: string; identity: DirectoryIdentity }
export interface DetachedCheckpoint extends RetiredCheckpoint { original: string }
const snapshotName = /^[a-f0-9]{64}$/;
const retiredName = /^pending-retired-(?:([a-f0-9]{64})-)?[a-f0-9-]{36}$/;
const detachedName = /^pending-detached-([a-f0-9]{64})-[a-f0-9-]{36}$/;
const workflowStatePaths = ['.system/review/threads', '.system/review/artboard-approvals.json',
  '.system/local/receipts', '.system/local/source-journal.json', '.system/local/source-view',
  '.system/local/workflow.sqlite', '.system/local/workflow.sqlite-wal'];

async function retentionStateStamp(root: string) {
  const [threads, ...workflow] = await Promise.all(workflowStatePaths.map(async filename => {
    const stat = await lstat(await resolveProjectPath(root, filename, internal), { bigint: true }).catch(error => { if (!isMissing(error)) throw error; });
    return stat && [String(stat.dev), String(stat.ino), String(stat.mtimeNs), String(stat.ctimeNs)];
  }));
  return { threads: JSON.stringify(threads ?? null), workflow: JSON.stringify(workflow) };
}

export type RetentionStamp = Awaited<ReturnType<typeof retentionStateStamp>>;

/** Called with the cross-process retention lock held. Atomic rewrites of other
 * threads advance the directory timestamp without protecting these candidates. */
export async function assertCheckpointReferences(root: string, stamp: RetentionStamp, revisions: readonly string[], signal?: AbortSignal) {
  const current = await retentionStateStamp(root);
  if (current.workflow !== stamp.workflow) throw new DesignError('writer_busy', 'Checkpoint references changed during maintenance');
  if (current.threads !== stamp.threads) {
    const protectedRevisions = await activeThreadRevisions(root, signal);
    if (revisions.some(revision => protectedRevisions.has(revision))) throw new DesignError('writer_busy', 'A review thread needs this checkpoint');
  }
  for (const revision of revisions) {
    if (await isCheckpointRetained(root, revision)) throw new DesignError('writer_busy', 'A checkpoint is in use');
  }
}

export async function isCheckpointRetained(root: string, revision: string): Promise<boolean> {
  return snapshotIsInUse(root, revision) || Boolean(await entryStat(await resolveProjectPath(root, pinPath(revision), internal))) ||
    await leaseUntil(root, revision) > Date.now();
}

async function compatibleProvenance(history: CheckpointDirectoryPort, entry: RotationCandidate) {
  const read = (name: string) => history.read(entry.name, name, entry.identity, 1024).catch(error => {
    if (!isMissing(error)) throw error;
  });
  if (await read(rollbackCheckpointMarker)) return false;
  const marker = await read(markerName);
  if (!marker) return true; // Old projects did not write a provenance marker.
  const value = z.object({ automatic: z.literal(true), contentRevision: revisionSchema }).parse(JSON.parse(marker.toString('utf8')));
  return value.contentRevision === entry.revision;
}

export async function checkpointInventory(root: string, history: CheckpointDirectoryPort, currentRevision: string, maximumEntries: number,
  external?: () => Promise<string[]>) {
  const stamp = await retentionStateStamp(root);
  const protectedRevisions = await activeReviewRevisions(root, external);
  for (const revision of await sourceCheckpointRevisions(root)) protectedRevisions.add(revision);
  const rotations = await readCheckpointRotations(root);
  protectedRevisions.add(currentRevision);
  const candidates: RotationCandidate[] = [];
  const protectedPaths: string[] = [];
  const retired: DetachedCheckpoint[] = [];
  const detached: DetachedCheckpoint[] = [];
  let entries = 0;
  for await (const entry of await opendir(history.path)) {
    if (++entries > maximumEntries) throw new DesignError('export_storage_busy', 'Project history has too many entries to rotate safely');
    const directory = history.member(entry.name);
    const original = entry.isDirectory() ? detachedName.exec(entry.name)?.[1] : undefined;
    if (original) {
      try {
        const identity = await history.identity(entry.name);
        detached.push({ name: entry.name, original, identity });
      } catch { /* Quarantine of unknown provenance stays protected. */ }
      protectedPaths.push(directory);
      continue;
    }
    const quarantine = entry.isDirectory() && retiredName.exec(entry.name);
    if (quarantine) {
      const identity = await history.identity(entry.name);
      try {
        const value: unknown = JSON.parse((await history.read(entry.name, 'manifest.json', identity, 8 * 1024 * 1024)).toString('utf8'));
        const revision = z.object({ contentRevision: revisionSchema }).parse(value).contentRevision;
        if (!rotations.has(revision) || quarantine[1] && revision !== `sha256:${quarantine[1]}`) throw new Error('Detached snapshot has no rotation record');
        verifySnapshotManifest(value, revision);
        const original = revisionName(revision);
        const hasCanonical = await lstat(history.member(original)).then(() => true, error => {
          if (!isMissing(error)) throw error;
          return false;
        });
        if (hasCanonical || protectedRevisions.has(revision) || await isCheckpointRetained(root, revision)) {
          detached.push({ name: entry.name, original, identity });
          protectedPaths.push(directory);
        } else retired.push({ name: entry.name, original, identity });
        continue;
      } catch { protectedPaths.push(directory); continue; }
    }
    if (!entry.isDirectory() || !snapshotName.test(entry.name)) {
      protectedPaths.push(directory);
      continue;
    }
    const revision = `sha256:${entry.name}`;
    if (protectedRevisions.has(revision) || await isCheckpointRetained(root, revision)) {
      protectedPaths.push(directory);
      continue;
    }
    try {
      const identity = await history.identity(entry.name);
      const manifest = await history.read(entry.name, 'manifest.json', identity, 8 * 1024 * 1024);
      const saved = verifySnapshotManifest(JSON.parse(manifest.toString('utf8')), revision);
      const candidate = { revision, directory, name: entry.name, createdAt: Date.parse(saved.createdAt), identity };
      if (Number.isFinite(candidate.createdAt) && await compatibleProvenance(history, candidate)) {
        candidates.push(candidate);
        continue;
      }
    } catch { /* Unknown or unsafe entries stay protected. */ }
    protectedPaths.push(directory);
  }
  candidates.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  return { candidates, protectedPaths, retired, detached, stamp };
}

export async function readCheckpointRotations(root: string): Promise<Set<string>> {
  const revisions = await readProjectFile(root, checkpointRotationsPath, { ...internal, maxBytes: 16 * 1024 * 1024 },
    bytes => checkpointRotationsSchema.parse(JSON.parse(bytes.toString('utf8')))).catch(error => {
      if (isMissing(error)) return [];
      throw error;
    });
  return new Set(revisions);
}

export async function recordCheckpointRotations(root: string, candidates: readonly Pick<RotationCandidate, 'revision'>[]): Promise<void> {
  const revisions = await readCheckpointRotations(root);
  const added = candidates.map(candidate => candidate.revision).filter(revision => !revisions.has(revision));
  for (const revision of added) revisions.add(revision);
  if (added.length) await atomicProjectWrite(root, checkpointRotationsPath, jsonText([...revisions].sort()), true);
}

export async function clearCheckpointRotations(root: string, restored: readonly string[]): Promise<void> {
  if (!restored.length) return;
  const revisions = await readCheckpointRotations(root);
  const before = revisions.size;
  for (const revision of restored) revisions.delete(revision);
  if (revisions.size !== before) await atomicProjectWrite(root, checkpointRotationsPath, jsonText([...revisions].sort()), true);
}
