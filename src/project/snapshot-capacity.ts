import { lstat, opendir, stat, statfs } from 'node:fs/promises';
import type { StatsFs } from 'node:fs';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import type { RevisionRecord, SnapshotRecord, WorkspaceService } from '../contracts/project.js';
import { assertExportCapacity, roundedAllocation } from '../source-export/capacity.js';
import { withCheckpointDirectories, type CheckpointDirectoryPort, type DirectoryIdentity } from './checkpoint-directories.js';
import { MaintenanceBudget } from '../shared/maintenance-budget.js';
import { tryAcquireFileLease } from './file-lease.js';
import { acquireSourceLock } from './locks.js';
import { isMissing, resolveProjectPath } from './paths.js';
import { AUTOMATIC_CHECKPOINT_WINDOW, checkpointInventory } from './snapshot-retention.js';
import { reclaimRetiredCheckpoint, recoverCheckpointQuarantine, rotateCheckpointBatch, type CheckpointLock } from './checkpoint-quarantine.js';

const MAX_PROJECT_HISTORY_BYTES = 450 * 1024 * 1024;
const PROJECT_FREE_BYTES = 64 * 1024 * 1024;
const PROJECT_FREE_INODES = 256;
const MAX_HISTORY_ENTRIES = 50_000;

export class AutomaticSnapshotCapacityError extends DesignError {
 constructor(message: string, options?: ErrorOptions) { super('export_storage_busy', message); this.cause = options?.cause; }
}

export async function tryAutomaticSnapshot(workspace: Pick<WorkspaceService, 'ensureSnapshot'>, workingCopyId: string,
 contentRevision: string, ioConcurrency?: number, deferRotation = false): Promise<SnapshotRecord | undefined> {
 try {
  return await workspace.ensureSnapshot(workingCopyId, contentRevision, { automatic: true, ioConcurrency, deferRotation, boundedAdmission: !deferRotation });
 } catch (error) {
  if (error instanceof CheckpointRotationDeferred) return undefined;
  if (!(error instanceof AutomaticSnapshotCapacityError) &&
    !(error instanceof DesignError && ['writer_busy', 'export_storage_busy'].includes(error.code)) &&
    !(error instanceof Error && 'code' in error && ['ENOSPC', 'EDQUOT'].includes(String(error.code)))) throw error;
  console.warn('Automatic checkpoint skipped', { workingCopyId, contentRevision, code: error.code, reason: error.message, ...(error.cause ? { cause: error.cause } : {}) });
  return undefined;
 }
}

export class CheckpointRotationDeferred extends AutomaticSnapshotCapacityError {}

export interface SnapshotSpaceReserve {
 updaterReserveBytes: number;
 safetyFloorBytes: number;
 safetyInodes: number;
}

function snapshotAllocation(revision: RevisionRecord, blockSize: number, checkDeadline: () => void) {
 const directories = new Set<string>();
 let bytes = 0;
 for (const file of revision.files) {
  checkDeadline();
  bytes += roundedAllocation(file.size, blockSize);
  for (let parent = path.posix.dirname(file.path); parent !== '.'; parent = path.posix.dirname(parent)) directories.add(parent);
 }
 const metadata = Buffer.byteLength(JSON.stringify({ ...revision, available: true }, null, 2)) + 1;
 // The staging tree also needs directory entries, a manifest and atomic-write metadata.
 bytes += roundedAllocation(metadata, blockSize) + (directories.size + 6) * blockSize + revision.files.length * 512;
 return { bytes, inodes: revision.files.length + directories.size + 7 };
}

export function assertSnapshotVolume(revision: RevisionRecord, volume: StatsFs,
 reserve: SnapshotSpaceReserve, checkDeadline: () => void, quotaBytes = Number.MAX_SAFE_INTEGER, usedBytes = 0): void {
 const { bytes, inodes } = snapshotAllocation(revision, volume.bsize, checkDeadline);
 assertExportCapacity({ quotaBytes, usedBytes, additionalBytes: bytes, additionalInodes: inodes,
  reservedBytes: 0, reservedInodes: 0, availableBytes: volume.bavail * volume.bsize,
  availableInodes: volume.files > 0 ? volume.ffree : Number.MAX_SAFE_INTEGER, ...reserve });
}

interface HistoryUsage { bytes: number; entries: number }

