import { realpath } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { hasLocalWorkflow, localWorkflowArchive } from '../project/workflow/local-store.js';
import type { ReviewService } from '../contracts/review.js';
import { acquireSourceLock } from '../project/locks.js';
import { leaseCheckpoints } from '../project/snapshot-retention.js';
import { inventoryHistory } from './history.js';
import { checkpointReview, listReviewMembers, type ReviewFile } from './review-checkpoint.js';
import type { ExportInventoryMember } from './inventory.types.js';
import type { ExportWriteBudget } from './capacity.js';

export interface SourceCheckpoint {
 schemaVersion: 1;
 workingCopyId: string;
 projectId: string;
 contentRevision: string;
 reviewSnapshotDigest: string;
 threadVersions: { id: string; version: number }[];
 historyRevisions: string[];
 members: ExportInventoryMember[];
}

/** Persist the inventory before releasing source → review locks. */
export async function createSourceCheckpoint(
 workspace: WorkspaceService,
 review: Pick<ReviewService, 'acquireMutationLease'>,
 input: { workingCopyId: string; contentRevision: string },
 stage: string,
 admit: (history: readonly ExportInventoryMember[], reviewFiles: readonly ReviewFile[]) => Promise<void>,
 budget: ExportWriteBudget,
 persist: (checkpoint: SourceCheckpoint) => Promise<void>,
 checkDeadline: () => void = () => {},
 beforeSnapshot: (root: string) => Promise<void> = async () => {},
): Promise<SourceCheckpoint> {
 checkDeadline();
 const registered = (await workspace.listWorkingCopies()).find(item => item.workingCopyId === input.workingCopyId);
 if (!registered || await realpath(registered.rootPath) !== registered.rootPath) throw new DesignError('snapshot_unavailable', 'Working copy is unavailable');
 const sourceRelease = await acquireSourceLock(registered.rootPath);
 try {
  await beforeSnapshot(registered.rootPath);
  await workspace.ensureSnapshot(input.workingCopyId, input.contentRevision);
  checkDeadline();
  const workflow = workspace.workflowView?.();
  const source = workflow || await hasLocalWorkflow(registered.rootPath)
   ? await readSnapshotTopology(await workspace.openSnapshot(input.workingCopyId, input.contentRevision, { requireSaved: true })) : undefined;
  const projected = source && (workflow
   ? await workflow.archiveMembers(input.workingCopyId, registered.rootPath, input.contentRevision, source.topology)
   : await localWorkflowArchive({ root: registered.rootPath, topology: source.topology, contentRevision: input.contentRevision }));
  const reviewRelease = await review.acquireMutationLease(input.workingCopyId, { checkDeadline });
  try {
   const history = await inventoryHistory(registered.rootPath, input.contentRevision, checkDeadline);
   if (!await leaseCheckpoints(registered.rootPath, history.revisions)) {
    throw new DesignError('export_storage_busy', 'Snapshot protection could not be saved for the export');
   }
   const original = await listReviewMembers(registered.rootPath, checkDeadline);
   const reviewFiles = projected?.size ? [...original.filter(row => !projected.has(row.relative)),
    ...[...projected].map(([relative, projection]) => ({ relative, size: projection.length, projection }))].sort((a, b) => a.relative.localeCompare(b.relative)) : original;
   if (history.members.length + reviewFiles.length + 1 > 60000) throw new DesignError('export_too_large', 'Export contains too many files');
   if (reviewFiles.some(row => row.size > 64 * 1024 * 1024)) throw new DesignError('export_too_large', 'Review member exceeds the file limit');
   await admit(history.members, reviewFiles);
   const savedReview = await checkpointReview(registered.rootPath, stage, reviewFiles, history.revisions, registered.projectId, budget, checkDeadline, original);
   const checkpoint: SourceCheckpoint = {
    schemaVersion: 1, workingCopyId: input.workingCopyId, contentRevision: input.contentRevision, projectId: registered.projectId,
    reviewSnapshotDigest: savedReview.digest, threadVersions: savedReview.threads,
    historyRevisions: history.revisions, members: [...history.members, ...savedReview.members],
   };
   await persist(checkpoint);
   return checkpoint;
  } finally { await reviewRelease(); }
 } finally { await sourceRelease(); }
}
