import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Thread } from "../contracts/review.js";
import { errorMessage, type DesignClient } from "./api.js";
import { confirmationSeq, isMissingThread, readCommentThread, sameReadScope, selectedDiscussionId, type CommentConfirmation,
  type CommentListRead, type CommentReadScope, type CommentRevalidation, type CommentSnapshot, type CommentViewScope,
  type CommentSelectionReceipt } from "./commentListReads.js";
import { acceptTargetedComment, decideCommentAbsence } from "./commentListState.js";
import type { Comments } from "./models.js";
import { linkedLookupNeedsRecount, resolvedMembershipChanged } from "./resolvedCommentCount.js";

type CommentReadReason = "lookup" | "linked" | "sse" | "revalidation" | "linked-revalidation";

export function useCommentThreadReader({
  client, workingCopyId, currentScope, epoch, seqRef, lastExhaustion, revalidations, deleted, commentsRef, liveConfirmations,
  commentsController, resolvedController,
  completedList, confirmedSelection, setComments, removeThread, confirmSelection, reportThreadError, setCommentsError, onMembershipChange,
}: {
  client: DesignClient;
  workingCopyId: string | undefined;
  currentScope: RefObject<CommentViewScope>;
  epoch: RefObject<number>;
  seqRef: RefObject<number>;
  lastExhaustion: RefObject<(CommentReadScope & { seq: number }) | null>;
  revalidations: RefObject<Map<string, CommentRevalidation>>;
  deleted: RefObject<ReadonlySet<string>>;
  commentsRef: RefObject<CommentSnapshot | null>;
  commentsController: RefObject<CommentListRead | null>;
  resolvedController: RefObject<CommentListRead | null>;
  liveConfirmations: RefObject<Map<string, CommentConfirmation>>;
  completedList: CommentSnapshot["list"];
  confirmedSelection: RefObject<CommentSelectionReceipt | undefined>;
  setComments: Dispatch<SetStateAction<CommentSnapshot | null>>;
  removeThread: (id: string, unavailableIn?: Pick<CommentReadScope, "visibilityVersion">) => void;
  confirmSelection: (read: CommentSelectionReceipt) => void;
  reportThreadError: (read: CommentSelectionReceipt, reason: unknown) => void;
  setCommentsError: (message: string) => void;
  onMembershipChange: (known: boolean, canIncrease: boolean, thread?: Thread) => void;
}) {
  const latestSelectedRead = useRef<CommentSelectionReceipt>(undefined);
  const readThread = useCallback(async function lookupThread(
    threadId: string, signal?: AbortSignal, reason: CommentReadReason = "lookup", afterSeq = 0,
  ): Promise<boolean> {
    const { revision, visibilityVersion } = currentScope.current;
    if (!revision || !workingCopyId || currentScope.current.workingCopyId !== workingCopyId ||
      signal?.aborted || deleted.current.has(threadId)) return false;
    const scope = { workingCopyId, revision, visibilityVersion, epoch: epoch.current };
    const current = () => !signal?.aborted && epoch.current === scope.epoch &&
      currentScope.current.workingCopyId === workingCopyId && currentScope.current.revision === revision &&
      currentScope.current.visibilityVersion === visibilityVersion && !deleted.current.has(threadId);
    const exhausted = () => {
      const last = lastExhaustion.current;
      return last && sameReadScope(last, scope) ? last.seq : 0;
    };
    const revalidating = reason === "revalidation" || reason === "linked-revalidation";
    const linked = reason === "linked" || reason === "linked-revalidation";
    const reportsSelectionError = linked || selectedDiscussionId() === threadId;
    const pending = revalidations.current.get(threadId);
    if (revalidating && pending && !pending.signal?.aborted && sameReadScope(pending, scope) &&
      (!reportsSelectionError || pending.reportsSelectionError) && pending.seq > Math.max(exhausted(), afterSeq))
      return pending.result;
    const readStartedSeq = ++seqRef.current;
    const receipt = { ...scope, threadId, seq: readStartedSeq };
    if (reportsSelectionError) latestSelectedRead.current = receipt;
    const isNewer = (other: CommentSelectionReceipt | undefined) =>
      other?.threadId === threadId && other.seq > readStartedSeq && sameReadScope(other, scope);
    if (reason === "sse") liveConfirmations.current.set(threadId, { workingCopyId, revision, seq: readStartedSeq });

    const result = (async () => {
      let page: Comments | null;
      try {
        page = await readCommentThread(client, workingCopyId, threadId, readStartedSeq, signal);
      } catch (error) {
        if (!current()) return false;
        const missing = isMissingThread(error);
        if (!missing && isNewer(confirmedSelection.current)) return false;
        if (!missing) {
          if (reason === "sse" && readStartedSeq < exhausted()) return lookupThread(threadId, signal, "revalidation");
          if (reportsSelectionError || selectedDiscussionId() === threadId) {
            if (!isNewer(latestSelectedRead.current)) reportThreadError(receipt, error);
          } else if (!revalidating) setCommentsError(errorMessage(error));
          return false;
        }
        page = null;
      }
      if (!current() || (page && (page.contentRevision !== revision || page.workingCopyId !== workingCopyId))) return false;
      const entry = page?.threads.find(item => item.thread.id === threadId);
      const liveSeq = () => confirmationSeq(liveConfirmations.current.get(threadId), workingCopyId, revision);
      if (!page || !entry) {
        if (page && reason === "lookup") return true;
        const selected = selectedDiscussionId() === threadId;
        if (selected && isNewer(latestSelectedRead.current)) return false;
        const latestLiveSeq = liveSeq();
        const absence = decideCommentAbsence(readStartedSeq, { exhaustionSeq: exhausted(), liveSeq: latestLiveSeq, afterSeq });
        if (absence.kind === "confirm") removeThread(threadId, page ? scope : undefined);
        if (absence.kind === "verify" && ((selected && page?.threads.length === 0) || reason === "sse" ||
          (revalidating && latestLiveSeq > readStartedSeq))) {
          // A held list page may advance the boundary again, even when it includes this thread.
          while (current() && (!selected || (selectedDiscussionId() === threadId && !isNewer(latestSelectedRead.current)))) {
            const active = commentsController.current;
            const archive = resolvedController.current;
            if (!active && !archive) return lookupThread(threadId, signal, linked ? "linked-revalidation" : "revalidation",
              Math.max(absence.afterSeq, exhausted(), liveSeq()));
            await Promise.all([active?.finished, archive?.finished]);
          }
        }
        return false;
      }
      if (reason === "sse" && readStartedSeq < exhausted()) return lookupThread(threadId, signal, "revalidation");
      if (readStartedSeq >= exhausted() || liveSeq() > exhausted())
        confirmSelection({ ...receipt, threadVersion: entry.thread.threadVersion });
      const cached = commentsRef.current;
      const snapshot = cached?.workingCopyId === workingCopyId && cached.contentRevision === revision &&
        (!cached.list || cached.list.visibilityVersion === visibilityVersion) ? cached : undefined;
      const known = snapshot?.threads.find(item => item.thread.id === threadId)?.thread;
      const counted = snapshot?.countedMembership?.get(threadId);
      const previousVersion = snapshot?.threadVersions?.get(threadId)?.threadVersion ?? known?.threadVersion ?? 0;
      const linkedDisagreement = linked && (known || readStartedSeq >= exhausted() || liveSeq() > exhausted()) &&
        entry.thread.threadVersion >= previousVersion && linkedLookupNeedsRecount(snapshot, entry.thread);
      if (linkedDisagreement || ((known || counted || reason === "sse") && resolvedMembershipChanged(known, entry.thread, counted)))
        onMembershipChange(!linked && Boolean(known || counted), entry.thread.status === "resolved", entry.thread);
      setComments(previous => current() ? acceptTargetedComment(previous, {
        page, entry, visibilityVersion, selectedId: selectedDiscussionId(), deleted: deleted.current,
        readStartedSeq, liveSeq: liveSeq(), linked,
      }) : previous);
      return true;
    })();
    if (revalidating) revalidations.current.set(threadId, { ...scope, seq: readStartedSeq, signal, reportsSelectionError, result });
    return result;
  }, [client, workingCopyId, currentScope, epoch, seqRef, lastExhaustion, revalidations, deleted, commentsRef, liveConfirmations,
    commentsController, resolvedController, confirmedSelection, setComments, removeThread, confirmSelection,
    reportThreadError, setCommentsError, onMembershipChange]);

  useEffect(() => {
    if (!completedList || commentsRef.current?.workingCopyId !== workingCopyId ||
      currentScope.current.revision !== completedList.revision ||
      currentScope.current.visibilityVersion !== completedList.visibilityVersion) return;
    for (const id of completedList.revalidateIds) void readThread(id, undefined, "revalidation");
  }, [completedList, commentsRef, currentScope, readThread, workingCopyId]);

  return readThread;
}
