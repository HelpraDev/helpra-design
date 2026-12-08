import { useSpacePan } from "./useSpacePan.js";
import { clientCanvasPoint, pointerCanvasPoint } from "./pointerCanvasPoint.js";
import { dotGridStyle } from "./camera.js";
import { focusRevealOffset } from "./canvasFit.js";
import { useVisibleCanvasFrames } from "./useVisibleCanvasFrames.js";
import { localized } from "./localizedCopy.js";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { useCamera } from "./useCamera.js";
import { CanvasPixelGridContext, useCanvasPixelGrid } from "./useCanvasPixelGrid.js";
import { useArtboardRenderZoomStore } from "./useArtboardRenderZoom.js";
import { CanvasGestureContext } from "./canvasGesture.js";
import { useCameraFlight } from "./useCameraFlight.js";
import { COMMENT_CURSOR } from "../render/comment-cursor.constants.js";
import type { Rect } from "../contracts/common.js";
import { frameBounds, unionBounds, withAnnotationBounds } from "./scene.js";
import { Toast } from "./Toaster.js";
import { CanvasEmptyState, CanvasTopologyStatus } from "./CanvasLoading.js";
import { useCanvasOpening } from "./CanvasOpening.js";
import { useStartupOpening } from "./StartupSplash.js";
import { publicSandbox } from "./publicSandbox.js";
import { ArtboardFrame, type SharedPreviewProps } from "./ArtboardFrame.js";
import type { PreviewContext } from "./Preview.js";
import { useMountedFrames } from "./useMountedFrames.js";
import { useCanvasSurface } from './external/canvas-surface.js';
import { usePreviewPanOwner } from "./usePreviewPanOwner.js";
import { previewTreeWanted } from "./previewTreeDemand.js";
import { useContextMenu } from "./ContextMenu.js";
import { useInlineApproval } from "./approvals/useInlineApproval.js";
import { InlineApprovalPopover } from "./approvals/InlineApprovalPopover.js";
import { TransitionBackPill } from "./transitions/TransitionBackPill.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";
import { useStablePreviewCallbacks } from "./useStablePreviewCallbacks.js";
import {
  CameraArtboardDragGuides,
  CameraGhostPlacementOverlay,
  CameraSelectionOutline,
  CameraSpacingOverlay,
  CameraZoomControls,
  WorkspaceGroupLabels,
  canvasSpaceCameraStyle,
  useImperativeWorkspaceCamera,
} from "./workspaceCameraDom.js";
import type { WorkspaceProps } from "./workspace.types.js";

const BACKGROUND_CLICK_SLOP_PX = 8;

function forwardPreviewEscape() {
  // Escape from the separate preview origin must pass through the host's menu handlers first.
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}

