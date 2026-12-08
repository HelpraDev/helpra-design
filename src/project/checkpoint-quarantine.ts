import { DesignError } from '../contracts/common.js';
import type { CheckpointDirectoryPort } from './checkpoint-directories.js';
import { isMissing } from './paths.js';
import { verifySnapshotManifest } from './revisions.js';
import { clearCheckpointRotations, isCheckpointRetained, recordCheckpointRotations, assertCheckpointReferences, type RetentionStamp, withCheckpointRemovalLock, withCheckpointRetentionLock,
  type DetachedCheckpoint, type RotationCandidate } from './snapshot-retention.js';

export type CheckpointLock = <T>(action: () => Promise<T>) => Promise<T>;

async function verifyCopy(history: CheckpointDirectoryPort, name: string, identity: DetachedCheckpoint['identity'], revision: string) {
  const bytes = await history.read(name, 'manifest.json', identity, 8 * 1024 * 1024);
  const record = verifySnapshotManifest(JSON.parse(bytes.toString('utf8')), revision);
  await history.verifyFiles(name, identity, record.files);
}

export async function recoverCheckpointQuarantine(root: string, history: CheckpointDirectoryPort, checkpoints: DetachedCheckpoint[],
  lock: CheckpointLock): Promise<{ changed: boolean; isolated: Set<string> }> {
  const isolated = new Set<string>();
  const restored: string[] = [];
  for (const { name, original, identity } of checkpoints) {
    const revision = `sha256:${original}`;
    try {
      // History is immutable. Keep its maintenance lease while checking the
      // copies. A live source lease would force every reader to rescan the project.
      const canonical = await history.identity(original).catch(error => { if (!isMissing(error)) throw error; });
      await verifyCopy(history, name, identity, revision);
      if (canonical) {
        await verifyCopy(history, original, canonical, revision);
        await history.discard(name, identity, remove => lock(async () => {
          const latest = await history.identity(original);
          const slot = await history.identity(name);
          if (latest.dev !== canonical.dev || latest.ino !== canonical.ino || slot.dev !== identity.dev || slot.ino !== identity.ino) {
            throw new DesignError('writer_busy', 'Checkpoint identity changed during quarantine recovery');
          }
          await remove();
        }));
      } else await lock(() => history.restore(name, original, identity));
      await withCheckpointRetentionLock(root, () => clearCheckpointRotations(root, [revision]));
      restored.push(revision);
    } catch {
      // A contradictory slot is evidence. Keep both entries out of this rotation plan.
      isolated.add(history.member(name));
      isolated.add(history.member(original));
    }
  }
  return { changed: restored.length > 0, isolated };
}

export async function rotateCheckpointBatch(root: string, history: CheckpointDirectoryPort, batch: RotationCandidate[], stamp: RetentionStamp,
  lock: CheckpointLock, verifyCurrent: (signal?: AbortSignal) => Promise<void>, external?: () => Promise<string[]>): Promise<void> {
  const staged: { candidate: RotationCandidate; name: string; removalStarted: boolean }[] = [];
  try {
    await lock(async () => {
      const assertReferences = () => assertCheckpointReferences(root, stamp, batch.map(candidate => candidate.revision));
      const protectedExternally = new Set(await external?.());
      if (batch.some(({ revision }) => protectedExternally.has(revision))) throw new DesignError('writer_busy', 'A checkpoint is in use');
      await history.assertBound();
      await verifyCurrent();
      await withCheckpointRetentionLock(root, async () => {
        await assertReferences();
        for (const candidate of batch) {
          if (await isCheckpointRetained(root, candidate.revision)) throw new DesignError('writer_busy', 'A checkpoint is in use');
          staged.push({ candidate, name: await history.detach(candidate.name, candidate.identity), removalStarted: false });
        }
      });
      await verifyCurrent();
      await withCheckpointRetentionLock(root, async () => {
        await assertReferences();
        await recordCheckpointRotations(root, batch);
        for (const entry of staged) entry.name = await history.retire(entry.name, entry.candidate.identity);
      });
    });
    for (const entry of staged) {
      await history.discard(entry.name, entry.candidate.identity, remove => lock(async () => {
        // Keep the source/retention fence through the first unlink only.
        // All ledger I/O and directory walking must precede this witness.
        await withCheckpointRemovalLock(root, async signal => {
          await assertCheckpointReferences(root, stamp, [entry.candidate.revision], signal);
          await verifyCurrent(signal);
          signal.throwIfAborted();
          await remove();
          entry.removalStarted = true;
        }, entry.candidate.revision);
      }));
    }
  } catch (error) {
    const pending = staged.filter(entry => !entry.removalStarted).reverse();
    if (pending.length) await lock(async () => {
      const restored: string[] = [];
      const failures: unknown[] = [];
      for (const { candidate, name } of pending) {
        try {
          await history.restore(name, candidate.name, candidate.identity);
          restored.push(candidate.revision);
        } catch (failure) { failures.push(failure); }
      }
      await withCheckpointRetentionLock(root, () => clearCheckpointRotations(root, restored));
      if (failures.length) throw new AggregateError(failures, 'Some checkpoints could not be restored from quarantine', { cause: error });
    });
    throw error;
  }
}

export async function reclaimRetiredCheckpoint(root: string, history: CheckpointDirectoryPort, checkpoint: DetachedCheckpoint, stamp: RetentionStamp,
  lock: CheckpointLock, verifyCurrent: (signal?: AbortSignal) => Promise<void>): Promise<void> {
  let witnessRejected = false;
  try {
    await history.discard(checkpoint.name, checkpoint.identity, remove => lock(async () => {
      await withCheckpointRemovalLock(root, async signal => {
        try {
          await assertCheckpointReferences(root, stamp, [`sha256:${checkpoint.original}`], signal);
          await verifyCurrent(signal);
          signal.throwIfAborted();
        }
        catch (error) { witnessRejected = true; throw error; }
        await remove();
      }, `sha256:${checkpoint.original}`);
    }));
  } catch (error) {
    // After a restart the old directory may already be partially removed.
    // The recovery path verifies complete copies before restoring them.
    if (witnessRejected) await recoverCheckpointQuarantine(root, history, [checkpoint], lock);
    throw error;
  }
}
