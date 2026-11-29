import type { DomNode } from "../contracts/render.js";
import type { Anchor, Thread } from "../contracts/review.js";
import type { Comments } from "./models.js";

export function nodeAnchor(projectId: string, artboardId: string, node: DomNode): Anchor {
  const location = { projectId, artboardId, hints: { text: node.text }, rect: node.rect };
  return node.nodeId ? { ...location, kind: "node", nodeId: node.nodeId,
    ...(node.instanceId ? { instanceId: node.instanceId } : {}) } : { ...location, kind: "region" };
}

export type CommentEntry = Comments["threads"][number];

export function optimisticCommentEntry(thread: Thread): CommentEntry {
  return {
    thread,
    anchorStatus: {
      status: "exact",
      anchor: thread.target,
      renderId: thread.observed.renderId,
      ...(thread.target.rect ? { rect: thread.target.rect } : {}),
    },
  };
}

export function applyOptimisticThread(
  previous: Comments | null,
  updated: Thread,
  workingCopyId: string,
  revision: string,
): Comments | null {
  const matchesCurrentRevision = updated.observed.contentRevision === revision;
  if (
    !previous ||
    previous.workingCopyId !== workingCopyId ||
    previous.contentRevision !== revision
  ) {
    if (!matchesCurrentRevision) return previous;
    return {
      projectId: updated.projectId,
      workingCopyId,
      contentRevision: revision,
      threads: [optimisticCommentEntry(updated)],
      coverage: { complete: false, known: 1, unknown: 0, warnings: [] },
      warnings: [],
    };
  }
  let found = false;
  const threads = previous.threads.map((item) => {
    if (item.thread.id !== updated.id) return item;
    found = true;
    return item.thread.threadVersion < updated.threadVersion ||
      (item.thread.threadVersion === updated.threadVersion && item.thread.originalCapturePending && updated.originalCapture)
      ? { ...item, thread: updated }
      : item;
  });
  if (found) return { ...previous, threads };
  if (!matchesCurrentRevision) return previous;
  return {
    ...previous,
    threads: [...threads, optimisticCommentEntry(updated)],
  };
}

export function mergeCommentsSnapshot(
  previous: Comments | null,
  next: Comments,
  optimisticIds: ReadonlySet<string>,
): Comments {
  const sameScope =
    previous?.workingCopyId === next.workingCopyId &&
    previous.contentRevision === next.contentRevision;
  if (!sameScope || !previous) return next;
  const previousById = new Map(
    previous.threads.map((item) => [item.thread.id, item]),
  );
  const seen = new Set<string>();
  const threads = next.threads.map((item) => {
    seen.add(item.thread.id);
    const existing = previousById.get(item.thread.id);
    return existing && (existing.thread.threadVersion > item.thread.threadVersion ||
      (existing.thread.threadVersion === item.thread.threadVersion && existing.thread.originalCapture && item.thread.originalCapturePending))
      ? { ...item, thread: existing.thread }
      : item;
  });
  for (const item of previous.threads) {
    if (optimisticIds.has(item.thread.id) && !seen.has(item.thread.id))
      threads.push(item);
  }
  return { ...next, threads };
}
