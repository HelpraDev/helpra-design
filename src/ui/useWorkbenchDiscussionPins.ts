import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { Thread } from "../contracts/review.js";
import { commentLiveArtboardPin, commentVerifiedLivePin, effectiveCommentAnchor, isPointInViewport, type ResolvedArtboardPin } from "./commentGeometry.js";
import type { PreviewContext } from "./Preview.js";
import type { useWorkbenchCamera } from "./useWorkbenchCamera.js";
import type { DetachedCommentTarget, WorkbenchEditor, WorkbenchProjectState } from "./workbenchTypes.js";

interface DiscussionPins {
  state: Pick<WorkbenchProjectState, "comments" | "topology">;
  editor: Pick<WorkbenchEditor, "threadId" | "current" | "chooseThread">;
  camera: Pick<ReturnType<typeof useWorkbenchCamera>, "requestFlyTo" | "cancelFlyTo">;
  exitPencilMode: () => void;
  setDetachedCommentTarget: Dispatch<SetStateAction<DetachedCommentTarget | null>>;
}

export function useWorkbenchDiscussionPins({
  state, editor, camera: { requestFlyTo, cancelFlyTo }, exitPencilMode, setDetachedCommentTarget,
}: DiscussionPins) {
  const contextsRef = useRef<Map<string, PreviewContext>>(new Map());
  const commentsRef = useRef(state.comments);
  commentsRef.current = state.comments;
  const pendingPinTrackRef = useRef<{
    thread: Thread;
    lastPin?: ResolvedArtboardPin;
    revealRequested?: boolean;
    startedAt: number;
  } | null>(null);
  const activeThreadIdRef = useRef(editor.threadId);
  activeThreadIdRef.current = editor.threadId;

  useEffect(() => {
    if (!editor.threadId || pendingPinTrackRef.current?.thread.id !== editor.threadId) {
      pendingPinTrackRef.current = null;
    }
  }, [editor.threadId]);

  const cancelPendingPinTrack = useCallback(() => {
    pendingPinTrackRef.current = null;
    cancelFlyTo();
  }, [cancelFlyTo]);

  const recenterPendingPin = useCallback(() => {
    const pending = pendingPinTrackRef.current;
    if (!pending) return;
    if (
      activeThreadIdRef.current !== pending.thread.id ||
      Date.now() - pending.startedAt > 5000
    ) {
      pendingPinTrackRef.current = null;
      return;
    }
    const resolvedItem = commentsRef.current?.threads.find((entry) => entry.thread.id === pending.thread.id);
    const item = resolvedItem ?? { thread: pending.thread };
    const verified = commentVerifiedLivePin(
      item,
      editor.current.frames,
      contextsRef.current,
    );
    if (!verified) return;
    const record = editor.current.frames.get(verified.artboardId)?.record;
    if (record && !isPointInViewport(verified.point, record.viewport)) {
      const reveal = contextsRef.current.get(record.renderId)?.revealCommentPoint;
      if (reveal && verified.documentPoint && !pending.revealRequested && resolvedItem?.anchorStatus.status === "exact") {
        pending.revealRequested = true;
        reveal(verified.documentPoint);
      }
      return;
    }
    const shifted =
      !pending.lastPin ||
      pending.lastPin.artboardId !== verified.artboardId ||
      Math.hypot(
        verified.point.x - pending.lastPin.point.x,
        verified.point.y - pending.lastPin.point.y,
      ) > 2;
    if (!shifted) return;
    pending.lastPin = verified;
    requestFlyTo(verified.artboardId, false, verified.point);
  }, [editor.current.frames, requestFlyTo]);

  useEffect(() => {
    recenterPendingPin();
  }, [recenterPendingPin, state.comments, editor.threadId]);

  const openDiscussionThread = useCallback(
    (thread: Thread) => {
      exitPencilMode();
      setDetachedCommentTarget(null);
      editor.chooseThread(thread);
      const item =
        commentsRef.current?.threads.find((entry) => entry.thread.id === thread.id) ??
        { thread };
      const anchor = effectiveCommentAnchor(item);
      const verified = commentVerifiedLivePin(
        item,
        editor.current.frames,
        contextsRef.current,
      );
      const initialTarget =
        verified ??
        commentLiveArtboardPin(
          item,
          editor.current.frames,
          contextsRef.current,
        );
      const viewport = state.topology.artboards.find(({ value }) => value.id === anchor.artboardId)?.value.viewport;
      const visibleTarget = initialTarget && (!viewport || isPointInViewport(initialTarget.point, viewport))
        ? initialTarget
        : undefined;
      pendingPinTrackRef.current = {
        thread,
        ...(verified && visibleTarget ? { lastPin: verified } : {}),
        startedAt: Date.now(),
      };
      requestFlyTo(
        visibleTarget?.artboardId ?? anchor.artboardId,
        false,
        visibleTarget?.point,
      );
    },
    [editor, exitPencilMode, requestFlyTo, setDetachedCommentTarget, state.topology.artboards],
  );

  const handleContextReady = useCallback(
    (context: PreviewContext) => {
      const pending = pendingPinTrackRef.current;
      if (!pending || activeThreadIdRef.current !== pending.thread.id) return;
      const item =
        commentsRef.current?.threads.find((entry) => entry.thread.id === pending.thread.id) ??
        { thread: pending.thread };
      if (effectiveCommentAnchor(item).artboardId !== context.record.artboardId) return;
      recenterPendingPin();
    },
    [recenterPendingPin],
  );

  return { openDiscussionThread, handleContextReady, cancelPendingPinTrack, contextsRef, activeThreadIdRef };
}
