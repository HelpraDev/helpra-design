import { localized } from "./localizedCopy.js";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Thread } from "../contracts/review.js";
import { DesignClient, errorMessage } from "./api.js";
import { forgetThreadDelivery } from "./commentDeliveryFailures.js";
import { accumulateCommentPage, applyOptimisticThread, forgetCommentVersion, retainCommentVersions } from "./commentState.js";
import { acceptActiveComments, acceptResolvedComments, shouldRevalidateSelectedComment } from "./commentListState.js";
import { changeResolvedCount, countFromCommentPage, recordResolvedMembershipChange, resolvedMembershipChanged, retainResolvedCount,
  type ResolvedMembership } from "./resolvedCommentCount.js";
import { beginCommentListRead, CommentGroupsChanged, confirmationSeq, confirmedSinceListStart, initialResolvedList, maxCommentPageRestarts,
  readCommentPages, readResolvedCommentPages, requestResolvedRange, sameReadScope, selectedDiscussionId, type ActiveCommentRead, type ActiveCommentScope,
  type CommentConfirmation, type CommentListRead, type CommentReadScope, type CommentRevalidation, type CommentSnapshot, type CommentViewScope,
  type ResolvedPages } from "./commentListReads.js";
import type { Comments } from "./models.js";
import { LinkedDiscussionOpeningContext, linkedDiscussionOpeningTimeoutMs } from "./linkedDiscussionOpening.js";
import { useCommentThreadReader } from "./useCommentThreadReader.js";
import { useCommentSelectionFeedback } from "./useCommentSelectionFeedback.js";

type SelectedRead = { threadId: string; controller: AbortController };

