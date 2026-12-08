import { z } from 'zod';
import { DesignError, revisionSchema } from '../contracts/common.js';
import type { Thread } from '../contracts/review.js';
import { historyPrefix, readSnapshotManifest } from '../project/revisions.js';
import { entryStat, resolveProjectPath } from '../project/paths.js';
import { readCheckpointRotations } from '../project/snapshot-retention.js';

const layerRevisions = z.array(z.object({ contentRevision: revisionSchema })).max(16);

export function drawingSnapshotRevisions(extensions: Thread['extensions']): string[] {
  const layers = extensions?.drawingLayerObservations;
  return layers ? layerRevisions.parse(layers).map(layer => layer.contentRevision) : [];
}

export function threadSnapshotRevisions(thread: Thread): string[] {
  const revisions = new Set([thread.observed.contentRevision, ...drawingSnapshotRevisions(thread.extensions)]);
  if (thread.addressed) revisions.add(thread.addressed.contentRevision);
  if (thread.originalCapture) revisions.add(thread.originalCapture.contentRevision);
  return [...revisions];
}

/** Called under the same retention lock which detaches old source revisions. */
export async function reactivateHistory(root: string, thread: Thread): Promise<Thread> {
  const rotated = await readCheckpointRotations(root);
  const retiredSourceRevisions: string[] = [];
  for (const revision of threadSnapshotRevisions(thread)) {
    const manifest = await resolveProjectPath(root, `${historyPrefix(revision)}/manifest.json`, { internal: true });
    if (await entryStat(manifest)) {
      await readSnapshotManifest(root, revision);
    } else if (rotated.has(revision)) {
      retiredSourceRevisions.push(revision);
    } else {
      throw new DesignError('snapshot_unavailable', 'An original revision for this discussion is unavailable');
    }
  }
  return { ...thread, retiredSourceRevisions: retiredSourceRevisions.length ? retiredSourceRevisions : undefined };
}
