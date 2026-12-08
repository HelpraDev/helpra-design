import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { CommentStatusScope } from '../contracts/review.js';
import { acquireSourceLock } from '../project/locks.js';
import { entryStat, resolveProjectPath } from '../project/paths.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { serializeSourceWrite, sourceJournalPath } from '../project/transactions.js';
import type { CreationOptions } from './creation-topology.js';

export function withCommentScopeLease<T>(root: string, run: () => Promise<T>): Promise<T> {
  // Source changes acquire this lease before the review lease. Keep that order
  // and hold both until the thread write is committed.
  return serializeSourceWrite(root, async () => {
    const release = await acquireSourceLock(root);
    try {
      const journal = await resolveProjectPath(root, sourceJournalPath, { internal: true });
      if (await entryStat(journal)) throw new DesignError('source_conflict', 'Source has a pending transaction');
      return await run();
    } finally { await release(); }
  });
}

export async function verifyCommentScope(workspace: WorkspaceService, workingCopyId: string, scope: CommentStatusScope,
  artboardId: string, options: CreationOptions): Promise<void> {
  const published = await options.currentProject?.(workingCopyId);
  const reader = await workspace.openSnapshot(workingCopyId, published?.contentRevision, {
    readOnly: true, requireSaved: options.requireCurrentSavedSnapshot,
  });
  const currentRevision = reader.record.contentRevision;
  if (currentRevision !== scope.expectedRevision) {
    throw new DesignError('source_conflict', 'Project source changed before resolving the discussion', { currentRevision });
  }
  const { topology } = await readSnapshotTopology(reader);
  const board = topology.artboards.find(({ value }) => value.id === artboardId)?.value;
  const page = board && topology.pages.find(({ value }) => value.id === board.pageId)?.value;
  if (!page || ('pageId' in scope ? page.id !== scope.pageId : page.canvasId !== scope.canvasId)) {
    throw new DesignError('source_conflict', 'The discussion artboard is outside the selected page or canvas');
  }
}