async function historyUsage(target: string, budget: HistoryUsage, background?: MaintenanceBudget): Promise<HistoryUsage> {
 const usage = { bytes: 0, entries: 0 };
 const visit = async (filename: string) => {
  await background?.checkpoint();
  const item = await lstat(filename);
  usage.bytes += Math.max(item.blocks * 512 || 0, item.size);
  if (++usage.entries > budget.entries || usage.bytes > budget.bytes || !Number.isSafeInteger(usage.bytes)) {
   throw new AutomaticSnapshotCapacityError('Project history exceeds the capacity for automatic checkpoints');
  }
  if (item.isDirectory()) {
   for await (const entry of await opendir(filename)) await visit(path.join(filename, entry.name));
  } else if (!item.isFile()) throw new DesignError('export_storage_busy', 'Project history contains an unsafe entry');
 };
 await visit(target);
 return usage;
}

const reserve = { updaterReserveBytes: 0, safetyFloorBytes: PROJECT_FREE_BYTES, safetyInodes: PROJECT_FREE_INODES };
const readCheckpointEntries = 1024;
const readCheckpointBytes = 16 * 1024 * 1024;

/** A cold read may save a small checkpoint after a bounded, non-destructive preflight. */
export async function admitReadCheckpoint(root: string, revision: RevisionRecord): Promise<void> {
 if (revision.files.length >= readCheckpointEntries) throw new CheckpointRotationDeferred('Checkpoint exceeds the cold-read admission budget');
 const volume = await statfs(root);
 const estimate = snapshotAllocation(revision, volume.bsize, () => {});
 if (estimate.bytes > readCheckpointBytes || estimate.inodes > readCheckpointEntries) {
  throw new CheckpointRotationDeferred('Checkpoint exceeds the cold-read admission budget');
 }
 const history = await resolveProjectPath(root, '.system/history', { internal: true });
 try {
  const usage = await historyUsage(history, { bytes: MAX_PROJECT_HISTORY_BYTES - estimate.bytes, entries: readCheckpointEntries });
  let checkpoints = 0;
  for await (const entry of await opendir(history)) {
   if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && ++checkpoints >= AUTOMATIC_CHECKPOINT_WINDOW) {
    throw new CheckpointRotationDeferred('Checkpoint requires background window rotation');
   }
  }
  assertSnapshotVolume(revision, volume, reserve, () => {}, MAX_PROJECT_HISTORY_BYTES, usage.bytes);
 } catch (error) {
  if (isMissing(error)) {
   assertSnapshotVolume(revision, volume, reserve, () => {}, MAX_PROJECT_HISTORY_BYTES, 0);
   return;
  }
  if (error instanceof DesignError && error.code === 'export_storage_busy') {
   throw new CheckpointRotationDeferred('Checkpoint requires background storage admission');
  }
  throw error;
 }
}

interface MaintenanceRequest {
 root: string;
 identity: DirectoryIdentity;
 currentRevision: string;
 incoming?: RevisionRecord;
 external?: () => Promise<string[]>;
 lockSourceForBatch?: <T>(action: () => Promise<T>) => Promise<T>;
 verifyCurrent: (signal?: AbortSignal) => Promise<void>;
}

const maintenanceByRoot = new Map<string, Promise<void>>();

export async function maintainCheckpointHistory(request: MaintenanceRequest): Promise<void> {
 const previous = maintenanceByRoot.get(request.root);
 const run = (previous ?? Promise.resolve()).catch(() => {}).then(() => runMaintenance(request));
 maintenanceByRoot.set(request.root, run);
 try { await run; }
 finally { if (maintenanceByRoot.get(request.root) === run) maintenanceByRoot.delete(request.root); }
}

function withMaintenanceHistory<T>(root: string, identity: DirectoryIdentity, work: (history: CheckpointDirectoryPort) => Promise<T>) {
 return withCheckpointDirectories(root, identity, async history => {
  const filename = await resolveProjectPath(root, '.system/local/checkpoint-maintenance.lease', { internal: true, createParents: true });
  const release = await tryAcquireFileLease(filename);
  if (!release) throw new DesignError('writer_busy', 'Checkpoint maintenance is already running');
  try { await history.assertBound(); return await work(history); } finally { release(); }
 });
}

