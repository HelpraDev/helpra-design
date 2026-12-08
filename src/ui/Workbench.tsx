import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { TouchRecentInput } from "../contracts/recents.js";
import type { Thread } from "../contracts/review.js";
import { useApprovalsPanel } from "./approvals/useApprovalsPanel.js";
import { useReviewPanelView } from "./approvals/reviewPanelView.js";
import { isCommentPlacementActive } from "./commentState.js";
import type { DrawingTool } from "./drawing/shapePoints.js";
import { useCanvasSurface } from "./external/canvas-surface.js";
import { hasProjectPermission } from "./external/useProjectAccess.js";
import { FullscreenPlayOverlay } from "./FullscreenPlayOverlay.js";
import { registerLocalizedCopy } from "./localizedCopy.js";
import { localizedCopySystem } from "./localizedCopySystem.js";
import { commentMarkerNodes } from "./previewMarkerRects.js";
import { publicSandbox } from "./publicSandbox.js";
import { useScreenTransitions } from "./transitions/useScreenTransitions.js";
import { useArtboardCommands } from "./useArtboardCommands.js";
import { useArtboardSelection } from "./useArtboardSelection.js";
import { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import { useCanvasPlacement } from "./useCanvasPlacement.js";
import { useCommentPool } from "./useCommentPool.js";
import { useCommentSubmissions } from "./useCommentSubmissions.js";
import { useDiscussionContextMenu } from "./useDiscussionContextMenu.js";
import { useLiveInspection } from "./useLiveInspection.js";
import { useWorkbench } from "./useWorkbench.js";
import { useWorkbenchCamera, useWorkbenchCanvasVisit, useWorkbenchOpeningCamera } from "./useWorkbenchCamera.js";
import { useWorkbenchContextMenus } from "./useWorkbenchContextMenus.js";
import { useWorkbenchDiscussionPins } from "./useWorkbenchDiscussionPins.js";
import { useWorkbenchDrawing } from "./useWorkbenchDrawing.js";
import { useWorkbenchFrameExport } from "./useWorkbenchFrameExport.js";
import { useWorkbenchFullscreen } from "./useWorkbenchFullscreen.js";
import { useWorkbenchKeyboard } from "./useWorkbenchKeyboard.js";
import { WorkbenchCanvas } from "./WorkbenchCanvas.js";
import { WorkbenchChrome } from "./WorkbenchChrome.js";
import { WorkbenchPanels } from "./WorkbenchPanels.js";
import { WorkbenchToolbar } from "./WorkbenchToolbar.js";
import type { DetachedCommentTarget, WorkbenchProject, WorkbenchProjectState } from "./workbenchTypes.js";

registerLocalizedCopy(localizedCopySystem);

export function Workbench({
  client,
  project,
  state,
  onProjects,
  onVisit,
  onOpenSystem,
}: WorkbenchProject & {
  state: WorkbenchProjectState;
  onProjects: () => void;
  onOpenSystem: (systemId: string) => void;
  onVisit: (input: TouchRecentInput) => void;
}) {
  const { visible } = useCanvasSurface();
  const camera = useWorkbenchCamera(state);
  const { flyToRequest, requestFlyTo, consumeFlyTo } = camera;
  const live = useLiveInspection();
  const { fullscreenArtboard, fullscreenArtboardId, fullscreenOpener, setFullscreenArtboardId } = useWorkbenchFullscreen(state);
  const commentGeneration = useRef(0);
  const workbenchRoot = useRef<HTMLDivElement>(null);
  const cancelCommentAutoOpen = useCallback(() => { commentGeneration.current += 1; }, []);
  const editor = useWorkbench(client, project, state, live.state.tree, requestFlyTo, cancelCommentAutoOpen, fullscreenArtboard);
  useWorkbenchCanvasVisit({ visible, project, state, pageId: editor.selectedPageId, onVisit });
  const openingCameraPending = useWorkbenchOpeningCamera(state, editor.threadArtboardId, camera);
  const [detachedCommentTarget, setDetachedCommentTarget] = useState<DetachedCommentTarget | null>(null);
  const clearDetachedCommentTarget = useCallback(() => setDetachedCommentTarget(null), []);
  const drawing = useWorkbenchDrawing(cancelCommentAutoOpen);
  const { pencilMode, pencilEraser, pencilTool, pencilComposerOpen, pencilItems, beforeGesture, drawingRedo,
    drawingText, dispatchDrawing, exitPencilMode, closeDrawingComposer,
    confirmDrawing, toggleDrawingEraser, changeDrawingColor } = drawing;
  const [hoveredThreadId, setHoveredThreadId] = useState<string | null>(null);
  const [commentPoolFilter, setCommentPoolFilter] = useState("");
  const { frameExportMenu, closeFrameExport, handleExportFrame } = useWorkbenchFrameExport(client, state, editor.selectedPageId);
  const [clearSerial, setClearSerial] = useState(0);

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

  const playMode = editor.mode === "view";
  const threadCardOpen = !playMode && editor.activeThreadPresent;
  const { closeComment, changeMode: changeEditorMode } = editor;
  const clearComment = useCallback(() => {
    setDetachedCommentTarget(null);
    closeComment();
  }, [closeComment]);
  const dismissComment = useCallback(() => {
    cancelCommentAutoOpen();
    clearComment();
    // A preview can highlight the pick before its reply reaches the editor.
    setClearSerial((count) => count + 1);
  }, [cancelCommentAutoOpen, clearComment]);
  const exitCommentMode = useCallback(() => {
    dismissComment();
    changeEditorMode("inspect", false);
  }, [dismissComment, changeEditorMode]);

  function clearSingleSelection(dismissThread = false) {
    annotations.clearSelection();
    live.hover(null);
    editor.clearCanvasSelection(dismissThread);
    window.getSelection()?.removeAllRanges();
    setClearSerial((count) => count + 1);
  }
  function clearCanvasSelection(dismissThread = false) {
    artboardSelection.clear();
    clearSingleSelection(dismissThread);
  }

  function clearSelectionFromBackground() {
    cancelCommentAutoOpen();
    closeDrawingComposer();
    if (editor.mode === "comment" && !editor.threadId && editor.target && editor.current.record)
      setDetachedCommentTarget({ id: editor.draftId, target: editor.target, record: editor.draftObservation ?? editor.current.record,
        scroll: editor.commentScroll, pick: editor.commentPick, regionScreenshot: editor.regionScreenshot });
    clearCanvasSelection(true);
  }

  function selectArtboard(id: string) {
    if (!annotations.clearSelection()) return false;
    closeDrawingComposer();
    artboardSelection.clear();
    setDetachedCommentTarget(null);
    setAnnotationTool(null);
    editor.selectArtboard(id);
    editor.current.retry(id);
    return true;
  }
  const artboardSelection = useArtboardSelection(editor.scene, editor.selectedPageId, state.selectedId, clearSingleSelection, selectArtboard);
  const groupFrames = artboardSelection.frames;

  const focusArtboard = useCallback((id: string, instant = false) => {
    if (!selectArtboard(id)) return false;
    requestFlyTo(id, instant);
    return true;
  }, [requestFlyTo, selectArtboard]);

  const closeDiscussions = useCallback(() => {
    if (editor.panel === "comments" && editor.activeThreadIsClosed) closeComment();
    editor.setInspectorOpen(false);
    setCommentPoolFilter("");
  }, [editor.panel, editor.activeThreadIsClosed, editor.setInspectorOpen, closeComment]);

  const { view: reviewView, displayedView: displayedReview, setView: onReviewView } = useReviewPanelView(project.workingCopyId);
  const approvals = useApprovalsPanel({
    client, project, topology: state.topology,
    workflowChanges: state.workflowChanges, view: reviewView, setView: onReviewView,
    onApplyApproval: state.applyApprovalUpdate, enqueueMutation: state.enqueueMutation,
    selectedArtboardId: state.selectedId, onSelectArtboard: selectArtboard, onFlyTo: requestFlyTo,
    onBeforeOpen: closeDiscussions,
    observedRenderId: useCallback((id: string) => {
      const record = editor.current.frames.get(id)?.record;
      return record?.status === "ready" ? record.renderId : undefined;
    }, [editor]),
  });

  const wasRightDragRef = useRef(false);
  const fitAllRef = useRef<(() => void) | null>(null);

  const [moveMode, setMoveMode] = useState(false);
  const commands = useArtboardCommands({
    client, state, project, clearSelection: clearCanvasSelection, notice: editor.setNotice,
    select: selectCreatedArtboard,
    selectGroup: (ids, pageId) => {
      clearSingleSelection();
      if (!state.allPages) state.selectArtboardSelection('', state.selectedCanvasId, pageId);
      artboardSelection.selectCreated(ids, state.allPages ? '' : pageId);
    },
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
    cameraStore: state.cameraStore,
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
  const placingComment = isCommentPlacementActive(editor.mode, {
    pan: editor.panMode, region: editor.regionMode, drawing: pencilMode, artboardPlacement: Boolean(placement.ghost),
  });
  const composingComment = editor.mode === "comment" && !editor.regionMode && !pencilMode && !placement.ghost;
  const draftId = editor.draftId ?? detachedCommentTarget?.id;
  const draftIdentity = draftId ?? editor.node ?? editor.region;
  const currentDraft = useRef(draftIdentity);
  currentDraft.current = draftIdentity;
  function acknowledgeCommentDraft() {
    if (draftIdentity && currentDraft.current === draftIdentity) clearComment();
  }
  const commentPopupScope = JSON.stringify([project.workingCopyId, state.selectedCanvasId,
    editor.selectedPageId, clearSerial]);
  useLayoutEffect(cancelCommentAutoOpen, [
    cancelCommentAutoOpen, project.workingCopyId, visible, fullscreenArtboardId, state.selectedCanvasId,
    editor.selectedPageId, editor.mode, editor.panMode, editor.regionMode, editor.threadId, pencilMode,
    pencilComposerOpen, pencilTool, pencilEraser, annotationTool, moveMode, placement.ghost?.kind,
  ]);
  useLayoutEffect(() => {
    // Clearing the submitted draft leaves its save eligible to open.
    if (draftId || pencilItems.length || beforeGesture || drawingText.draft) cancelCommentAutoOpen();
  }, [cancelCommentAutoOpen, draftId, pencilItems, beforeGesture, drawingText.draft]);
  const commentSubmissions = useCommentSubmissions(project, commentGeneration, {
    visible: visible && !fullscreenArtboard,
    canvasId: state.selectedCanvasId,
    pageId: editor.selectedPageId,
    tool: composingComment ? "comment" : pencilMode && pencilComposerOpen ? "drawing" : null,
    draftId,
    threadId: editor.threadId,
  }, state.acknowledgeCreatedComment, (thread) => {
    if (pencilMode) exitPencilMode();
    setDetachedCommentTarget(null);
    editor.chooseThread(thread, { preserveCanvas: true });
  });
  const selectingArtboards = editor.mode === 'inspect' && !editor.panMode && !editor.regionMode && !moveMode &&
    !pencilMode && !annotationTool && !placement.ghost;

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
      if (mode === "comment") placement.cancelGhost();
      if (editor.threadId) closeComment();
      changeEditorMode(mode, openPanel);
    },
    [approvals, changeEditorMode, closeComment, editor, exitCommentMode, exitPencilMode, placement.cancelGhost, placingComment],
  );
  const toggleCommentPlacement = useCallback(() => {
    if (!client.can("design_create_comment") || !hasProjectPermission(client, "comments.write") || playMode) return;
    if (placingComment) exitCommentMode();
    else changeMode("comment", editor.inspectorOpen);
    editor.setPanel(editor.panel);
  }, [changeMode, client, editor, exitCommentMode, placingComment, playMode]);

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

  const selectDrawingTool = useCallback((tool: DrawingTool) => {
    if (!client.can("design_create_comment") || !hasProjectPermission(client, "drawing.annotate") || playMode) return;
    if (!pencilMode) {
      setAnnotationTool(null);
      setDetachedCommentTarget(null);
      setMoveMode(false);
      placement.cancelGhost();
      editor.setPanMode(false);
      editor.setRegionMode(false);
      editor.setMode("inspect");
      editor.closeComment();
    }
    drawing.selectTool(tool);
  }, [client, editor, pencilMode, placement, playMode, drawing.selectTool]);

  const movingArtboards = moveMode && !playMode && editor.mode === "inspect" && !editor.panMode &&
    !editor.regionMode && !pencilMode && !annotationTool && !placement.ghost;
  function toggleMoveTool() {
    changeMode("inspect", false);
    placement.cancelGhost();
    closeComment();
    setMoveMode(!movingArtboards);
  }

  useWorkbenchKeyboard({
    visible, fullscreen: Boolean(fullscreenArtboard), playMode, client, editor, annotations, approvals, commands, placement,
    drawing: { pencilMode, pencilComposerOpen, drawingCount: pencilItems.length, drawingRedoCount: drawingRedo.length,
      drawingGestureActive: Boolean(beforeGesture), drawingText, dispatchDrawing, closeDrawingComposer,
      exitPencilMode, confirmDrawing, selectDrawingTool, toggleDrawingEraser, changeDrawingColor },
    selection: { selectingArtboards, groupFrames, artboardSelection, clearCanvasSelection },
    workbenchRoot, dismissComment,
    clearDetachedCommentTarget: () => setDetachedCommentTarget(null),
    changeMode, exitCommentMode, toggleCommentPlacement, toggleMoveTool, setAnnotationTool,
    fitAll: () => fitAllRef.current?.(),
    setCamera: state.setCamera,
  });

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

  const { openDiscussionThread, handleContextReady, cancelPendingPinTrack, contextsRef, activeThreadIdRef } =
    useWorkbenchDiscussionPins({ state, editor, camera, exitPencilMode, setDetachedCommentTarget });

  const handlePlayFrame = useCallback(
    (artboardId: string, opener?: HTMLElement) => {
      fullscreenOpener.current = opener ?? document.querySelector<HTMLElement>(".workspace");
      exitPencilMode();
      placement.cancelGhost();
      closeFrameExport();
      setFullscreenArtboardId(artboardId);
    },
    [closeFrameExport, exitPencilMode, fullscreenOpener, placement, setFullscreenArtboardId],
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

  const { pool: commentPool, poolStatus } = useCommentPool({
    client, project, canvasId: state.selectedCanvasId, topology: state.topology,
    topologyReady: state.topologyStatus === "ready", comments: state.comments,
    onRefresh: state.refreshComments, onNotice: editor.setNotice,
  });
  const poolFilterKey = JSON.stringify([project.workingCopyId, state.selectedCanvasId]);
  const poolOnly = Boolean(commentPool && commentPoolFilter === poolFilterKey);
  const contextMenus = useWorkbenchContextMenus({
    client,
    project,
    topology: state.topology,
    comments: state.comments,
    commentPool,
    cameraStore: state.cameraStore,
    setCamera: state.setCamera,
    placement,
    approvals,
    groupCommands: commands.group,
    groupFrames,
    onSelectArtboard: selectArtboard,
    onPlayFrame: handlePlayFrame,
    onFocusArtboard: focusArtboard,
    onOpenProperties: openPropertiesFor,
    onFitAll: () => fitAllRef.current?.(),
    onRefreshComments: (change) => state.refreshComments(change as Thread | string | undefined),
    onNotice: editor.setNotice,
    wasRightDrag: () => wasRightDragRef.current,
  });

  const inspectorVisible = !playMode && editor.inspectorOpen && editor.panel === "inspect";
  const discussionsVisible = !playMode && editor.inspectorOpen && editor.panel === "comments";
  const previewedThreadId = discussionsVisible ? hoveredThreadId : null;
  const markerNodes = useMemo(() => commentMarkerNodes(state.comments, placingComment, editor.threadId, previewedThreadId),
    [state.comments, placingComment, editor.threadId, previewedThreadId]);
  const approvalsVisible = !playMode && approvals.open;

  function refreshDiscussion(change?: Thread | string) {
    if (typeof change === "object" && change.drawingGeometry && change.status === "resolved" &&
        change.id === activeThreadIdRef.current) closeComment();
    return state.refreshComments(change);
  }

  const onCommentsContextMenu = useDiscussionContextMenu({
    client,
    project,
    pageId: editor.selectedPageId,
    canvasId: state.allPages ? state.selectedCanvasId : "",
    onRefresh: refreshDiscussion,
    onNotice: editor.setNotice,
  });

  const pinnedFrameIds = useMemo(
    () => [editor.target?.artboardId, detachedCommentTarget?.target.artboardId, editor.threadArtboardId, fullscreenArtboardId ?? undefined],
    [editor.target?.artboardId, detachedCommentTarget?.target.artboardId, editor.threadArtboardId, fullscreenArtboardId],
  );

  function handleUserCameraAction() {
    if (!state.openingCameraSettled) state.markOpeningCameraSettled();
    cancelPendingPinTrack();
  }

  return <>
    <div ref={workbenchRoot}
      className={`app-shell canvas-view ${playMode ? "play-mode" : ""} ${inspectorVisible ? "properties-open" : ""} ${discussionsVisible ? "discussions-open" : ""} ${approvalsVisible ? "approvals-open" : ""}`}
      inert={Boolean(fullscreenArtboard) || undefined}
      data-update-draft={pencilMode || editor.regionMode || annotations.editing || annotations.draft ||
        (editor.mode === "comment" && !editor.threadId && (editor.target || detachedCommentTarget)) ? "" : undefined}
    >
      <WorkbenchChrome
        client={client} project={project} state={state} editor={editor} playMode={playMode}
        approvals={approvals} commands={commands} placement={placement} annotations={annotations} groupTask={contextMenus}
        navigation={{ onProjects, onOpenSystem, onReviewView, focusArtboard, shouldOpenArtboardProperties,
          showArtboardProperties, handlePlayFrame, refreshProject, clearSelectionFromBackground, setAnnotationTool, exitPencilMode }}
        discussion={{ placingComment, discussionsVisible, approvalsVisible, poolOnly, poolFilterKey, commentPool,
          setCommentPoolFilter, toggleCommentPlacement, onCommentsContextMenu, closeDiscussions, clearDetachedCommentTarget,
          cancelCommentAutoOpen }}
      >
        <WorkbenchCanvas
          client={client} project={project} state={state} editor={editor} playMode={playMode}
          approvals={approvals} transitions={transitions} annotations={annotations}
          annotationTool={annotationTool} setAnnotationTool={setAnnotationTool}
          drawing={drawing} inspectorVisible={inspectorVisible} isBlankArtboard={isBlankArtboard}
          selection={{ selectingArtboards, movingArtboards, artboardSelection, canMoveGroup: commands.group.canMove,
            selectFrame, clearSelectionFromBackground, showArtboardProperties, placement }}
          comments={{ placingComment, composingComment, discussionsVisible, approvalsVisible, previewedThreadId,
            commentPool, poolStatus, detachedCommentTarget, setDetachedCommentTarget, threadCardOpen, dismissComment,
            openDiscussionThread, commentSubmissions, commentPopupScope, draftId,
            acknowledgeCommentDraft, artboardName, refreshDiscussion, cancelCommentAutoOpen }}
          workspace={{
            openingCameraPending, onMode: changeMode, onPreviewContextMenu: contextMenus.openFromPreview, wasRightDragRef,
            fitAllRef, onPlayFrame: handlePlayFrame, focusRestoreTarget: fullscreenOpener,
            onExportFrame: client.can("design_export") ? handleExportFrame : undefined, exportArtboardId: frameExportMenu?.artboardId,
            contextsRef, onContextReady: handleContextReady, onUserCameraAction: handleUserCameraAction,
            clearSerial, live, markerNodes: playMode ? undefined : markerNodes, pinnedFrameIds,
            flyToRequest, onFlyToConsumed: consumeFlyTo,
          }}
        />
        {!playMode && <WorkbenchToolbar
          client={client} editor={editor} changeMode={changeMode} annotationTool={annotationTool}
          setAnnotationTool={setAnnotationTool} annotations={annotations} movingArtboards={movingArtboards}
          setMoveMode={setMoveMode} toggleMoveTool={toggleMoveTool} clearDetachedCommentTarget={clearDetachedCommentTarget}
          placement={placement} drawing={drawing} selectDrawingTool={selectDrawingTool}
        />}
      </WorkbenchChrome>
      <WorkbenchPanels
        client={client} project={project} state={state} editor={editor} annotations={annotations} transitions={transitions}
        moveArtboard={commands.move} liveStyles={live.state.styles} playMode={playMode} inspectorVisible={inspectorVisible}
        discussionsVisible={discussionsVisible} approvalsVisible={approvalsVisible} commentPool={commentPool} poolOnly={poolOnly}
        artboardName={artboardName} openDiscussionThread={openDiscussionThread} setHoveredThreadId={setHoveredThreadId}
        refreshDiscussion={refreshDiscussion} closeDiscussions={closeDiscussions} approvals={approvals} displayedReview={displayedReview}
        onReviewView={onReviewView} frameExportMenu={frameExportMenu} closeFrameExport={closeFrameExport}
      />
    </div>
    {fullscreenArtboard && (
      <FullscreenPlayOverlay
        key={JSON.stringify([project.workingCopyId, project.visibilityVersion])}
        artboard={fullscreenArtboard}
        approval={approvals.displayItems}
        artboards={state.topology.artboards}
        render={editor.current.frames.get(fullscreenArtboard.id)}
        onGrantExpired={editor.current.renew}
        transitions={transitions}
        onNavigateArtboard={setFullscreenArtboardId}
        onClose={() => setFullscreenArtboardId(null)}
      />
    )}
  </>;
}
