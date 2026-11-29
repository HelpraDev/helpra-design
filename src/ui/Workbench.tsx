import { localized } from "./localizedCopy.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { DrawingColorToken, Thread } from "../contracts/review.js";
import { DesignClient } from "./api.js";
import type { OpenProject } from "./models.js";
import type { useProject } from "./useProject.js";
import { Button } from "./primitives.js";
import { CanvasNavPanel } from "./CanvasNavPanel.js";
import { Toolbar } from "./Toolbar.js";
import { Workspace } from "./Workspace.js";
import { MinimalInspector } from "./MinimalInspector.js";
import { DiscussionsPanel } from "./DiscussionsPanel.js";
import { CommentLayer } from "./CommentLayer.js";
import { ProjectHeader } from "./ProjectHeader.js";
import { FullscreenPlayOverlay } from "./FullscreenPlayOverlay.js";
import { FrameExportPopover } from "./FrameExportPopover.js";
import { commentLiveArtboardPin, commentVerifiedLivePin, effectiveCommentAnchor, isPointInViewport, type ResolvedArtboardPin } from "./commentGeometry.js";
import type { PreviewContext } from "./Preview.js";
import { useWorkbench } from "./useWorkbench.js";
import { useCommentSubmissions } from "./useCommentSubmissions.js";
import { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import { CanvasAnnotations } from "./CanvasAnnotations.js";
import { useLiveInspection } from "./useLiveInspection.js";
import { ApprovalsPanel } from "./approvals/ApprovalsPanel.js";
import { useApprovalsPanel } from "./approvals/useApprovalsPanel.js";
import type { FlyToRequest } from "./canvasNavigation.js";
import { useScreenTransitions } from "./transitions/useScreenTransitions.js";
import {
  PencilDrawingSurface,
  SavedDrawingOverlays,
} from "./drawing/PencilLayer.js";
import { DRAWING_COLORS, type DraftStroke } from "./drawing/drawingUtils.js";
import { useArtboardCommands } from "./useArtboardCommands.js";
import { publicSandbox } from "./publicSandbox.js";
import { useCanvasPlacement } from "./useCanvasPlacement.js";
import { useWorkbenchContextMenus } from "./useWorkbenchContextMenus.js";

import { isTypingTarget } from "./keyboardTarget.js";

type EditorState = ReturnType<typeof useProject>;

export function Workbench({
  client,
  project,
  state,
  onProjects,
}: {
  client: DesignClient;
  project: OpenProject;
  state: EditorState;
  onProjects: () => void;
}) {
  const [flyToRequest, setFlyToRequest] = useState<FlyToRequest | null>(null);
  const flyToSerial = useRef(0);
  const requestFlyTo = useCallback(
    (artboardId: string | null, instant = false, pin?: { x: number; y: number }) => {
      flyToSerial.current += 1;
      setFlyToRequest({
        artboardId,
        serial: flyToSerial.current,
        ...(instant ? { instant: true } : {}),
        ...(pin ? { pin } : {}),
      });
    },
    [],
  );
  const consumeFlyTo = useCallback((serial: number) => {
    setFlyToRequest((current) => (current?.serial === serial ? null : current));
  }, []);

  const live = useLiveInspection();
  const editor = useWorkbench(client, project, state, live.state.tree, requestFlyTo);
  const openingThread = useRef(new URLSearchParams(location.search).has("threadId"));
  useLayoutEffect(() => {
    if (flyToSerial.current > 0 || state.openingCameraTarget === undefined) return;
    if (openingThread.current && state.busy && !editor.threadArtboardId) return;
    requestFlyTo(editor.threadArtboardId ?? state.openingCameraTarget, true);
  }, [editor.threadArtboardId, requestFlyTo, state.busy, state.openingCameraTarget]);
  const commentSubmissions = useCommentSubmissions(project, state.refreshComments);
  const [detachedCommentTarget, setDetachedCommentTarget] = useState<{
    body?: string;
    scroll: { x: number; y: number };
    target: NonNullable<ReturnType<typeof useWorkbench>["target"]>;
    record: NonNullable<ReturnType<typeof useWorkbench>["current"]["record"]>;
  } | null>(null);
  const [pencilMode, setPencilMode] = useState(false);
  const [pencilEraser, setPencilEraser] = useState(false);
  const [pencilColor, setPencilColor] = useState<DrawingColorToken>("copper");
  const [pencilStrokes, setPencilStrokes] = useState<DraftStroke[]>([]);
  const [pencilComposerOpen, setPencilComposerOpen] = useState(false);
  const [hoveredDrawingThreadId, setHoveredDrawingThreadId] = useState<string | null>(null);
  const [fullscreenArtboardId, setFullscreenArtboardId] = useState<string | null>(null);
  const [frameExportMenu, setFrameExportMenu] = useState<{
    artboardId: string;
    trigger: HTMLButtonElement;
  } | null>(null);
  const [clearSerial, setClearSerial] = useState(0);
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

  useEffect(() => {
    setFrameExportMenu(null);
  }, [state.camera.x, state.camera.y, state.camera.zoom, state.selectedCanvasId, editor.selectedPageId]);

  useEffect(() => {
    if (state.selectedId) setDetachedCommentTarget(null);
  }, [state.selectedId]);

  const annotations = useCanvasAnnotations({
    client,
    project,
    topology: state.topology,
    onRefresh: state.refresh,
  });
  const [annotationTool, setAnnotationTool] = useState<
    AnnotationValue["kind"] | null
  >(null);

  const exitPencilMode = useCallback(() => {
    setPencilMode(false);
    setPencilEraser(false);
    setPencilStrokes([]);
    setPencilComposerOpen(false);
  }, []);

  const playMode = editor.mode === "view";
  const placingComment =
    editor.mode === "comment" &&
    !editor.panMode &&
    !editor.regionMode &&
    !pencilMode;
  const { closeComment, changeMode: changeEditorMode } = editor;
  const exitCommentMode = useCallback(() => {
    setDetachedCommentTarget(null);
    closeComment();
    changeEditorMode("inspect", false);
  }, [closeComment, changeEditorMode]);

  function clearCanvasSelection() {
    annotations.clearSelection();
    live.hover(null);
    editor.clearCanvasSelection();
    window.getSelection()?.removeAllRanges();
    setClearSerial((count) => count + 1);
  }

  function clearSelectionFromBackground() {
    if (editor.mode === "comment" && !editor.threadId && editor.target && editor.current.record)
      setDetachedCommentTarget({ target: editor.target, record: editor.current.record, scroll: editor.commentScroll });
    clearCanvasSelection();
  }

  function selectArtboard(id: string) {
    if (!annotations.clearSelection()) return false;
    setDetachedCommentTarget(null);
    setAnnotationTool(null);
    editor.selectArtboard(id);
    editor.current.retry(id);
    return true;
  }

  const focusArtboard = useCallback((id: string, instant = false) => {
    if (!selectArtboard(id)) return false;
    requestFlyTo(id, instant);
    return true;
  }, [requestFlyTo, selectArtboard]);

  const approvals = useApprovalsPanel({
    client, project, topology: state.topology,
    onApplyApproval: state.applyApprovalUpdate, enqueueMutation: state.enqueueMutation,
    onSelectArtboard: selectArtboard, onFlyTo: requestFlyTo,
    onBeforeOpen: useCallback(() => { editor.setInspectorOpen(false); }, [editor]),
  });

  const wasRightDragRef = useRef(false);
  const fitAllRef = useRef<(() => void) | null>(null);

  const [moveMode, setMoveMode] = useState(false);
  const commands = useArtboardCommands({
    client, state, project, clearSelection: clearCanvasSelection, notice: editor.setNotice,
    select: selectCreatedArtboard,
  });
  function selectCreatedArtboard(boardId: string, pageId: string) {
    const page = state.topology.pages.find(entry => entry.value.id === pageId)?.value;
    if (page) state.selectArtboardSelection(boardId, page.canvasId, pageId);
  }
  const placement = useCanvasPlacement({
    client,
    project,
    topology: state.topology,
    scene: editor.scene,
    camera: state.camera,
    selectedCanvasId: state.selectedCanvasId,
    selectedPageId: editor.selectedPageId,
    selectedArtboard: editor.artboard,
    commands, enqueueMutation: state.enqueueMutation, editArtboardProperties: state.editArtboardProperties,
    onSelectArtboard: selectArtboard,
    onSelectCreatedArtboard: selectCreatedArtboard,
    onApplyArtboardEdit: state.applyArtboardEdit,
    onRefresh: state.refresh,
    onNotice: editor.setNotice,
  });

  const changeMode = useCallback(
    (
      mode: Parameters<typeof editor.changeMode>[0],
      openPanel = editor.inspectorOpen,
    ) => {
      setMoveMode(false);
      setAnnotationTool(null);
      exitPencilMode();
      if (mode === "view") {
        editor.setSidebarOpen(false);
        editor.setInspectorOpen(false);
        approvals.close();
        setDetachedCommentTarget(null);
        closeComment();
        changeEditorMode("view", false);
        return;
      }
      if (mode !== "comment") setDetachedCommentTarget(null);
      if (mode === "comment" && placingComment) {
        exitCommentMode();
        return;
      }
      if (editor.threadId) closeComment();
      changeEditorMode(mode, openPanel);
    },
    [approvals, changeEditorMode, closeComment, editor, exitCommentMode, exitPencilMode, placingComment],
  );

  useEffect(() => {
    if (!annotations.selection) return;
    setDetachedCommentTarget(null);
    editor.closeComment();
    setAnnotationTool(null);
    exitPencilMode();
  }, [
    annotations.selection?.pageId,
    annotations.selection?.id,
    editor.closeComment,
    exitPencilMode,
  ]);

  const enterPencilMode = useCallback(() => {
    if (!client.can("design_create_comment") || playMode) return;
    setAnnotationTool(null);
    setDetachedCommentTarget(null);
    editor.setPanMode(false);
    editor.setRegionMode(false);
    editor.setMode("inspect");
    editor.closeComment();
    setPencilMode(true);
    setPencilEraser(false);
  }, [client, editor, playMode]);

  const movingArtboards = moveMode && !playMode && editor.mode === "inspect" && !editor.panMode &&
    !editor.regionMode && !pencilMode && !annotationTool && !placement.ghost;
  function toggleMoveTool() {
    changeMode("inspect", false);
    placement.cancelGhost();
    closeComment();
    setMoveMode(!movingArtboards);
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector("dialog[open]")
      )
        return;

      if (event.key === "Escape") {
        const popover = Object.hasOwn(HTMLElement.prototype, "popover")
          ? document.querySelector<HTMLElement>(":popover-open")
          : null;
        if (popover) {
          // A forwarded preview key has no browser light-dismiss action.
          if (!event.isTrusted) popover.hidePopover();
          return;
        }
        event.preventDefault();
        if (placement.ghost) {
          placement.cancelGhost();
          return;
        }
        if (pencilComposerOpen) {
          setPencilComposerOpen(false);
          return;
        }
        if (annotations.editing) {
          annotations.cancel();
          return;
        }
        if (approvals.open) {
          approvals.close();
          return;
        }
        if (editor.sidebarOpen) {
          editor.setSidebarOpen(false);
        }
        if (editor.mode === "comment") {
          exitCommentMode();
          if (editor.threadId || editor.target || detachedCommentTarget) return;
        } else if (editor.mode === "view") {
          changeMode("inspect", false);
        }
        if (pencilMode) exitPencilMode();
        setAnnotationTool(null);
        setDetachedCommentTarget(null);
        editor.setInspectorOpen(false);
        clearCanvasSelection();
        return;
      }

      if (isTypingTarget(event.composedPath()[0] ?? event.target)) return;

      const target = event.composedPath()[0] ?? event.target;
      const inOverlay = target instanceof Element && target.closest("[role='dialog'], [data-canvas-overlay]");
      const guarded = Boolean(inOverlay) || playMode || editor.mode !== "inspect" || Boolean(editor.node || editor.target ||
        pencilComposerOpen || annotations.editing || placement.ghost ||
        document.querySelector("[role='menu'], :popover-open:not([role='tooltip']), .comment-composer"));
      if (!guarded && !event.repeat && !event.altKey && !event.shiftKey) {
        if (event.key === "Delete" && !event.ctrlKey && !event.metaKey && editor.artboard && commands.canDelete) {
          event.preventDefault();
          void commands.remove(editor.artboard);
          return;
        }
        if ((event.ctrlKey || event.metaKey) && (event.code === "KeyZ" || event.key.toLowerCase() === "z") && commands.undo()) {
          event.preventDefault();
          return;
        }
      }

      if (!playMode && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        event.code === "KeyM" && client.can("design_set_artboard_appearance")) {
        toggleMoveTool();
        event.preventDefault();
        return;
      }

      if (!playMode && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        const modKey = event.key.toLowerCase();
        if ((modKey === "c" || modKey === "с") && editor.artboard && !window.getSelection()?.toString()) {
          event.preventDefault();
          placement.copyArtboard(editor.artboard);
          return;
        }
        if ((modKey === "v" || modKey === "м") && placement.canDuplicate && placement.hasClipboard()) {
          if (document.querySelector("[data-review-composer]")) return;
          event.preventDefault();
          void placement.pasteArtboard();
          return;
        }
        if ((modKey === "d" || modKey === "в") && editor.artboard && placement.canDuplicate) {
          event.preventDefault();
          void placement.duplicateNearby(editor.artboard);
          return;
        }
        if (modKey === "0") {
          event.preventDefault();
          state.setCamera((prev) => ({ ...prev, zoom: 1 }));
          return;
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "Enter" && pencilMode && !pencilComposerOpen && pencilStrokes.length > 0) {
        event.preventDefault();
        setPencilComposerOpen(true);
        return;
      }

      if (playMode) return;

      const key = event.key.toLowerCase();
      if (pencilMode) {
        if (key === "e" || key === "у") {
          event.preventDefault();
          setPencilEraser((value) => !value);
          return;
        }
        const swatchIdx = Number(key) - 1;
        const swatch = swatchIdx >= 0 && swatchIdx < DRAWING_COLORS.length ? DRAWING_COLORS[swatchIdx] : undefined;
        if (swatch) {
          event.preventDefault();
          setPencilColor(swatch.token);
          setPencilEraser(false);
          return;
        }
      }

      if (key === "v" || key === "м") {
        event.preventDefault();
        changeMode("inspect");
      } else if (key === "h" || key === "р") {
        event.preventDefault();
        setAnnotationTool(null);
        exitPencilMode();
        editor.setPanMode(!editor.panMode);
        editor.setRegionMode(false);
      } else if ((key === "t" || key === "е") && !annotations.readOnly && editor.selectedPageId && !annotations.busy) {
        event.preventDefault();
        exitPencilMode();
        setAnnotationTool((curr) => (curr === "text" ? null : "text"));
      } else if ((key === "n" || key === "т") && !annotations.readOnly && editor.selectedPageId && !annotations.busy) {
        event.preventDefault();
        exitPencilMode();
        setAnnotationTool((curr) => (curr === "note" ? null : "note"));
      } else if ((key === "c" || key === "с") && client.can("design_create_comment")) {
        event.preventDefault();
        exitPencilMode();
        if (placingComment) closeComment();
        changeMode(placingComment ? "inspect" : "comment", editor.inspectorOpen);
      } else if ((key === "p" || key === "з") && client.can("design_create_comment")) {
        event.preventDefault();
        if (pencilMode) exitPencilMode();
        else enterPencilMode();
      } else if (key === "f" || key === "а") {
        event.preventDefault();
        setAnnotationTool(null);
        exitPencilMode();
        placement.cancelGhost();
        setDetachedCommentTarget(null);
        editor.setRegionMode(!editor.regionMode);
        editor.setPanMode(false);
        editor.setMode("comment");
        editor.closeComment();
      } else if ((key === "a" || key === "ф") && placement.canCreate) {
        event.preventDefault();
        setAnnotationTool(null);
        exitPencilMode();
        setDetachedCommentTarget(null);
        editor.setPanMode(false);
        editor.setRegionMode(false);
        editor.setMode("inspect");
        editor.closeComment();
        if (placement.ghost?.kind === "create") placement.cancelGhost();
        else placement.startCreateArtboard();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [
    annotations,
    approvals,
    changeMode,
    clearCanvasSelection,
    client,
    detachedCommentTarget,
    editor,
    enterPencilMode,
    exitCommentMode,
    exitPencilMode,
    pencilComposerOpen,
    pencilMode,
    pencilStrokes.length,
    placement,
    placingComment,
    playMode,
    commands,
    toggleMoveTool,
    state,
  ]);

  async function refreshProject() {
    const refreshed = await state.refresh();
    if (refreshed) editor.current.retry();
    return refreshed;
  }

  const transitions = useScreenTransitions({
    client, project, topology: state.topology, mode: editor.mode,
    onApplyTransitions: state.applyTransitionUpdate, enqueueMutation: state.enqueueMutation,
    onFocusArtboard: focusArtboard, onNotice: editor.setNotice,
  });
  const artboardName = useCallback(
    (id: string) => state.topology.artboards.find(({ value }) => value.id === id)?.value.name,
    [state.topology.artboards],
  );

  const cancelPendingPinTrack = useCallback(() => {
    pendingPinTrackRef.current = null;
    setFlyToRequest(null);
  }, []);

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
      state.renderRevision,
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
  }, [editor.current.frames, requestFlyTo, state.renderRevision]);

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
        state.renderRevision,
      );
      const initialTarget =
        verified ??
        commentLiveArtboardPin(
          item,
          editor.current.frames,
          contextsRef.current,
          state.renderRevision,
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
    [editor, exitPencilMode, requestFlyTo, state.renderRevision, state.topology.artboards],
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

  const handlePlayFrame = useCallback(
    (artboardId: string) => {
      exitPencilMode();
      placement.cancelGhost();
      setFrameExportMenu(null);
      selectArtboard(artboardId);
      setFullscreenArtboardId(artboardId);
    },
    [exitPencilMode, placement, selectArtboard],
  );

  function isBlankArtboard(id: string) {
    const record = editor.current.frames.get(id)?.record;
    return state.topology.emptySketchIds?.includes(id) === true || (record ? record.emptySketch === true : commands.latestBlankId === id);
  }
  function selectFrame(artboardId: string) {
    if (shouldOpenArtboardProperties(artboardId)) openPropertiesFor(artboardId);
    else selectArtboard(artboardId);
  }
  function shouldOpenArtboardProperties(artboardId: string) {
    return (publicSandbox && editor.mode === "inspect") || isBlankArtboard(artboardId);
  }
  function openPropertiesFor(artboardId: string) {
    if (selectArtboard(artboardId)) showArtboardProperties();
  }
  function showArtboardProperties() {
    approvals.close();
    editor.setPanel("inspect");
    editor.setInspectorOpen(true);
  }

  const contextMenus = useWorkbenchContextMenus({
    client,
    project,
    topology: state.topology,
    comments: state.comments,
    camera: state.camera,
    setCamera: state.setCamera,
    placement,
    approvals,
    onPlayFrame: handlePlayFrame,
    onFocusArtboard: focusArtboard,
    onOpenProperties: openPropertiesFor,
    onFitAll: () => fitAllRef.current?.(),
    onRefreshComments: (change) => state.refreshComments(change as Thread | string | undefined),
    onNotice: editor.setNotice,
    wasRightDrag: () => wasRightDragRef.current,
  });

  const handleExportFrame = useCallback(
    (artboardId: string, trigger: HTMLButtonElement) => {
      if (!client.can("design_export")) return;
      setFrameExportMenu((current) =>
        current?.artboardId === artboardId ? null : { artboardId, trigger },
      );
    },
    [client],
  );

  const inspectorVisible = !playMode && editor.inspectorOpen && editor.panel === "inspect";
  const discussionsVisible = !playMode && editor.inspectorOpen && editor.panel === "comments";
  const approvalsVisible = !playMode && approvals.open;

  function refreshDiscussion(change?: Thread | string) {
    if (typeof change === "object" && change.drawingGeometry && change.status === "resolved" &&
        change.id === activeThreadIdRef.current) closeComment();
    return state.refreshComments(change);
  }

  return (
    <div
      className={`app-shell canvas-view ${playMode ? "play-mode" : ""} ${inspectorVisible ? "properties-open" : ""} ${discussionsVisible ? "discussions-open" : ""} ${approvalsVisible ? "approvals-open" : ""}`}
    >
      <ProjectHeader
        client={client}
        project={project}
        topology={state.topology}
        selectedCanvasId={state.selectedCanvasId}
        selectedPageId={editor.selectedPageId}
        artboard={editor.artboard}
        playMode={playMode}
        onRename={(name, expectedRevision) => state.rename({ kind: "project", name, expectedRevision })}
        onBackgroundClick={clearSelectionFromBackground}
        onCanvasSelect={(id) => {
          exitPencilMode();
          editor.selectCanvas(id);
        }}
        commentMode={placingComment}
        commentsOpen={discussionsVisible}
        approvalsOpen={approvalsVisible}
        pendingApprovalsCount={approvals.sections.counts.pending_approval}
        onApprovals={approvals.toggle}
        onCommentPlace={() => {
          if (!client.can("design_create_comment") || playMode) return;
          exitPencilMode();
          if (placingComment) closeComment();
          changeMode(placingComment ? "inspect" : "comment", editor.inspectorOpen);
          editor.setPanel(editor.panel);
        }}
        onProjects={onProjects}
        onComments={() => {
          if (playMode) return;
          editor.setPanel("comments");
          const next = !discussionsVisible;
          if (next) approvals.close();
          editor.setInspectorOpen(next);
        }}
      />
      <main className="editor-center">
        {state.error && (
          <div className="global-error" role="alert">
            {state.error}
            <Button variant="ghost" onClick={() => void refreshProject()}>
              {localized("Повторить")}</Button>
          </div>
        )}
        {editor.notice && (
          <div className="global-notice" role="status">
            {editor.notice}
            <Button
              variant="ghost"
              icon="close"
              aria-label={localized("Скрыть сообщение")}
              onClick={() => editor.setNotice("")}
            />
          </div>
        )}
        {!playMode && (
          <CanvasNavPanel
            client={client}
            project={project}
            topology={state.topology}
            canvasId={state.selectedCanvasId}
            pageId={editor.selectedPageId}
            selectedArtboardId={state.selectedId}
            open={editor.sidebarOpen}
            onToggle={editor.setSidebarOpen}
            onCanvas={(id) => {
              if (!annotations.clearSelection()) return;
              setAnnotationTool(null);
              exitPencilMode();
              editor.selectCanvas(id);
            }}
            onPage={(id) => {
              if (!annotations.clearSelection()) return;
              setAnnotationTool(null);
              exitPencilMode();
              editor.selectPage(id);
            }}
            onSelectArtboard={(id) => {
              if (focusArtboard(id) && shouldOpenArtboardProperties(id)) showArtboardProperties();
            }}
            onRenameCanvas={(canvasId, name, expectedRevision) => state.rename({ kind: "canvas", canvasId, name, expectedRevision })}
            onRefresh={refreshProject}
            onNotice={editor.setNotice}
          />
        )}
        <Workspace
          scene={editor.scene}
          records={editor.current.frames} observeFrame={editor.current.observeFrame}
          selected={editor.artboard} record={editor.current.record}
          mode={editor.mode} onMode={changeMode}
          placingAnnotation={!playMode && Boolean(annotationTool && editor.selectedPageId && !annotations.busy)}
          hasAnnotationDraft={Boolean(annotations.draft)}
          onPlaceAnnotation={(position) => {
            if (annotations.readOnly || playMode) return;
            const group = editor.scene.groups.find((g) => g.page.id === editor.selectedPageId);
            if (!annotationTool || !group) return;
            void annotations.create(group.page.id, annotationTool, { x: position.x - group.offset.x, y: position.y - group.offset.y })
              .then((saved) => { if (saved) setAnnotationTool(null); });
          }}
          savedDrawingLayer={
            !playMode ? (
              <SavedDrawingOverlays
                scene={editor.scene}
                comments={state.comments}
                showAll={placingComment || pencilMode || discussionsVisible}
                activeThreadId={editor.threadId}
                hoveredThreadId={discussionsVisible ? hoveredDrawingThreadId : null}
                onSelectThread={openDiscussionThread}
              />
            ) : null
          }
          drawingSurface={
            !playMode ? (
              <PencilDrawingSurface
                active={pencilMode}
                eraser={pencilEraser}
                color={pencilColor}
                strokes={pencilStrokes}
                setStrokes={setPencilStrokes}
                composerOpen={pencilComposerOpen}
                onCloseComposer={() => setPencilComposerOpen(false)}
                onFinished={(created) => {
                  exitPencilMode();
                  void state.refreshComments(created);
                  editor.chooseThread(created);
                }}
                camera={state.camera}
                scene={editor.scene}
                client={client}
                project={project}
                selectedArtboardId={state.selectedId}
                isBlankArtboard={isBlankArtboard}
                getRender={id => editor.current.frames.get(id)?.record}
              />
            ) : null
          }
          annotationLayer={(onBounds) => (
            <CanvasAnnotations groups={editor.scene.groups} zoom={state.camera.zoom}
              enabled={editor.mode === "inspect" && !editor.panMode && !editor.regionMode && !pencilMode}
              controller={annotations} onBounds={onBounds} />
          )}
          settingsOpen={inspectorVisible}
          onSettingsToggle={() => {
            if (playMode) return;
            editor.setPanel("inspect");
            const next = !inspectorVisible;
            if (next) approvals.close();
            editor.setInspectorOpen(next);
          }}
          regionMode={editor.regionMode}
          panMode={editor.panMode}
          camera={state.camera}
          setCamera={state.setCamera}
          selectedNode={editor.node}
          onSelect={selectFrame}
          onCloneFrame={placement.canDuplicate ? (id) => {
            const source = state.topology.artboards.find(({ value }) => value.id === id)?.value;
            if (source) {
              setAnnotationTool(null);
              exitPencilMode();
              placement.startCloneArtboard(source, "full");
            }
          } : undefined}
          onStartDragFrame={(id, event) => {
            const source = state.topology.artboards.find(({ value }) => value.id === id)?.value;
            if (!source) return;
            const blankHeader = event.currentTarget.matches(".artboard-label") && event.target instanceof Element &&
              !event.target.closest(".frame-title, .artboard-reference-badge");
            placement.startDragArtboard(source, event, blankHeader ? clearSelectionFromBackground : selectFrame, !blankHeader);
          }}
          moveArtboards={movingArtboards}
          preparingArtboardId={state.pendingArtboardId}
          showDotGrid={placement.showDotGrid}
          onToggleDotGrid={placement.toggleDotGrid}
          ghostPlacement={placement.ghost}
          dragGuides={placement.dragGuides}
          onPointerCanvasMove={placement.updatePointer}
          onConfirmGhost={(point, bypass) => void placement.confirmGhostPlacement(point, bypass)}
          onPreviewContextMenu={contextMenus.openFromPreview}
          wasRightDragRef={wasRightDragRef}
          fitAllRef={fitAllRef}
          onPlayFrame={handlePlayFrame}
          onExportFrame={client.can("design_export") ? handleExportFrame : undefined}
          exportArtboardId={frameExportMenu?.artboardId}
          contextsRef={contextsRef}
          onContextReady={handleContextReady}
          onUserCameraAction={cancelPendingPinTrack}
          clearSerial={clearSerial}
          onClearSelection={clearSelectionFromBackground}
          onNode={(node, context) => {
            if (!annotations.clearSelection()) return false;
            setDetachedCommentTarget(null);
            setAnnotationTool(null);
            const selectingFrame = publicSandbox && editor.mode === "inspect" && context.record.artboardId !== state.selectedId;
            if (!editor.selectPreviewNode(selectingFrame ? null : node, context)) return false;
            if (selectingFrame) showArtboardProperties();
            return !selectingFrame;
          }}
          onTree={editor.setNodes}
          onRegion={(rect, context) => {
            if (!annotations.clearSelection()) return;
            setDetachedCommentTarget(null);
            setAnnotationTool(null);
            editor.chooseRegion(rect, context);
          }}
          onGestureEscape={exitCommentMode}
          selectRequest={editor.selectRequest}
          onDiagnostic={editor.setNotice}
          onScroll={editor.setScroll}
          busy={editor.current.busy}
          error={editor.current.error}
          live={live}
          pinnedFrameIds={[editor.target?.artboardId, detachedCommentTarget?.target.artboardId, editor.threadArtboardId, fullscreenArtboardId ?? undefined]}
          flyToRequest={flyToRequest}
          onFlyToConsumed={consumeFlyTo}
          approvals={approvals}
          transitions={transitions}
          commentLayer={(contexts) =>
            !playMode ? (
              <CommentLayer
                client={client}
                project={project}
                renderRevision={state.renderRevision}
                comments={state.comments}
                submissions={commentSubmissions}
                panelOpen={inspectorVisible || discussionsVisible || approvalsVisible}
                scene={editor.scene}
                camera={state.camera}
                records={editor.current.frames}
                contexts={contexts}
                record={editor.current.record}
                initialBody={detachedCommentTarget?.body}
                draftObservation={editor.target ? null : detachedCommentTarget?.record ?? null}
                target={editor.target ?? (editor.mode === "comment" ? detachedCommentTarget?.target ?? null : null)}
                scope={editor.scope}
                onScope={editor.setScope}
                pending={editor.inspected.pending}
                scroll={editor.target ? editor.commentScroll : detachedCommentTarget?.scroll ?? editor.commentScroll}
                threadId={editor.threadId}
                artboardName={artboardName}
                onThread={(thread) => { setDetachedCommentTarget(null); editor.chooseThread(thread); }}
                onRefresh={refreshDiscussion}
                onClose={() => { setDetachedCommentTarget(null); editor.closeComment(); }}
                onEscape={editor.mode === "comment" ? exitCommentMode : closeComment}
                showSavedComments={placingComment}
                showComposer={
                  client.can("design_create_comment") &&
                  editor.mode === "comment" &&
                  !editor.regionMode &&
                  !pencilMode
                }
              />
            ) : null
          }
        />
        {!playMode && (
          <Toolbar
            client={client}
            mode={editor.mode}
            onMode={changeMode}
            annotationTool={annotationTool}
            canCreateAnnotation={
              !annotations.readOnly &&
              Boolean(editor.selectedPageId) &&
              !annotations.busy
            }
            onAnnotationTool={(kind) => {
              if (annotations.readOnly) return;
              exitPencilMode();
              setAnnotationTool(annotationTool === kind ? null : kind);
              setDetachedCommentTarget(null);
              editor.setMode("inspect");
              editor.setPanMode(false);
              editor.setRegionMode(false);
              editor.setPanel("inspect");
              editor.closeComment();
            }}
            moveMode={movingArtboards}
            onMove={client.can("design_set_artboard_appearance") ? toggleMoveTool : undefined}
            panMode={editor.panMode}
            onPan={() => {
              setMoveMode(false);
              setAnnotationTool(null);
              exitPencilMode();
              editor.setPanMode(!editor.panMode);
              editor.setRegionMode(false);
            }}
            regionMode={editor.regionMode}
            onRegion={() => {
              setAnnotationTool(null);
              exitPencilMode();
              setDetachedCommentTarget(null);
              editor.setRegionMode(!editor.regionMode);
              editor.setPanMode(false);
              editor.setMode("comment");
              editor.closeComment();
            }}
            pencilMode={pencilMode}
            pencilEraser={pencilEraser}
            pencilColor={pencilColor}
            pencilStrokeCount={pencilStrokes.length}
            onPencilToggle={() => {
              if (pencilMode) exitPencilMode();
              else enterPencilMode();
            }}
            onPencilEraserToggle={() => setPencilEraser((value) => !value)}
            onPencilColor={(color) => {
              setPencilColor(color);
              setPencilEraser(false);
            }}
            onPencilConfirm={() => {
              if (pencilStrokes.length > 0) setPencilComposerOpen(true);
            }}
            onPencilCancel={exitPencilMode}
            addingArtboard={placement.ghost?.kind === "create"}
            canCreateArtboard={placement.canCreate}
            onAddArtboard={() => {
              setMoveMode(false);
              setAnnotationTool(null);
              exitPencilMode();
              setDetachedCommentTarget(null);
              editor.setPanMode(false);
              editor.setRegionMode(false);
              editor.setMode("inspect");
              editor.closeComment();
              if (placement.ghost?.kind === "create") placement.cancelGhost();
              else placement.startCreateArtboard();
            }}
          />
        )}
      </main>
      {inspectorVisible && (
        <MinimalInspector
          client={client}
          state={state}
          editor={editor}
          annotations={annotations}
          transitions={transitions}
          liveStyles={live.state.styles}
        />
      )}
      {discussionsVisible && (
        <DiscussionsPanel
          client={client}
          project={project}
          comments={state.comments}
          threadId={editor.threadId}
          artboardName={artboardName}
          onOpenThread={openDiscussionThread}
          onDrawingHover={setHoveredDrawingThreadId}
          onRefresh={refreshDiscussion}
          onDeletedThread={(deletedId) => {
            if (editor.threadId === deletedId) editor.closeComment();
          }}
          onMore={state.loadMoreComments}
          onClose={() => editor.setInspectorOpen(false)}
        />
      )}
      {approvalsVisible && (
        <ApprovalsPanel
          client={client}
          workingCopyId={project.workingCopyId}
          sections={approvals.sections}
          selectedId={state.selectedId}
          canEdit={approvals.canEdit}
          busy={approvals.busy}
          error={approvals.error}
          onFocusArtboard={approvals.focusArtboard}
          onSetStatus={approvals.setStatus}
          onClose={approvals.close}
        />
      )}
      {!playMode && frameExportMenu && (
        <FrameExportPopover
          key={frameExportMenu.artboardId}
          client={client}
          project={project}
          artboardId={frameExportMenu.artboardId}
          trigger={frameExportMenu.trigger}
          onClose={() => setFrameExportMenu(null)}
        />
      )}
      {fullscreenArtboardId && (() => {
        const fsBoard = state.topology.artboards.find(
          ({ value }) => value.id === fullscreenArtboardId,
        )?.value;
        if (!fsBoard) return null;
        return (
          <FullscreenPlayOverlay
            artboard={fsBoard}
            render={editor.current.frames.get(fsBoard.id)}
            transitions={transitions}
            onNavigateArtboard={(targetId) => {
              selectArtboard(targetId);
              setFullscreenArtboardId(targetId);
            }}
            onDiagnostic={editor.setNotice}
            onClose={() => setFullscreenArtboardId(null)}
          />
        );
      })()}
    </div>
  );
}