/** Plan and reclaim outside the short writer leases needed to detach a batch. */
async function runMaintenance({ root, identity, currentRevision, incoming, external, lockSourceForBatch, verifyCurrent }: MaintenanceRequest): Promise<void> {
 try {
  const volume = incoming ? await statfs(root) : undefined;
  const estimate = incoming && volume ? snapshotAllocation(incoming, volume.bsize, () => {}) : { bytes: 0, inodes: 0 };
  let used = 0;
  let denied: AutomaticSnapshotCapacityError | undefined;
  await withMaintenanceHistory(root, identity, async history => {
   const lock: CheckpointLock = lockSourceForBatch ?? (async action => {
    const release = await acquireSourceLock(root);
    try { return await action(); } finally { await release(); }
   });
   const inventoryFor = () => checkpointInventory(root, history, currentRevision, MAX_HISTORY_ENTRIES, external);
   let inventory = await inventoryFor();
   const recovery = inventory.detached.length
    ? await recoverCheckpointQuarantine(root, history, inventory.detached, lock)
    : { changed: false, isolated: new Set<string>() };
   if (recovery.changed) inventory = await inventoryFor();
   const candidates = inventory.candidates.filter(candidate => !recovery.isolated.has(candidate.directory));
   const disk = await stat(history.path);
   const budget = { bytes: MAX_PROJECT_HISTORY_BYTES - estimate.bytes - Math.max(disk.blocks * 512 || 0, disk.size), entries: MAX_HISTORY_ENTRIES - estimate.inodes - 1 };
   const background = new MaintenanceBudget();
   const charge = async (target: string) => {
    const usage = await historyUsage(target, budget, background);
    budget.bytes -= usage.bytes;
    budget.entries -= usage.entries;
    return usage;
   };
   let keepFrom = candidates.length;
   const keepUsage = new Map<string, HistoryUsage>();
   try {
    for (const item of new Set([...inventory.protectedPaths, ...recovery.isolated])) {
     try { await charge(item); }
     catch (error) {
      if (!recovery.isolated.has(item)) throw error;
      if (!isMissing(error)) throw new AutomaticSnapshotCapacityError('Isolated history cannot be safely measured');
     }
    }
    if (budget.bytes < 0 || budget.entries < 0) throw new AutomaticSnapshotCapacityError('Protected history exceeds the project checkpoint budget');
   } catch (error) {
    if (!(error instanceof AutomaticSnapshotCapacityError)) throw error;
    denied = error;
   }
   if (!denied) {
    const first = Math.max(0, candidates.length - AUTOMATIC_CHECKPOINT_WINDOW + 1);
    for (const candidate of candidates.slice(first).reverse()) {
     try { keepUsage.set(candidate.revision, await charge(candidate.directory)); }
     catch (error) {
      if (!(error instanceof AutomaticSnapshotCapacityError)) throw error;
      break;
     }
     keepFrom--;
    }
   }
   for (const checkpoint of inventory.retired) {
    await reclaimRetiredCheckpoint(root, history, checkpoint, inventory.stamp, lock, verifyCurrent);
   }
   const detachAndReclaim = async (evict: typeof candidates) => {
    for (let start = 0; start < evict.length; start += 4) {
     await rotateCheckpointBatch(root, history, evict.slice(start, start + 4), inventory.stamp, lock, verifyCurrent, external);
    }
   };
   await detachAndReclaim(candidates.slice(0, keepFrom));
   if (incoming && !denied && keepUsage.size) {
    const reclaimed = await statfs(root);
    const spaceNeeded = PROJECT_FREE_BYTES + estimate.bytes - reclaimed.bavail * reclaimed.bsize;
    const inodesNeeded = reclaimed.files > 0 ? PROJECT_FREE_INODES + estimate.inodes - reclaimed.ffree : 0;
    if (spaceNeeded > 0 || inodesNeeded > 0) {
     let bytes = 0, entries = 0;
     const additional = [];
     for (const candidate of candidates.slice(keepFrom)) {
      const usage = keepUsage.get(candidate.revision);
      if (!usage) break;
      bytes += usage.bytes;
      entries += usage.entries;
      additional.push(candidate);
      if (bytes >= spaceNeeded && entries >= inodesNeeded) break;
     }
     await detachAndReclaim(additional);
     budget.bytes += bytes;
     budget.entries += entries;
    }
   }
   used = MAX_PROJECT_HISTORY_BYTES - estimate.bytes - budget.bytes;
  });
  if (incoming) {
   if (denied) throw denied;
   // The free-space and inode observations must include completed reclamation.
   assertSnapshotVolume(incoming, await statfs(root), reserve, () => {}, MAX_PROJECT_HISTORY_BYTES, used);
  }
 } catch (error) {
  if (error instanceof AutomaticSnapshotCapacityError) throw error;
  if (error instanceof DesignError && error.code === 'writer_busy') throw error;
  if (error instanceof DesignError && error.code === 'export_storage_busy') throw new AutomaticSnapshotCapacityError(error.message);
  throw new AutomaticSnapshotCapacityError('Project checkpoint capacity could not be verified', { cause: error });
 }
}