export function useProjectComments(client: DesignClient, workingCopyId: string | undefined,
  currentScope: RefObject<CommentViewScope>,
  epoch: RefObject<number>) {
  const [commentsError, setCommentsError] = useState("");
  const { error: selectedThreadError, latestError, confirmedSelection, confirmSelection, clearThreadError,
    reportThreadError, clearClosedThreadError } = useCommentSelectionFeedback();
  const [linkedThreadPending, setLinkedThreadPending] = useState(false);
  const linkedOpening = useContext(LinkedDiscussionOpeningContext);
  const openingDeadline = useRef(0);
  const [selectedThreadPending, setSelectedThreadPending] = useState(false);
  const [activeListLoading, setActiveListLoading] = useState(false);
  const seqRef = useRef(0);
  const reviewRefreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resolvedMembership = useRef<ResolvedMembership>({
    generation: 0, lastPossibleIncrease: 0, lastUnverifiableChange: 0, changes: new Map(),
  });
  const recountNeeded = useRef(false);
  const commentsController = useRef<CommentListRead>(null);
  const linkedRead = useRef<SelectedRead>(null);
  const selectedRefresh = useRef<SelectedRead & { linked: boolean }>(null);
  const activeReadScope = useRef<CommentReadScope>(undefined);
  const activeScope = useRef<ActiveCommentScope>(undefined);
  const resolvedPages = useRef<ResolvedPages>({ targetSize: 0, entries: new Set() });
  const resolvedController = useRef<CommentListRead>(null);
  const [resolvedList, setResolvedList] = useState(initialResolvedList);
  const lastExhaustion = useRef<(CommentReadScope & { seq: number }) | null>(null);
  const revalidations = useRef(new Map<string, CommentRevalidation>());
  const commentsRef = useRef<CommentSnapshot | null>(null);
  const liveConfirmations = useRef(new Map<string, CommentConfirmation>());
  const [deletedCommentIds, setDeletedCommentIds] = useState<ReadonlySet<string>>(() => new Set());
  const deleted = useRef(deletedCommentIds);
  const unavailable = useRef(new Map<string, number | undefined>());
  const [comments, setComments] = useState<CommentSnapshot | null>(null);
  commentsRef.current = comments;
  const clearComments = useCallback(() => {
    openingDeadline.current = linkedOpening?.workingCopyId === workingCopyId && linkedOpening?.threadId === selectedDiscussionId()
      ? linkedOpening.deadline : performance.now() + linkedDiscussionOpeningTimeoutMs;
    lastExhaustion.current = null;
    confirmedSelection.current = undefined;
    revalidations.current.clear();
    unavailable.current.clear();
    deleted.current = new Set();
    setDeletedCommentIds(deleted.current);
    activeScope.current = undefined;
    activeReadScope.current = undefined;
    recountNeeded.current = false;
    resolvedPages.current = { targetSize: 0, entries: new Set() };
    setResolvedList(initialResolvedList);
    setComments(null);
    setCommentsError("");
    clearThreadError();
    setLinkedThreadPending(false);
    setSelectedThreadPending(false);
    setActiveListLoading(false);
  }, [linkedOpening, workingCopyId, confirmedSelection, clearThreadError]);
  const acceptExhaustion = useCallback((scope: CommentReadScope, nextCursor: string | undefined) => {
    if (nextCursor) return 0;
    const seq = ++seqRef.current;
    lastExhaustion.current = { ...scope, seq };
    revalidations.current.clear();
    return seq;
  }, []);
  const membershipGeneration = useCallback(() => resolvedMembership.current.generation, []);
  const startPageRead = useCallback(() => ({
    membershipAtRequest: resolvedMembership.current.generation, readSeq: ++seqRef.current,
  }), []);
  const onMembershipChange = useCallback((known: boolean, canIncrease: boolean, thread?: Thread) => {
    const reading = Boolean(commentsController.current || resolvedController.current);
    // Only in-flight list reads need the version evidence. The generation also invalidates cached cursors.
    recordResolvedMembershipChange(resolvedMembership.current, canIncrease, reading ? thread : undefined);
    if (!known || reading) recountNeeded.current = true;
  }, []);
  const retainCountForPage = useCallback((page: Comments, generation: number) => {
    const retain = retainResolvedCount(page, generation, resolvedMembership.current);
    if (!retain) recountNeeded.current = false;
    return retain;
  }, []);
  const removeThread = useCallback((id: string, unavailableIn?: { visibilityVersion?: number }) => {
    if (deleted.current.has(id)) return;
    if (workingCopyId && !unavailableIn) forgetThreadDelivery(workingCopyId, id, client.personalOwnerId);
    seqRef.current += 1;
    const tombstones = new Set(deleted.current).add(id);
    if (unavailableIn) unavailable.current.set(id, unavailableIn.visibilityVersion);
    else unavailable.current.delete(id);
    // Keep delayed acknowledgements and list responses from reviving recently removed pins.
    if (tombstones.size > 1024) {
      const oldest = tombstones.values().next().value ?? "";
      tombstones.delete(oldest);
      unavailable.current.delete(oldest);
    }
    deleted.current = tombstones;
    setDeletedCommentIds(tombstones);
    liveConfirmations.current.delete(id);
    clearThreadError(id);
    const counted = commentsRef.current?.countedMembership?.get(id);
    if (unavailableIn || !counted || counted.resolved) onMembershipChange(!unavailableIn && Boolean(counted), false);
    setComments(previous => {
      if (!previous) return previous;
      return forgetCommentVersion({ ...previous, ...changeResolvedCount(previous, id),
        threads: previous.threads.filter(({ thread }) => thread.id !== id) }, id);
    });
  }, [workingCopyId, client.personalOwnerId, clearThreadError, onMembershipChange]);

  const readThread = useCommentThreadReader({
    client, workingCopyId, currentScope, epoch, seqRef, lastExhaustion, revalidations, deleted, commentsRef, liveConfirmations,
    commentsController, resolvedController,
    completedList: comments?.list, confirmedSelection, setComments, removeThread, confirmSelection, reportThreadError, setCommentsError, onMembershipChange,
  });

  const scopeIsCurrent = useCallback((scope: CommentReadScope) =>
    scope.epoch === epoch.current && currentScope.current.workingCopyId === scope.workingCopyId &&
    currentScope.current.revision === scope.revision && currentScope.current.visibilityVersion === scope.visibilityVersion,
  [currentScope, epoch]);

  const confirmListedSelection = useCallback((scope: CommentReadScope, { id: threadId, threadVersion }: Thread) => {
    if (deleted.current.has(threadId)) return;
    confirmSelection({ ...scope, threadId, threadVersion, seq: ++seqRef.current });
    if (linkedRead.current?.threadId === threadId) setLinkedThreadPending(false);
  }, [confirmSelection]);

  const refreshSelectedThread = useCallback((threadId: string, openingLink: boolean) => {
    selectedRefresh.current?.controller.abort();
    const controller = new AbortController();
    const request = { threadId, controller, linked: openingLink };
    selectedRefresh.current = request;
    setSelectedThreadPending(true);
    void readThread(threadId, controller.signal, openingLink ? "linked-revalidation" : "revalidation").finally(() => {
      if (selectedRefresh.current !== request) return;
      selectedRefresh.current = null;
      setSelectedThreadPending(false);
    });
  }, [readThread]);

  const readResolved = useCallback(async (scope: ActiveCommentScope, restart: ActiveCommentRead, attempts = 0) => {
    if (resolvedController.current || !sameReadScope(activeScope.current, scope) || !scopeIsCurrent(scope)) return;
    const controller = beginCommentListRead();
    resolvedController.current = controller;
    const cached = resolvedPages.current;
    const membership = membershipGeneration();
    const listStartedSeq = seqRef.current;
    setResolvedList(previous => ({ ...previous, loading: true }));
    try {
      for await (const { page, membershipAtRequest, entries, result, append, groupMembershipHash, complete }
        of readResolvedCommentPages(client, scope, cached, membership, controller.signal, startPageRead)) {
        if (controller.signal.aborted || !scopeIsCurrent(scope) || !sameReadScope(activeScope.current, scope)) return;
        const retainCount = retainCountForPage(page, membershipAtRequest);
        if (!complete) {
          setComments(previous => {
            if (previous?.contentRevision !== scope.revision || previous.workingCopyId !== scope.workingCopyId || retainCount) return previous;
            return { ...previous, ...countFromCommentPage(page, previous, { continuing: true }) };
          });
          continue;
        }
        Object.assign(cached, { scope, membership, entries, cursor: page.nextCursor, groupMembershipHash, paging: false });
        const confirmed = confirmedSinceListStart(liveConfirmations.current, scope.workingCopyId, scope.revision, listStartedSeq);
        const selectedId = selectedDiscussionId();
        setComments(previous => {
          if (!previous || previous.contentRevision !== scope.revision || previous.workingCopyId !== scope.workingCopyId) return previous;
          return acceptResolvedComments(previous, { page, received: result, confirmed, deleted: deleted.current, selectedId,
            retainCount }, append ? entries : undefined);
        });
        const selected = selectedId ? result.get(selectedId) : undefined;
        if (selected) confirmListedSelection(scope, selected.thread);
        setResolvedList({ loaded: true, loading: false, hasMore: Boolean(page.nextCursor), error: "" });
        break;
      }
    } catch (reason) {
      if (!controller.signal.aborted && scopeIsCurrent(scope)) {
        if (reason instanceof CommentGroupsChanged && attempts < maxCommentPageRestarts) {
          void restart(scope.revision, { archiveRestarts: attempts + 1 });
          return;
        }
        cached.paging = false;
        setResolvedList(previous => ({ ...previous, loading: false, paging: false, error: errorMessage(reason) }));
        setComments(previous => {
          if (previous?.contentRevision !== scope.revision || previous.workingCopyId !== scope.workingCopyId) return previous;
          const visible = new Set(previous.threads.map(({ thread }) => thread.id));
          return retainCommentVersions(previous, ({ id }) => visible.has(id));
        });
      }
    } finally {
      controller.finish();
      if (resolvedController.current === controller) {
        resolvedController.current = null;
        if (!commentsController.current) resolvedMembership.current.changes.clear();
        setResolvedList(previous => previous.loading ? { ...previous, loading: false } : previous);
      }
    }
  }, [client, scopeIsCurrent, confirmListedSelection, membershipGeneration, startPageRead, retainCountForPage]);

  const readComments = useCallback<ActiveCommentRead>(async function readActive(revision, options) {
    if (!workingCopyId || currentScope.current.workingCopyId !== workingCopyId ||
      currentScope.current.revision !== revision) return false;
    const { visibilityVersion } = currentScope.current;
    const scope = { workingCopyId, revision, visibilityVersion, epoch: epoch.current };
    // An empty result can also mean the artboard is hidden. Recheck it when visibility changes.
    let tombstones: Set<string> | undefined;
    for (const [id, unavailableAt] of unavailable.current) {
      if (visibilityVersion === undefined || unavailableAt === visibilityVersion) continue;
      unavailable.current.delete(id);
      (tombstones ??= new Set(deleted.current)).delete(id);
    }
    if (tombstones) {
      deleted.current = tombstones;
      setDeletedCommentIds(tombstones);
    }
    commentsController.current?.abort();
    if (!options?.archiveRestarts) selectedRefresh.current?.controller.abort();
    resolvedController.current?.abort();
    resolvedController.current = null;
    resolvedMembership.current.changes.clear();
    activeScope.current = undefined;
    const { targetSize, entries, paging } = resolvedPages.current;
    resolvedPages.current = { targetSize, entries, paging };
    setResolvedList(previous => ({ ...initialResolvedList, hasMore: previous.hasMore, paging }));
    const controller = beginCommentListRead();
    commentsController.current = controller;
    setActiveListLoading(true);
    activeReadScope.current = scope;
    const current = () => !controller.signal.aborted && scopeIsCurrent(scope);
    const listStartedSeq = ++seqRef.current;
    const fetched = new Map<string, Comments["threads"][number]>();
    let checkedOpen: string | undefined;
    let restartedPass = false;
    try {
      for await (const { page, membershipAtRequest, restarted } of readCommentPages(client, scope, "active", controller.signal, startPageRead)) {
        if (!current()) return false;
        if (restarted) {
          restartedPass = true;
          const discardedSelection = selectedDiscussionId();
          if (discardedSelection && fetched.has(discardedSelection)) checkedOpen = discardedSelection;
          fetched.clear();
        }
        const retainCount = retainCountForPage(page, membershipAtRequest);
        const continuing = fetched.size > 0;
        accumulateCommentPage(fetched, page);
        const completedSeq = acceptExhaustion(scope, page.nextCursor);
        const confirmed = confirmedSinceListStart(liveConfirmations.current, workingCopyId, revision, listStartedSeq);
        const selectedId = options?.skipOpenThread ? null : selectedDiscussionId();
        const selected = commentsRef.current?.threads.find(({ thread }) => thread.id === selectedId)?.thread;
        const received = new Map(fetched);
        const refreshingArchive = Boolean(completedSeq && resolvedPages.current.targetSize && (page.resolvedCount !== 0 || retainCount));
        const openingLink = options?.linked?.threadId === selectedId;
        const error = latestError.current;
        const checkSelected = selectedId && (!restartedPass || !page.nextCursor) && !deleted.current.has(selectedId) &&
          shouldRevalidateSelectedComment(page, received, {
            id: selectedId, known: selected, openingLink,
            hasError: error?.threadId === selectedId && sameReadScope(error, scope),
            lookupStarted: checkedOpen === selectedId || (openingLink && Boolean(options?.linked?.startedEarly())),
          });
        setComments(previous => acceptActiveComments(previous, {
          page, received, confirmed, deleted: deleted.current, retainCount,
          visibilityVersion, completedSeq, selectedId, refreshingArchive, continuing,
        }));
        options?.linked?.onPage(page);
        const listed = page.threads.find(({ thread }) => thread.id === selectedId);
        if (listed) confirmListedSelection(scope, listed.thread);
        if (selectedId && checkSelected) {
          checkedOpen = selectedId;
          refreshSelectedThread(selectedId, openingLink);
        }
        if (!page.nextCursor) {
          const active = { ...scope, groupMembershipHash: page.groupMembershipHash };
          activeScope.current = active;
          if (refreshingArchive) void readResolved(active, readActive, options?.archiveRestarts);
          else if (resolvedPages.current.targetSize && page.resolvedCount === 0) {
            resolvedPages.current.entries = new Set();
            resolvedPages.current.paging = false;
            setResolvedList({ ...initialResolvedList, loaded: true });
          }
        }
      }
      if (!current()) return false;
      for (const [id, confirmation] of liveConfirmations.current) {
        if (!confirmationSeq(confirmation, workingCopyId, revision)) liveConfirmations.current.delete(id);
      }
      setCommentsError("");
      return true;
    } catch (reason) {
      if (current()) {
        const error = localized("Не удалось обновить обсуждения: %1", errorMessage(reason));
        setCommentsError(error);
        setComments(previous => previous?.recountRequired ? { ...previous, recountRequired: false } : previous);
        if (resolvedPages.current.targetSize) {
          resolvedPages.current.paging = false;
          setResolvedList(previous => ({ ...previous, error, paging: false }));
        }
      }
      return false;
    } finally {
      controller.finish();
      if (commentsController.current === controller) {
        commentsController.current = null;
        if (!resolvedController.current) resolvedMembership.current.changes.clear();
        setActiveListLoading(false);
      }
    }
  }, [client, workingCopyId, epoch, currentScope, scopeIsCurrent, acceptExhaustion, confirmListedSelection,
    startPageRead, retainCountForPage, readResolved, refreshSelectedThread, latestError]);

  const cancelCommentReads = useCallback((keepProject = false) => {
    const pending = commentsController.current || linkedRead.current || selectedRefresh.current || resolvedController.current;
    commentsController.current?.abort();
    linkedRead.current?.controller.abort();
    selectedRefresh.current?.controller.abort();
    resolvedController.current?.abort();
    resolvedController.current = null;
    if (!keepProject) return;
    clearThreadError();
    const { revision } = currentScope.current;
    if (pending && revision) void readComments(revision, { skipOpenThread: true });
  }, [currentScope, readComments, clearThreadError]);

  const readLinkedComments = useCallback(async (revision: string, threadId: string) => {
    const requestEpoch = epoch.current;
    linkedRead.current?.controller.abort();
    const controller = new AbortController();
    const request = { threadId, controller };
    linkedRead.current = request;
    clearThreadError();
    // Release the canvas at the project opening deadline while comment reads continue.
    const remaining = openingDeadline.current - performance.now();
    setLinkedThreadPending(remaining > 0);
    const timer = remaining > 0 ? setTimeout(() => {
      if (linkedRead.current === request && requestEpoch === epoch.current) setLinkedThreadPending(false);
    }, remaining) : undefined;
    try {
      await new Promise<void>(resolve => {
        let started = false;
        let startedEarly = false;
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
        function startTargetedRead(early = false) {
          if (started || controller.signal.aborted) return;
          started = true;
          startedEarly = early;
          void readThread(threadId, controller.signal, "linked").finally(resolve);
        }
        void readComments(revision, {
          linked: {
            threadId,
            startedEarly: () => startedEarly,
            onPage: page => {
              if (page.threads.some(item => item.thread.id === threadId)) {
                if (!started) controller.abort();
                return;
              }
              if (!page.nextCursor && startedEarly) {
                // The last page hands a pending early lookup over to the post-exhaustion read.
                controller.abort();
              } else if (!page.nextCursor || page.resolvedCount === 0) {
                startTargetedRead(Boolean(page.nextCursor));
              }
            },
          },
        }).then(() => startTargetedRead());
      });
    } finally {
      clearTimeout(timer);
      if (linkedRead.current === request) {
        linkedRead.current = null;
        if (requestEpoch === epoch.current) setLinkedThreadPending(false);
      }
    }
  }, [epoch, readComments, readThread, clearThreadError]);

  const cancelLinkedOpening = useCallback((keepThreadId?: string) => {
    const opening = linkedRead.current;
    const refresh = selectedRefresh.current;
    if (refresh?.linked && refresh.threadId !== keepThreadId) refresh.controller.abort();
    if (!opening || opening.threadId !== keepThreadId) {
      opening?.controller.abort();
      setLinkedThreadPending(false);
    }
  }, []);

  const revision = currentScope.current.revision;
  useEffect(() => {
    const prior = activeReadScope.current;
    if (!revision || !prior || prior.revision === revision || prior.workingCopyId !== workingCopyId ||
      prior.epoch !== epoch.current || prior.visibilityVersion !== currentScope.current.visibilityVersion) return;
    if (!sameReadScope(activeScope.current, prior) || resolvedController.current || linkedRead.current || selectedRefresh.current) {
      const linkedId = linkedRead.current && selectedDiscussionId();
      if (linkedId) void readLinkedComments(revision, linkedId);
      else void readComments(revision);
      return;
    }
    // Metadata edits can keep a complete snapshot and its archive cursor.
    if (commentsRef.current?.contentRevision !== revision) return;
    const next = { ...prior, revision };
    activeReadScope.current = next;
    activeScope.current = { ...activeScope.current, ...next };
    if (sameReadScope(resolvedPages.current.scope, prior)) resolvedPages.current.scope = next;
    setComments(previous => previous?.contentRevision === revision && previous.list?.revision === prior.revision
      ? { ...previous, list: { ...previous.list, revision } } : previous);
  }, [revision, workingCopyId, currentScope, epoch, readComments, readLinkedComments]);

  const readLiveThread = useCallback((id: string) => readThread(id, undefined, "sse"), [readThread]);

  const reconcileThread = useCallback((thread: Thread, source?: "create-response") => {
    const { revision, visibilityVersion } = currentScope.current;
    if (!revision || !workingCopyId || currentScope.current.workingCopyId !== workingCopyId || deleted.current.has(thread.id))
      return { present: false, needsResolution: false };
    const seq = ++seqRef.current;
    liveConfirmations.current.set(thread.id, { workingCopyId, revision, seq });
    const snapshot = commentsRef.current;
    const prior = snapshot?.threads.find(item => item.thread.id === thread.id)?.thread;
    const known = snapshot?.threadVersions?.get(thread.id) ?? prior;
    if (source !== "create-response" && resolvedMembershipChanged(known, thread, snapshot?.countedMembership?.get(thread.id)))
      onMembershipChange(Boolean(prior), thread.status === "resolved", thread);
    const needsResolution = !prior &&
      (thread.observed.contentRevision !== revision || (thread.target.kind === "node" && !thread.target.rect));
    const present = !needsResolution || source === "create-response";
    if (present && thread.threadVersion > (known?.threadVersion ?? 0))
      confirmSelection({ workingCopyId, revision, visibilityVersion, epoch: epoch.current,
        threadId: thread.id, threadVersion: thread.threadVersion, seq });
    setComments(previous => {
      if (deleted.current.has(thread.id)) return previous;
      const cached = previous?.list && previous.list.visibilityVersion !== visibilityVersion ? null : previous;
      return applyOptimisticThread(cached, thread, workingCopyId, revision, { source, selectedId: selectedDiscussionId(), deferAnchor: !present });
    });
    return { present, needsResolution };
  }, [workingCopyId, currentScope, epoch, confirmSelection, onMembershipChange]);

  const acknowledgeCreatedComment = useCallback((thread: Thread): boolean => {
    const { present, needsResolution } = reconcileThread(thread, "create-response");
    if (needsResolution) void readThread(thread.id);
    return present;
  }, [reconcileThread, readThread]);

  const refreshComments = useCallback(async (change?: Thread | string): Promise<boolean> => {
    const { revision } = currentScope.current;
    if (!revision || !workingCopyId || currentScope.current.workingCopyId !== workingCopyId) return false;
    if (typeof change === "string") {
      removeThread(change);
      return true;
    }
    if (!change) return readComments(revision);
    const { present, needsResolution } = reconcileThread(change);
    return needsResolution ? readThread(change.id) : present;
  }, [workingCopyId, currentScope, readComments, readThread, reconcileThread, removeThread]);

  useEffect(() => {
    const { revision } = currentScope.current;
    if (!(recountNeeded.current || comments?.recountRequired) || !revision || commentsController.current || resolvedController.current) return;
    recountNeeded.current = false;
    clearTimeout(reviewRefreshTimer.current);
    const scheduledEpoch = epoch.current;
    reviewRefreshTimer.current = setTimeout(() => {
      const scope = currentScope.current;
      if (scheduledEpoch === epoch.current && scope.workingCopyId === workingCopyId && scope.revision)
        void readComments(scope.revision);
    }, 100);
  });

  const loadMoreComments = useCallback(async (more = false) => {
    const { revision } = currentScope.current;
    if (!workingCopyId || !revision) return;
    const cached = resolvedPages.current;
    if (activeScope.current && !cached.cursor && sameReadScope(cached.scope, activeScope.current)) return;
    if (!requestResolvedRange(cached, more)) return;
    if (more) setResolvedList(previous => ({ ...previous, paging: true }));
    if (resolvedController.current) return;
    const scope = activeScope.current;
    if (scope && scopeIsCurrent(scope)) await readResolved(scope, readComments);
    else if (!commentsController.current) await readComments(revision);
  }, [currentScope, workingCopyId, scopeIsCurrent, readResolved, readComments]);

  const commentListComplete = Boolean(!selectedThreadPending && comments && !comments.nextCursor && comments.list?.revision === comments.contentRevision &&
    (comments.resolvedCount === 0 || (resolvedList.loaded && !resolvedList.hasMore)));
  const discussionComments = useMemo(() => comments && { ...comments, activeListLoading, resolvedList },
    [comments, activeListLoading, resolvedList]);
  return { comments: discussionComments, commentsError, commentListComplete, deletedCommentIds, clearClosedThreadError, clearComments, cancelLinkedOpening,
    selectedThreadError: selectedThreadError && scopeIsCurrent(selectedThreadError) ? selectedThreadError : undefined,
    cancelCommentReads, setComments, readComments, readLiveThread, linkedThreadPending, readLinkedComments, refreshComments, acknowledgeCreatedComment,
    loadMoreComments, reviewRefreshTimer, commentsController, liveConfirmations };
}
