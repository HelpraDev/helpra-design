import { realpath } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { ReviewService } from '../contracts/review.js';
import { acquireSourceLock } from '../project/locks.js';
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
  const reviewRelease = await review.acquireMutationLease(input.workingCopyId, { checkDeadline });
  try {
   const history = await inventoryHistory(registered.rootPath, input.contentRevision, checkDeadline);
   const reviewFiles = await listReviewMembers(registered.rootPath, checkDeadline);
   if (history.members.length + reviewFiles.length + 1 > 60000) throw new DesignError('export_too_large', 'Export contains too many files');
   await admit(history.members, reviewFiles);
   const savedReview = await checkpointReview(registered.rootPath, stage, reviewFiles, history.revisions, registered.projectId, budget, checkDeadline);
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