export function Workspace({
  scene: baseScene, records, observeFrame, onGrantExpired, onPresented, selected, record, mode, onMode,
  settingsOpen, onSettingsToggle, commentLayer, savedDrawingLayer, drawingSurface, annotationLayer,
  placingAnnotation, hasAnnotationDraft, onPlaceAnnotation, regionMode, panMode, moveArtboards, preparingArtboardId, cameraStore, setCamera,
  selectedNode, onSelect, onPlayFrame, onExportFrame, exportArtboardId, clearSerial, onClearSelection, contextsRef, onContextReady, onUserCameraAction, onNode, onTree, onRegion,
  selectRequest, onDiagnostic, onScroll, busy, error, live, commentDraftOpen, markerNodes, pinnedFrameIds = [],
  flyToRequest, onFlyToConsumed, approvals, transitions, openingCameraPending,
  showDotGrid = true, onToggleDotGrid, ghostPlacement, dragGuides,
  onPointerCanvasMove, onConfirmGhost, onCloneFrame, cloneBusy, onStartDragFrame, onPreviewClick, onPreviewContextMenu,
  wasRightDragRef, fitAllRef, artboardSelection, focusRestoreTarget,
}: WorkspaceProps) {
  const contextMenu = useContextMenu();
  const { visible } = useCanvasSurface();
  const topologyStatus = useContext(CanvasTopologyStatus);
  const openingId = useId();
  const loadingCanvas = openingCameraPending || (topologyStatus === "loading" && !baseScene.frames.length &&
    !baseScene.groups.some(({ page }) => page.annotations?.length));
  const startup = useStartupOpening();
  const spaceHeld = useSpacePan(visible);
  const panning = panMode || spaceHeld;
  const input = useCamera(cameraStore, setCamera, panning, wasRightDragRef, (surface, point) => {
    if (!ghostPlacement) onPointerCanvasMove?.(clientCanvasPoint(surface, point, cameraStore.get()), { bypass: false, shift: false });
  });
  const canvasSpaceRef = useRef<HTMLDivElement>(null);
  const artboardElementsRef = useRef(new Map<string, HTMLElement>());
  const pixelGrid = useCanvasPixelGrid(input.surface);
  const artboardRenderZoom = useArtboardRenderZoomStore(cameraStore);
  const [regionFrame, setRegionFrame] = useState<string>();
  const retainFrame = useCallback((id: string, retained: boolean) => {
    setRegionFrame(current => retained ? id : current === id ? undefined : current);
  }, []);
  const gestureContext = useMemo(() => ({ store: cameraStore, read: input.readCamera, workspace: input.surface, retainFrame }),
    [cameraStore, input.readCamera, input.surface, retainFrame]);
  const marqueeEnabled = visible && artboardSelection.enabled && !panning && !input.dragging;
  const marquee = useMarqueeSelection({ enabled: marqueeEnabled,
    cameraStore, frames: baseScene.frames, ids: artboardSelection.ids, onReplace: artboardSelection.replace });
  const groupSelected = artboardSelection.ids.size > 1;
  const groupBounds = groupSelected && unionBounds(baseScene.frames.filter(frame => artboardSelection.ids.has(frame.artboard.id)).map(frameBounds));
  const toggleArtboardSelection = artboardSelection.toggle;
  const toggleSelection = useCallback((id: string) => {
    input.surface.current?.focus({ preventScroll: true });
    toggleArtboardSelection(id);
  }, [input.surface, toggleArtboardSelection]);
  const sceneKey = useMemo(() => baseScene.frames.map(({ artboard }) => artboard.id).join("\n"), [baseScene.frames]);
  const inlineApproval = useInlineApproval(cameraStore, input.dragging, sceneKey, approvals);
  const approvalAnchor = inlineApproval.anchor;
  const approvalTarget = approvalAnchor && baseScene.frames.find(({ artboard }) => artboard.id === approvalAnchor.artboardId);
  const cancelFlight = useCameraFlight({
    surface: input.surface,
    frames: baseScene.frames,
    cameraStore,
    setCamera,
    flyToRequest,
    onFlyToConsumed,
  });
  const handleUserCameraAction = useCallback(() => {
    cancelFlight();
    onUserCameraAction?.();
  }, [cancelFlight, onUserCameraAction]);
  const pan = usePreviewPanOwner(input);
  const mountedPinned = useMemo(
    () => [selected?.id, pan.artboardId, regionFrame, ...pinnedFrameIds],
    [selected?.id, pan.artboardId, regionFrame, pinnedFrameIds],
  );
  const isMounted = useMountedFrames({
    surface: input.surface,
    records,
    frames: baseScene.frames,
    cameraStore,
    pinned: mountedPinned,
  });
  const backgroundPress = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const isBackground = (target: EventTarget | null) => target instanceof Element &&
    !target.closest(".artboard-paper, .artboard-approval-chip, .canvas-annotation, [data-canvas-overlay], button, input, textarea, select, a");
  const [annotationBounds, setAnnotationBounds] = useState(
    new Map<string, Rect[]>(),
  );
  const scene = useMemo(
    () => withAnnotationBounds(baseScene, annotationBounds),
    [baseScene, annotationBounds],
  );
  const onAnnotationBounds = useCallback((bounds: Map<string, Rect[]>) => {
    setAnnotationBounds((previous) =>
      JSON.stringify([...previous]) === JSON.stringify([...bounds])
        ? previous
        : bounds,
    );
  }, []);
  const [contexts, setContexts] = useState(new Map<string, PreviewContext>());
  if (contextsRef) contextsRef.current = contexts;
  const currentRecords = useRef(records);
  currentRecords.current = records;
  const onContextReadyRef = useRef(onContextReady);
  onContextReadyRef.current = onContextReady;
  const onFrameState = useCallback((context: PreviewContext) => {
    if (
      currentRecords.current.get(context.record.artboardId)?.record
        ?.renderId !== context.record.renderId
    )
      return;
    setContexts((previous) => {
      const next = new Map(previous).set(context.record.renderId, context);
      if (contextsRef) contextsRef.current = next;
      return next;
    });
    if (contextsRef) {
      const immediate = new Map(contextsRef.current);
      immediate.set(context.record.renderId, context);
      contextsRef.current = immediate;
    }
    onContextReadyRef.current?.(context);
  }, [contextsRef]);
  useEffect(() => {
    // Released frames lose live geometry; their markers wait for a remount.
    const ids = new Set(
      [...records.values()]
        .filter((item) => item.record && isMounted(item.record.artboardId))
        .map((item) => item.record?.renderId),
    );
    setContexts((previous) => {
      const next = new Map([...previous].filter(([id]) => ids.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [records, isMounted]);

  const selectedFrame = scene.frames.find(frame => frame.artboard.id === selected?.id);
  const previewPending = publicSandbox && startup && selected && records.get(selected.id)?.status !== "error" &&
    (!record || !contexts.has(record.renderId));
  const pending = loadingCanvas || Boolean(previewPending);
  const opening = useCanvasOpening(`${openingId}:${baseScene.canvasId}`, pending, visible, { surface: input.surface });
  const selectedBounds = selectedFrame ? frameBounds(selectedFrame) : null;
  function boundsAtZoom() {
    return unionBounds(scene.bounds ? [scene.bounds] : []);
  }
  if (fitAllRef) {
    fitAllRef.current = () => {
      handleUserCameraAction();
      input.fit(boundsAtZoom);
    };
  }
  const visiblePinned = useMemo(
    () => [selected?.id, pan.artboardId, regionFrame, exportArtboardId, approvalAnchor?.artboardId, ...pinnedFrameIds],
    [selected?.id, pan.artboardId, regionFrame, exportArtboardId, approvalAnchor?.artboardId, pinnedFrameIds],
  );
  const visibleFrames = useVisibleCanvasFrames(input.surface, scene.frames, cameraStore, visiblePinned);
  const observeArtboardFrame = useCallback(
    (id: string, element: HTMLElement | null) => {
      if (element) artboardElementsRef.current.set(id, element);
      else artboardElementsRef.current.delete(id);
      observeFrame(id, element);
    },
    [observeFrame],
  );
  useImperativeWorkspaceCamera(
    cameraStore,
    input.surface,
    canvasSpaceRef,
    artboardElementsRef,
    visibleFrames,
    pixelGrid,
    showDotGrid,
  );
  const previewMode = mode === "comment" && (regionMode || panMode || ghostPlacement) ? "inspect" : mode;
  const renderError = error || record?.diagnostics.filter(item => item.severity === "error").map(item => item.message).join(" ");

  const stable = useStablePreviewCallbacks({
    frames: baseScene.frames,
    surface: input.surface,
    settingsOpen,
    live,
    transitions,
    artboardSelection,
    panning,
    onNode,
    onRegion,
    onSettingsToggle,
    toggleSelection,
    handleUserCameraAction,
    dismissApproval: inlineApproval.dismiss,
    closeContextMenu: contextMenu?.close,
    onPreviewPan: pan.onPreviewPan,
    cancelPreviewPan: pan.cancelPreviewPan,
    onPreviewWheel: input.onPreviewWheel,
    fromPreviewMarquee: marquee.fromPreview,
    cancelPreviewMarquee: marquee.cancelPreview,
    zoomIn: input.zoomIn,
    zoomOut: input.zoomOut,
    zoomTo: input.zoomTo,
    fit: input.fit,
    boundsAtZoom,
    selectedBounds,
  });
  const keepPendingCommentPick = mode === "comment" && panMode && !regionMode && !ghostPlacement;
  const transitionTargets = transitions?.artboardNames;
  const onNavigate = transitions?.navigateToArtboard;
  const onNavigateBack = transitions?.goBack;
  const previewShared = useMemo<SharedPreviewProps>(() => ({
    onGrantExpired,
    onPresented,
    mode: previewMode,
    keepPendingCommentPick,
    regionMode,
    onSelect: stable.onSelect,
    ...(marqueeEnabled ? { onMarquee: stable.onMarquee } : {}),
    onTree,
    onRegion: stable.onRegion,
    onEscape: forwardPreviewEscape,
    onDiagnostic,
    onScroll,
    onPreviewClick,
    onContextMenu: onPreviewContextMenu,
    onWheel: stable.onWheel,
    onPanCancel: stable.onPanCancel,
    onFrameState,
    clearSerial,
    ...(transitionTargets ? { transitionTargets, onNavigate, onNavigateBack } : {}),
  }), [
    onGrantExpired, onPresented, previewMode, keepPendingCommentPick, regionMode,
    stable.onSelect, marqueeEnabled, stable.onMarquee, onTree, stable.onRegion,
    onDiagnostic, onScroll, onPreviewClick, onPreviewContextMenu,
    stable.onWheel, stable.onPanCancel, onFrameState,
    clearSerial, transitionTargets, onNavigate, onNavigateBack,
  ]);
  const liveCamera = cameraStore.get();
  const grid = showDotGrid ? dotGridStyle(liveCamera) : undefined;
  function updatePlacementPointer(event: React.PointerEvent<HTMLDivElement>) {
    const bypass = event.altKey || event.metaKey || event.ctrlKey;
    onPointerCanvasMove?.(pointerCanvasPoint(event, cameraStore.get()), { bypass, shift: event.shiftKey });
  }
  const activeToggleSelection = artboardSelection.enabled && !panning ? toggleSelection : undefined;
  return <CanvasGestureContext value={gestureContext}><CanvasPixelGridContext value={pixelGrid}>
    <section className="workspace-area" aria-label={localized("Рабочая поверхность")} aria-busy={pending || undefined}>
      <Toast elevation="lift" open={Boolean(renderError)} tone="error">{renderError}</Toast>
      <div
        ref={input.surface}
        tabIndex={-1}
        data-canvas-id={scene.canvasId}
        data-canvas-opening={ghostPlacement ? undefined : opening}
        inert={opening === "waiting" && !ghostPlacement || undefined}
        data-marquee-pressed={marquee.pressed ? '' : undefined}
        data-marquee-active={marquee.preview ? '' : undefined}
        data-overview={liveCamera.zoom < 0.5}
        data-artboard-count={scene.frames.length}
        data-dot-grid={showDotGrid ? "true" : "false"}
        style={{
          cursor: previewMode === "comment" && !input.dragging && !ghostPlacement ? COMMENT_CURSOR : undefined,
          ...grid,
        } as CSSProperties}
        className={`workspace ${showDotGrid ? "dot-grid" : ""} ${panning ? "panning" : ""} ${moveArtboards ? "moving-artboards" : ""} ${input.dragging ? "dragging" : ""} ${placingAnnotation ? "placing-annotation" : ""} ${ghostPlacement ? "ghost-placing" : ""}`}
        onFocusCapture={(event) => {
          const target = event.target;
          if (!visible || target === focusRestoreTarget.current || !(target instanceof HTMLButtonElement) ||
            !target.closest('.artboard') || !target.matches(':focus-visible')) return;
          const offset = focusRevealOffset(event.currentTarget, target);
          if (!offset.x && !offset.y) return;
          handleUserCameraAction();
          setCamera(value => ({ ...value, x: value.x + offset.x, y: value.y + offset.y }));
        }}
        onPointerDownCapture={(event) => {
          if (input.onGesturePointerDown(event)) handleUserCameraAction();
        }}
        onMouseDownCapture={(event) => {
          if (input.onGestureMouseDown(event)) handleUserCameraAction();
        }}
        onMouseUpCapture={input.onGestureMouseUp}
        onPointerMoveCapture={(event) => {
          if (input.onPointerMove(event)) handleUserCameraAction();
        }}
        onPointerUpCapture={event => {
          if (!input.onPointerEnd(event) && event.button === 2 && !ghostPlacement) updatePlacementPointer(event);
        }}
        onPointerCancelCapture={input.onPointerEnd}
        onLostPointerCaptureCapture={input.onPointerEnd}
        onPointerDown={(event) => {
          handleUserCameraAction();
          const target = event.target;
          if (event.button === 0 && !panning && ghostPlacement && target instanceof Element && !target.closest("button, [data-canvas-overlay]")) {
            event.preventDefault();
            event.stopPropagation();
            onConfirmGhost?.(pointerCanvasPoint(event, cameraStore.get()), event.altKey || event.metaKey || event.ctrlKey);
            return;
          }
          if (
            event.button === 0 &&
            placingAnnotation && !panning &&
            target instanceof Element &&
            !target.closest(
              ".artboard, .canvas-annotation, [data-canvas-overlay], button, input, textarea, select",
            )
          ) {
            event.preventDefault();
            onPlaceAnnotation(pointerCanvasPoint(event, cameraStore.get()));
            return;
          }
          const paperId = target instanceof Element && target.matches('.artboard-paper, .preview-stack, .preview-host, .preview-host iframe')
            ? target.closest<HTMLElement>('.artboard')?.dataset.artboardId : undefined;
          const { shiftKey } = event;
          const clickPaper = paperId ? () => shiftKey ? toggleSelection(paperId) : onSelect(paperId) : undefined;
          if ((paperId || target instanceof Element && !target.closest('.artboard') && isBackground(target)) && marquee.start(event, clickPaper)) {
            inlineApproval.dismiss();
            return;
          }
          backgroundPress.current = event.button === 0 &&
            !panning && !regionMode && !placingAnnotation && !ghostPlacement && isBackground(target)
            ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY } : null;
          input.onPointerDown(event);
        }}
        onPointerMove={(event) => {
          marquee.move(event);
          if (ghostPlacement || event.buttons !== 2 || !input.isRightPan(event.pointerId)) updatePlacementPointer(event);
          const start = backgroundPress.current;
          if (start?.pointerId === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) > BACKGROUND_CLICK_SLOP_PX)
            backgroundPress.current = null;
        }}
        onPointerUp={(event) => {
          if (marquee.finish(event)) return;
          const start = backgroundPress.current;
          backgroundPress.current = null;
          if (start?.pointerId === event.pointerId && event.button === 0 && !spaceHeld && isBackground(event.target) &&
            Math.hypot(event.clientX - start.x, event.clientY - start.y) <= BACKGROUND_CLICK_SLOP_PX) {
            inlineApproval.dismiss();
            onClearSelection();
          }
        }}
        onPointerCancel={(event) => { marquee.finish(event); backgroundPress.current = null; }}
        onLostPointerCapture={marquee.finish}
        onWheel={handleUserCameraAction}
      >
        <div
          ref={canvasSpaceRef}
          className="canvas-space"
          style={canvasSpaceCameraStyle(liveCamera)}
        >
          <WorkspaceGroupLabels
            groups={scene.groups}
            visible={(!groupSelected && !marquee.preview) || scene.groups.length > 1}
          />
          {visibleFrames.map((frame) => {
            const boardCallbacks = stable.forArtboard(frame.artboard.id);
            const isSelectedBoard = frame.artboard.id === selected?.id;
            return (
            <ArtboardFrame
              key={frame.artboard.id}
              frame={frame}
              cameraStore={cameraStore}
              pixelGrid={pixelGrid}
              renderZoom={artboardRenderZoom}
              dpr={pixelGrid.dpr}
              approvalMenu={inlineApproval}
              active={isSelectedBoard}
              groupMember={marquee.preview?.ids.has(frame.artboard.id) ?? (groupSelected && artboardSelection.ids.has(frame.artboard.id))}
              dragGroup={artboardSelection.canDrag && groupSelected && artboardSelection.ids.has(frame.artboard.id)}
              onToggleSelection={activeToggleSelection}
              busy={busy}
              panMode={panning}
              moveArtboards={moveArtboards}
              preparing={frame.artboard.id === preparingArtboardId}
              playMode={mode === "view"}
              mounted={isMounted(frame.artboard.id)}
              holdPreview={input.dragging || marquee.pressed || regionFrame === frame.artboard.id}
              render={records.get(frame.artboard.id)}
              onSelect={onSelect}
              onCloneFrame={onCloneFrame}
              cloneBusy={cloneBusy}
              onStartDragFrame={onStartDragFrame}
              onPlayFrame={onPlayFrame}
              onExportFrame={onExportFrame}
              exportOpen={frame.artboard.id === exportArtboardId}
              observeFrame={observeArtboardFrame}
              previewShared={previewShared}
              previewSelected={isSelectedBoard ? selectedNode : null}
              previewSelectRequest={isSelectedBoard ? selectRequest : undefined}
              previewMarkerNodes={markerNodes?.get(frame.artboard.id)}
              previewTreeWanted={previewTreeWanted({
                selected: isSelectedBoard,
                inspectorOpen: settingsOpen,
                commentDraftOpen,
              })}
              previewTransitions={transitions ? stable.transitionRules?.get(frame.artboard.id) : undefined}
              previewLive={stable.liveSink ? (isSelectedBoard ? stable.liveForSelected : stable.liveForInactive) : undefined}
              onPreviewCanvasSelection={boardCallbacks.onCanvasSelection}
              onPreviewPan={boardCallbacks.onPan}
            />
            );
          })}
          {marquee.preview ? <CameraSelectionOutline cameraStore={cameraStore} bounds={marquee.preview.rect} count={marquee.preview.ids.size} marquee />
            : groupBounds && <CameraSelectionOutline cameraStore={cameraStore} bounds={groupBounds} count={artboardSelection.ids.size} marquee={false} />}
          {savedDrawingLayer}
          {annotationLayer?.(onAnnotationBounds)}
          {dragGuides && <CameraArtboardDragGuides cameraStore={cameraStore} guides={dragGuides} />}
          {ghostPlacement && (
            <CameraGhostPlacementOverlay
              cameraStore={cameraStore}
              smartGuides={ghostPlacement.snap}
              ghostPlacement={ghostPlacement}
            />
          )}
        </div>
        {drawingSurface}
        {ghostPlacement && <div className="ghost-placement-catcher" data-testid="ghost-placement-catcher" />}
        {commentLayer?.(contexts)}
        {live?.state.spacing && <CameraSpacingOverlay cameraStore={cameraStore} spacing={live.state.spacing} scene={scene} />}
        {!scene.frames.length &&
          !ghostPlacement &&
          !hasAnnotationDraft &&
          !scene.groups.some((group) => group.page.annotations?.length) && (
            <CanvasEmptyState key={scene.groups.length === 1 ? scene.groups[0]?.page.id : scene.canvasId} />
          )}
      </div>
      {mode !== "view" && approvalAnchor && approvalTarget && (
        <InlineApprovalPopover key={approvalAnchor.artboardId} artboard={approvalTarget.artboard}
          trigger={approvalAnchor.button} menu={inlineApproval} />
      )}
      {transitions && (
        <TransitionBackPill
          history={transitions.history}
          onBack={transitions.goBack}
          onDismiss={transitions.clearHistory}
        />
      )}
      <CameraZoomControls
        cameraStore={cameraStore}
        mode={mode}
        onMode={onMode}
        settingsOpen={settingsOpen}
        onSettings={stable.onSettings}
        showDotGrid={showDotGrid}
        onToggleDotGrid={onToggleDotGrid}
        onZoomIn={stable.onZoomIn}
        onZoomOut={stable.onZoomOut}
        onZoomTo={stable.onZoomTo}
        hasFrames={!!boundsAtZoom()}
        hasSelected={!!selectedBounds}
        onFitAll={stable.onFitAll}
        onFitFrame={stable.onFitFrame}
      />
    </section>
  </CanvasPixelGridContext></CanvasGestureContext>;
}
