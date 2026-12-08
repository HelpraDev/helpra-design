import type { DomNode, PreviewMode } from "../contracts/render.js";
import type { Anchor, Thread } from "../contracts/review.js";
import type { CommentSnapshot } from "./commentListReads.js";
import type { Comments } from "./models.js";
import { changeResolvedCount, type ResolvedCommentCount } from "./resolvedCommentCount.js";

export function nodeAnchor(projectId: string, artboardId: string, node: DomNode): Anchor {
  const location = { projectId, artboardId, hints: { text: node.text }, rect: node.rect };
  return node.nodeId ? { ...location, kind: "node", nodeId: node.nodeId,
    ...(node.instanceId ? { instanceId: node.instanceId } : {}) } : { ...location, kind: "region" };
}

export type CommentEntry = Comments["threads"][number];

function prefersThreadVersion(current: Thread, incoming: Thread, preferCurrentOnTie = false): boolean {
  return current.threadVersion > incoming.threadVersion ||
    (current.threadVersion === incoming.threadVersion &&
      (preferCurrentOnTie || Boolean(current.originalCapture && incoming.originalCapturePending)));
}

export function withConfirmedThread(entry: CommentEntry, versions: CommentSnapshot["threadVersions"]): CommentEntry {
  const thread = versions?.get(entry.thread.id);
  return thread && prefersThreadVersion(thread, entry.thread) ? { ...entry, thread } : entry;
}

export function rememberCommentVersions(snapshot: CommentSnapshot, threads: Iterable<Thread>): CommentSnapshot {
  let versions: Map<string, Thread> | undefined;
  for (const thread of threads) {
    const existing = (versions ?? snapshot.threadVersions)?.get(thread.id);
    if (existing === thread || (existing && prefersThreadVersion(existing, thread))) continue;
    (versions ??= new Map(snapshot.threadVersions)).set(thread.id, thread);
  }
  return versions ? { ...snapshot, threadVersions: versions } : snapshot;
}

export function forgetCommentVersion(snapshot: CommentSnapshot, threadId: string): CommentSnapshot {
  if (!snapshot.threadVersions?.has(threadId)) return snapshot;
  const threadVersions = new Map(snapshot.threadVersions);
  threadVersions.delete(threadId);
  return { ...snapshot, threadVersions };
}

export function retainCommentVersions(snapshot: CommentSnapshot, keep: (thread: Thread) => boolean): CommentSnapshot {
  if (!snapshot.threadVersions) return snapshot;
  const versions = new Map([...snapshot.threadVersions].filter(([, thread]) => keep(thread)));
  return versions.size === snapshot.threadVersions.size ? snapshot : { ...snapshot, threadVersions: versions };
}

export function normalizeCommentPage(page: Comments, readSeq: number): Comments {
  const stale = new Set(page.warnings.filter(warning => warning.code === "stale_anchor_render").map(warning => warning.targetId));
  return { ...page, threads: page.threads.map(item => stale.has(item.thread.id)
    ? { ...item, anchorPending: true } : { ...item, anchorReadSeq: readSeq }) };
}

function anchorConfidence(entry: CommentEntry): number {
  if (entry.anchorPending) return 0;
  if (entry.anchorOptimistic) return 1;
  return 2;
}

export function mergeCommentEntry(current: CommentEntry | undefined, incoming: CommentEntry, {
  sameRevision = true, preferCurrentOnTie = false,
} = {}): CommentEntry {
  if (!current) return incoming;
  // Review mutations keep the original target. Either response can independently supply the verified geometry.
  const keepThread = prefersThreadVersion(current.thread, incoming.thread, preferCurrentOnTie);
  const thread = keepThread ? current.thread : incoming.thread;
  // A review mapping can change independently of both the thread version and source revision.
  const anchorOrder = anchorConfidence(current) - anchorConfidence(incoming) ||
    (current.anchorReadSeq ?? 0) - (incoming.anchorReadSeq ?? 0);
  const keepAnchor = sameRevision && anchorOrder >= 0;
  const anchor = keepAnchor ? current : incoming;
  return anchor.thread === thread ? anchor : { ...anchor, thread };
}

export function accumulateCommentPage(received: Map<string, CommentEntry>, page: Comments) {
  for (const entry of page.threads) {
    const { id } = entry.thread;
    received.set(id, mergeCommentEntry(received.get(id), entry));
  }
}

export interface ResolvedList {
  loaded: boolean;
  loading: boolean;
  paging?: boolean;
  hasMore: boolean;
  error: string;
}

export type DiscussionComments = Comments & Pick<ResolvedCommentCount, "recountRequired"> & {
  activeListLoading: boolean;
  resolvedList?: ResolvedList;
};

export function removedReplyDrafts(ids: Iterable<string>, comments: Comments | null, deleted: ReadonlySet<string>): string[] {
  const visibleIds = comments && !comments.nextCursor && new Set(comments.threads.map(({ thread }) => thread.id));
  return [...ids].filter(id => deleted.has(id) || (visibleIds && !visibleIds.has(id)));
}

