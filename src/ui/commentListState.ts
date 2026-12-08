import { exhaustedCompletedSeq, type CommentSnapshot } from "./commentListReads.js";
import { mergeCommentEntry, mergeCommentsSnapshot, rememberCommentVersions, retainCommentVersions,
  withConfirmedThread, type CommentEntry } from "./commentState.js";
import type { Comments } from "./models.js";
import { changeResolvedCount, countFromCommentPage, linkedLookupNeedsRecount } from "./resolvedCommentCount.js";

interface ListUpdate {
  page: Comments;
  received: ReadonlyMap<string, CommentEntry>;
  confirmed: ReadonlySet<string>;
  deleted: ReadonlySet<string>;
  retainCount: boolean;
  selectedId: string | null;
}

export function shouldRevalidateSelectedComment(page: Comments, received: ReadonlyMap<string, CommentEntry>, selection: {
  id: string;
  known?: CommentEntry["thread"];
  hasError?: boolean;
  lookupStarted: boolean;
  openingLink: boolean;
}): boolean {
  const { id, known, hasError, lookupStarted, openingLink } = selection;
  if (page.nextCursor) return !openingLink && !received.has(id) && !lookupStarted && Boolean(known && known.status !== "resolved");
  if (page.threads.some(({ thread }) => thread.id === id)) return false;
  // The deep link owns the first lookup. A read that started before exhaustion cannot confirm final membership.
  return received.has(id) || lookupStarted || (!openingLink && (hasError || Boolean(known) || page.resolvedCount !== 0));
}

export function decideCommentAbsence(readSeq: number,
  { exhaustionSeq, liveSeq, afterSeq }: { exhaustionSeq: number; liveSeq: number; afterSeq: number }):
  { kind: "confirm" | "ignore" } | { kind: "verify"; afterSeq: number } {
  const requiredSeq = Math.max(exhaustionSeq, liveSeq);
  if (readSeq >= requiredSeq) return { kind: "confirm" };
  return requiredSeq > afterSeq ? { kind: "verify", afterSeq: requiredSeq } : { kind: "ignore" };
}

export function acceptTargetedComment(previous: CommentSnapshot | null, update: {
  page: Comments;
  entry: CommentEntry;
  selectedId: string | null;
  deleted: ReadonlySet<string>;
  visibilityVersion?: number;
  readStartedSeq: number;
  liveSeq: number;
  linked?: boolean;
}): CommentSnapshot | null {
  const { page, entry, selectedId, deleted, visibilityVersion, readStartedSeq, liveSeq } = update;
  const { id } = entry.thread;
  if (deleted.has(id)) return previous;
  const cached = previous?.list && previous.list.visibilityVersion !== visibilityVersion ? null : previous;
  if (!cached || cached.contentRevision !== page.contentRevision || cached.workingCopyId !== page.workingCopyId) {
    return mergeCommentsSnapshot(cached, { ...page, threads: [entry], coverage: { ...page.coverage, complete: false } },
      new Set(), deleted, { selectedId });
  }

  const existing = cached.threads.find(({ thread }) => thread.id === id);
  const completedSeq = exhaustedCompletedSeq(cached, page.workingCopyId, page.contentRevision);
  if (!existing && readStartedSeq < completedSeq && liveSeq <= completedSeq) return cached;
  const merged = withConfirmedThread(mergeCommentEntry(existing, entry, { preferCurrentOnTie: liveSeq > readStartedSeq }), cached.threadVersions);
  if (merged === existing) return cached;
  const threads = existing ? cached.threads.map(item => item === existing ? merged : item) : [...cached.threads, merged];
  const counted = cached.countedMembership?.has(id);
  const count = existing || counted ? changeResolvedCount(cached, id, existing?.thread, merged.thread) : {};
  if (update.linked && entry.thread.threadVersion >= merged.thread.threadVersion && linkedLookupNeedsRecount(cached, merged.thread)) {
    count.recountRequired = true;
    count.resolvedMembershipHash = undefined;
  }
  return rememberCommentVersions({ ...cached, ...count, threads: threads.filter(item => !deleted.has(item.thread.id)) }, [merged.thread]);
}

export function acceptActiveComments(previous: CommentSnapshot | null, update: ListUpdate & {
  visibilityVersion?: number;
  completedSeq: number;
  refreshingArchive?: boolean;
  continuing?: boolean;
}): CommentSnapshot {
  const { page, received, confirmed, deleted, retainCount, selectedId, visibilityVersion, completedSeq, continuing } = update;
  const { contentRevision: revision, workingCopyId } = page;
  const cached = previous?.list && previous.list.visibilityVersion !== visibilityVersion ? null : previous;
  const count = countFromCommentPage(page, cached?.workingCopyId === workingCopyId && cached.contentRevision === revision ? cached : undefined,
    { retain: retainCount, continuing });
  const merged = mergeCommentsSnapshot(cached, { ...page, ...count, threads: [...received.values()] }, confirmed, deleted, {
    selectedId,
    deferred: ({ thread }) => thread.status === "resolved" && count.resolvedCount !== 0,
  });
  const accepted = page.nextCursor ? merged : retainActiveVersions(merged, update);
  return {
    ...accepted, ...count,
    list: {
      revision, visibilityVersion,
      lastExhaustedCompletedSeq: Math.max(exhaustedCompletedSeq(previous, workingCopyId, revision), completedSeq),
      revalidateIds: page.nextCursor ? [] : [...confirmed].filter(id =>
        !received.has(id) && merged.threads.some(({ thread }) => thread.id === id && thread.status !== "resolved")),
    },
  };
}

function retainActiveVersions(snapshot: CommentSnapshot, { received, confirmed, deleted, refreshingArchive }:
  Pick<ListUpdate, "received" | "confirmed" | "deleted"> & { refreshingArchive?: boolean }): CommentSnapshot {
  const visible = new Set(snapshot.threads.map(({ thread }) => thread.id));
  const archivePending = Boolean(refreshingArchive && snapshot.resolvedCount !== 0);
  return retainCommentVersions(snapshot, ({ id, status }) => {
    if (deleted.has(id)) return false;
    if (received.has(id)) return true;
    if (status === "resolved") return snapshot.resolvedCount !== 0 && (visible.has(id) || archivePending);
    return confirmed.has(id) && (visible.has(id) || archivePending);
  });
}

export function acceptResolvedComments(previous: CommentSnapshot, update: ListUpdate, appendedIds?: ReadonlySet<string>): CommentSnapshot {
  const { page, received, confirmed, deleted, retainCount, selectedId } = update;
  const count = countFromCommentPage(page, previous, { retain: retainCount, continuing: true });
  const kept = previous.threads.filter(({ thread }) => !received.has(thread.id) &&
    (thread.status !== "resolved" || appendedIds?.has(thread.id)));
  const next = { ...previous, ...count, threads: [...kept, ...received.values()] };
  // The archive cursor describes unread rows, not membership in the range that was just replaced.
  const merged = mergeCommentsSnapshot(previous, next, confirmed, deleted, { selectedId });
  const active = new Set(merged.threads.filter(({ thread }) => thread.status !== "resolved").map(({ thread }) => thread.id));
  return retainCommentVersions(merged, ({ id }) => !deleted.has(id) &&
    (active.has(id) || received.has(id) || Boolean(appendedIds?.has(id))));
}
