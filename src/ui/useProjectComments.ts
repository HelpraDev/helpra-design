import { localized } from "./localizedCopy.js";
import { useCallback, useRef, useState, type RefObject } from "react";
import type { Thread } from "../contracts/review.js";
import { DesignClient, errorMessage } from "./api.js";
import { applyOptimisticThread, mergeCommentsSnapshot } from "./commentState.js";
import { commentsSchema, type Comments } from "./models.js";

export function useProjectComments(client: DesignClient, workingCopyId: string | undefined,
  currentScope: RefObject<{ workingCopyId: string | undefined; revision: string | undefined }>, epoch: RefObject<number>) {
  const [commentsError, setCommentsError] = useState("");
  const commentsRequest = useRef(0);
  const reviewRefreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commentsController = useRef<AbortController | null>(null);
  const commentsRef = useRef<Comments | null>(null);
  const optimisticThreads = useRef(
    new Map<string, { workingCopyId: string; revision: string }>(),
  );
  const deleted = useRef(new Set<string>());
  const [comments, setComments] = useState<Comments | null>(null);
  commentsRef.current = comments;
  const clearComments = useCallback(() => {
    deleted.current.clear();
    setComments(null);
    setCommentsError("");
  }, []);
  const readComments = useCallback(async (revision: string, signal?: AbortSignal): Promise<boolean> => {
    if (!workingCopyId) return false;
    const requestEpoch = epoch.current;
    const request = ++commentsRequest.current;
    commentsController.current?.abort();
    const controller = new AbortController();
    commentsController.current = controller;
    const readSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const current = () =>
      !readSignal.aborted && requestEpoch === epoch.current &&
      request === commentsRequest.current &&
      currentScope.current.workingCopyId === workingCopyId &&
      currentScope.current.revision === revision;
    try {
      const count = commentsRef.current?.threads.length ?? 0;
      let result: Comments | null = null;
      const cursors = new Set<string>();
      do {
        const page: Comments = await client.operation("design_list_comments", {
          workingCopyId, waitForOriginals: false, limit: 200, ...(result?.nextCursor ? { cursor: result.nextCursor } : {}),
        }, commentsSchema, readSignal);
        if (!current()) return false;
        if (page.workingCopyId !== workingCopyId || page.contentRevision !== revision)
          throw new Error(localized("Ревизия обсуждений изменилась. Обновите проект."));
        result = result ? { ...page, threads: [...result.threads, ...page.threads] } : page;
        if (!result.nextCursor || result.threads.length >= count) break;
        if (cursors.has(result.nextCursor)) throw new Error(localized("Повтор курсора обсуждений."));
        cursors.add(result.nextCursor);
      } while (current());
      if (!current() || !result) return false;
      const next = { ...result, threads: result.threads.filter(item => !deleted.current.has(item.thread.id)) };
      const pendingOptimistic = new Set<string>();
      for (const [id, scope] of optimisticThreads.current) {
        if (
          scope.workingCopyId === next.workingCopyId &&
          scope.revision === next.contentRevision
        )
          pendingOptimistic.add(id);
      }
      setComments((previous) =>
        mergeCommentsSnapshot(previous, next, pendingOptimistic),
      );
      for (const [id, scope] of optimisticThreads.current) {
        if (
          scope.workingCopyId !== next.workingCopyId ||
          scope.revision !== next.contentRevision
        )
          optimisticThreads.current.delete(id);
      }
      for (const { thread } of next.threads)
        optimisticThreads.current.delete(thread.id);
      setCommentsError("");
      return true;
    } catch (reason) {
      if (current()) setCommentsError(localized("Не удалось обновить обсуждения: %1", errorMessage(reason)));
      return false;
    }
  }, [client, workingCopyId]);

  const readThread = useCallback(async (threadId: string) => {
    const { revision } = currentScope.current;
    const currentEpoch = epoch.current;
    if (!revision || !workingCopyId) return false;
    try {
      const page = await client.operation("design_list_comments", { workingCopyId, threadId, waitForOriginals: false }, commentsSchema);
      if (currentEpoch !== epoch.current || page.contentRevision !== currentScope.current.revision || page.workingCopyId !== workingCopyId || deleted.current.has(threadId)) return false;
      const entry = page.threads.find(item => item.thread.id === threadId);
      if (!entry) return true;
      optimisticThreads.current.set(threadId, { workingCopyId, revision });
      setComments(previous => {
        if (!previous || previous.contentRevision !== page.contentRevision || previous.workingCopyId !== workingCopyId)
          return { ...page, coverage: { ...page.coverage, complete: false } };
        const threads = previous.threads.some(item => item.thread.id === threadId)
          ? previous.threads.map(item => item.thread.id === threadId ? entry : item) : [...previous.threads, entry];
        return mergeCommentsSnapshot(previous, { ...previous, threads }, new Set());
      });
      return true;
    } catch (reason) {
      if (currentEpoch === epoch.current) setCommentsError(errorMessage(reason));
      return false;
    }
  }, [workingCopyId, currentScope, epoch, client]);

  const refreshComments = useCallback(async (change?: Thread | string): Promise<boolean> => {
    const { revision } = currentScope.current;
    if (!revision || !workingCopyId || currentScope.current.workingCopyId !== workingCopyId) return false;
    if (typeof change === "string") {
      deleted.current.add(change);
      // Keep delayed acknowledgements and list responses from reviving recently deleted pins.
      if (deleted.current.size > 1024) deleted.current.delete(deleted.current.values().next().value ?? "");
      optimisticThreads.current.delete(change);
      setComments(previous => previous ? { ...previous, threads: previous.threads.filter(({ thread }) => thread.id !== change) } : previous);
      return true;
    }
    if (!change) return readComments(revision);
    if (deleted.current.has(change.id)) return true;
    if (!commentsRef.current?.threads.some(({ thread }) => thread.id === change.id) &&
        (change.observed.contentRevision !== revision || (change.target.kind === "node" && !change.target.rect))) {
      return readThread(change.id);
    }
    optimisticThreads.current.set(change.id, { workingCopyId, revision });
    setComments(previous => applyOptimisticThread(previous, change, workingCopyId, revision));
    return true;
  }, [workingCopyId, currentScope, readComments, readThread]);

  async function loadMoreComments() {
    if (!workingCopyId || !comments?.nextCursor) return;
    const requestEpoch = epoch.current;
    const request = commentsRequest.current;
    const cursor = comments.nextCursor;
    const next = await client.operation(
      "design_list_comments",
      { workingCopyId, waitForOriginals: false, cursor: comments.nextCursor, limit: 200 },
      commentsSchema,
    );
    if (requestEpoch !== epoch.current || request !== commentsRequest.current || next.workingCopyId !== workingCopyId || next.contentRevision !== currentScope.current.revision) return;
    setComments(previous => {
      if (!previous || previous.nextCursor !== cursor) return previous;
      const page = next.threads.filter(({ thread }) => !deleted.current.has(thread.id));
      const pageIds = new Set(page.map(({ thread }) => thread.id));
      const threads = [...previous.threads.filter(({ thread }) => !pageIds.has(thread.id)), ...page];
      return mergeCommentsSnapshot(previous, { ...next, threads }, new Set());
    });
  }
  return { comments, commentsError, clearComments, setComments, readComments, readThread, refreshComments,
    loadMoreComments, reviewRefreshTimer, commentsController, optimisticThreads };
}