export function isCommentPlacementActive(mode: PreviewMode, blocked: {
  pan: boolean;
  region: boolean;
  drawing: boolean;
  artboardPlacement: boolean;
}): boolean {
  return mode === "comment" && !blocked.pan && !blocked.region && !blocked.drawing && !blocked.artboardPlacement;
}

export interface CommentPresentation {
  visible: boolean;
  canvasId: string;
  pageId: string;
  tool: "comment" | "drawing" | null;
  draftId: string | undefined;
  threadId: string;
}

type CommentVisit = CommentPresentation & { generation: number };

export function canOpenCreatedComment(submitted: CommentVisit, current: CommentVisit): boolean {
  return current.generation === submitted.generation && current.visible &&
    current.canvasId === submitted.canvasId && current.pageId === submitted.pageId &&
    current.tool !== null && current.tool === submitted.tool && !current.threadId &&
    (!current.draftId || current.draftId === submitted.draftId);
}

export function showCommentOverlay(
  thread: Pick<Thread, "id" | "status">,
  showOpen: boolean,
  activeThreadId: string,
  hoveredThreadId: string | null,
): boolean {
  return thread.id === activeThreadId ||
    (thread.status === "open" ? showOpen : thread.id === hoveredThreadId);
}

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
  previous: CommentSnapshot | null,
  updated: Thread,
  workingCopyId: string,
  revision: string,
  options: { source?: "create-response"; selectedId?: string | null; deferAnchor?: boolean } = {},
): CommentSnapshot | null {
  const cached = previous?.workingCopyId === workingCopyId ? previous : null;
  const empty = {
    projectId: updated.projectId, workingCopyId, contentRevision: revision, threads: [],
    coverage: { complete: false, known: 0, unknown: 0, warnings: [] }, warnings: [],
  };
  if (options.deferAnchor) return rememberCommentVersions(cached ?? empty, [updated]);
  const existing = cached?.threads.find(({ thread }) => thread.id === updated.id);
  if (cached && existing) {
    const prior = existing.thread;
    const merged = withConfirmedThread(mergeCommentEntry(existing, { ...existing, thread: updated }, {
      preferCurrentOnTie: !(prior.originalCapturePending && updated.originalCapture),
    }), cached.threadVersions);
    const next = cached.contentRevision !== revision && !merged.anchorPending
      ? { ...merged, anchorPending: true } : merged;
    if (next === existing) return cached;
    return rememberCommentVersions({
      ...cached,
      ...changeResolvedCount(cached, updated.id, prior, next.thread),
      threads: cached.threads.map(item => item === existing ? next : item),
    }, [next.thread]);
  }
  const matchesCurrentRevision = updated.observed.contentRevision === revision;
  if (!matchesCurrentRevision && options.source !== "create-response") return previous;
  // The acknowledgement confirms the thread. The current revision still needs to resolve its anchor.
  const optimistic = optimisticCommentEntry(updated);
  const anchorPending = !matchesCurrentRevision || (updated.target.kind === "node" && !updated.target.rect);
  const entry = withConfirmedThread({
    ...optimistic,
    anchorOptimistic: true,
    ...(anchorPending && { anchorPending: true }),
    anchorStatus: matchesCurrentRevision ? optimistic.anchorStatus
      : { status: "candidate", anchor: updated.target, renderId: updated.observed.renderId },
  }, cached?.threadVersions);
  if (cached?.contentRevision === revision) return rememberCommentVersions({
    ...cached, ...changeResolvedCount(cached, updated.id, undefined, entry.thread), threads: [...cached.threads, entry],
  }, [entry.thread]);
  return mergeCommentsSnapshot(cached, {
    ...empty, threads: [entry], coverage: { ...empty.coverage, known: 1 },
  }, new Set(), undefined, { selectedId: options.selectedId });
}

export function mergeCommentsSnapshot(
  previous: CommentSnapshot | null,
  next: CommentSnapshot,
  optimisticIds: ReadonlySet<string>,
  deletedIds?: ReadonlySet<string>,
  retention: { deferred?: (entry: CommentEntry) => boolean; selectedId?: string | null } = {},
): CommentSnapshot {
  const cached = previous?.workingCopyId === next.workingCopyId ? previous : null;
  const versions = cached?.threadVersions;
  const sameRevision = cached?.contentRevision === next.contentRevision;
  const previousById = new Map(
    cached?.threads.map((item) => [item.thread.id, item] as const),
  );
  const seen = new Set<string>();
  const threads = next.threads.filter(({ thread }) => !deletedIds?.has(thread.id)).map((item) => {
    seen.add(item.thread.id);
    const merged = mergeCommentEntry(previousById.get(item.thread.id), item, { sameRevision });
    return withConfirmedThread(merged, versions);
  });
  for (const item of cached?.threads ?? []) {
    const { thread } = item;
    if (seen.has(thread.id) || deletedIds?.has(thread.id)) continue;
    // Retain the selected card across revisions while its last known anchor is provisional.
    if (thread.id === retention.selectedId) threads.push(sameRevision ? item : { ...item, anchorPending: true });
    else if (sameRevision && (next.nextCursor || optimisticIds.has(thread.id) || retention.deferred?.(item))) threads.push(item);
  }
  return rememberCommentVersions({ ...next, threads, threadVersions: versions }, threads.map(({ thread }) => thread));
}
