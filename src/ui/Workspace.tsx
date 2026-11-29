import { isTypingTarget } from "./keyboardTarget.js";
import { pointerCanvasPoint } from "./pointerCanvasPoint.js";
import { dotGridStyle } from "./camera.js";
import { useVisibleCanvasFrames } from "./useVisibleCanvasFrames.js";
import { localized } from "./localizedCopy.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type ComponentProps,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useCamera } from "./useCamera.js";
import { useCameraFlight } from "./useCameraFlight.js";
import { COMMENT_CURSOR } from "../render/comment-cursor.constants.js";
import type { FrameRender } from "./useCanvasRenders.js";
import type { Artboard } from "../contracts/project.js";
import type { Rect } from "../contracts/common.js";
import type { RenderRecord } from "../contracts/render.js";
import type { Camera } from "./models.js";
import {
  frameBounds,
  unionBounds,
  withAnnotationBounds,
  type CanvasScene,
} from "./scene.js";
import { Empty, Notice } from "./primitives.js";
import { ArtboardFrame } from "./ArtboardFrame.js";
import { Preview, type PreviewContext } from "./Preview.js";
import { ZoomControls } from "./ZoomControls.js";
import { useMountedFrames } from "./useMountedFrames.js";
import { usePreviewPanOwner } from "./usePreviewPanOwner.js";
import { previewTreeWanted } from "./previewTreeDemand.js";
import { SpacingOverlay } from "./SpacingOverlay.js";
import { GhostPlacementOverlay } from "./GhostPlacementOverlay.js";
import { useContextMenu } from "./ContextMenu.js";
import type { GhostPlacementState } from "./useCanvasPlacement.js";
import { ArtboardDragGuides, type createDragGuides } from "./ArtboardDragGuides.js";
import type { LiveInspection } from "./useLiveInspection.js";
import { useInlineApproval, type ApprovalControls } from "./approvals/useInlineApproval.js";
import type { FlyToRequest } from "./canvasNavigation.js";
import { InlineApprovalPopover } from "./approvals/InlineApprovalPopover.js";
import { buildPreviewTransitionRules } from "./transitions/transitionUtils.js";
import { TransitionBackPill } from "./transitions/TransitionBackPill.js";
import type { useScreenTransitions } from "./transitions/useScreenTransitions.js";

type PreviewProps = ComponentProps<typeof Preview>;
const BACKGROUND_CLICK_SLOP_PX = 8;

function forwardPreviewEscape() {
  // Escape from the separate preview origin must pass through the host's menu handlers first.
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}

interface Props {
  scene: CanvasScene;
  selected: Artboard | undefined;
  records: Map<string, FrameRender>;
  observeFrame: (id: string, element: HTMLElement | null) => void;
  record: RenderRecord | null;
  mode: PreviewProps["mode"];
  onMode: (mode: PreviewProps["mode"]) => void;
  settingsOpen: boolean;
  onSettingsToggle: () => void;
  commentLayer?: (contexts: Map<string, PreviewContext>) => ReactNode;
  savedDrawingLayer?: ReactNode;
  drawingSurface?: ReactNode;
  annotationLayer?: (
    onBounds: (bounds: Map<string, Rect[]>) => void,
  ) => ReactNode;
  placingAnnotation: boolean;
  hasAnnotationDraft: boolean;
  onPlaceAnnotation: (point: { x: number; y: number }) => void;
  regionMode: boolean;
  panMode: boolean;
  moveArtboards?: boolean;
  preparingArtboardId?: string;
  camera: Camera;
  setCamera: Dispatch<SetStateAction<Camera>>;
  selectedNode: PreviewProps["selected"];
  onSelect: (id: string) => void;
  onPlayFrame?: (id: string) => void;
  onExportFrame?: (id: string, trigger: HTMLButtonElement) => void;
  exportArtboardId?: string;
  clearSerial: number;
  onClearSelection: () => void;
  contextsRef?: RefObject<Map<string, PreviewContext>>;
  onContextReady?: (context: PreviewContext) => void;
  onUserCameraAction?: () => void;
  onNode: PreviewProps["onSelect"];
  onTree: PreviewProps["onTree"];
  onRegion: PreviewProps["onRegion"];
  onGestureEscape: () => void;
  selectRequest?: PreviewProps["selectRequest"];
  onDiagnostic: PreviewProps["onDiagnostic"];
  onScroll: PreviewProps["onScroll"];
  busy: boolean;
  error: string;
  live?: LiveInspection;
  /** Frames owning a comment draft or open discussion stay live. */
  pinnedFrameIds?: readonly (string | undefined)[];
  flyToRequest?: FlyToRequest | null;
  onFlyToConsumed?: (serial: number) => void;
  approvals: ApprovalControls;
  transitions?: ReturnType<typeof useScreenTransitions>;
  showDotGrid?: boolean;
  onToggleDotGrid?: () => void;
  ghostPlacement?: GhostPlacementState | null;
  dragGuides?: ReturnType<typeof createDragGuides>;
  onPointerCanvasMove?: (point: { x: number; y: number }, modifiers: { bypass: boolean; shift: boolean }) => void;
  onConfirmGhost?: (point: { x: number; y: number }, bypass: boolean) => void;
  onCloneFrame?: (id: string) => void;
  onStartDragFrame?: (id: string, event: React.PointerEvent) => void;
  onPreviewContextMenu?: PreviewProps["onContextMenu"];
  wasRightDragRef?: RefObject<boolean>;
  fitAllRef?: RefObject<(() => void) | null>;
}
export function Workspace({
  scene: baseScene, records, observeFrame, selected, record, mode, onMode,
  settingsOpen, onSettingsToggle, commentLayer, savedDrawingLayer, drawingSurface, annotationLayer,
  placingAnnotation, hasAnnotationDraft, onPlaceAnnotation, regionMode, panMode, moveArtboards, preparingArtboardId, camera, setCamera,
  selectedNode, onSelect, onPlayFrame, onExportFrame, exportArtboardId, clearSerial, onClearSelection, contextsRef, onContextReady, onUserCameraAction, onNode, onTree, onRegion, onGestureEscape,
  selectRequest, onDiagnostic, onScroll, busy, error, live, pinnedFrameIds = [],
  flyToRequest, onFlyToConsumed, approvals, transitions,
  showDotGrid = true, onToggleDotGrid, ghostPlacement, dragGuides,
  onPointerCanvasMove, onConfirmGhost, onCloneFrame, onStartDragFrame, onPreviewContextMenu,
  wasRightDragRef, fitAllRef,
}: Props) {
  const contextMenu = useContextMenu();
  const grid = showDotGrid ? dotGridStyle(camera) : undefined;
  const input = useCamera(camera, setCamera, panMode, wasRightDragRef);
  const sceneKey = baseScene.frames.map(({ artboard }) => artboard.id).join("\n");
  const inlineApproval = useInlineApproval(camera, input.dragging, sceneKey, approvals);
  const approvalAnchor = inlineApproval.anchor;
  const approvalTarget = approvalAnchor && baseScene.frames.find(({ artboard }) => artboard.id === approvalAnchor.artboardId);
  const cancelFlight = useCameraFlight({
    surface: input.surface,
    frames: baseScene.frames,
    camera,
    setCamera,
    flyToRequest,
    onFlyToConsumed,
  });
  const handleUserCameraAction = useCallback(() => {
    cancelFlight();
    onUserCameraAction?.();
  }, [cancelFlight, onUserCameraAction]);
  const pan = usePreviewPanOwner(input, records);
  const isMounted = useMountedFrames({
    surface: input.surface,
    records,
    sceneKey,
    camera,
    pinned: [selected?.id, pan.artboardId, ...pinnedFrameIds],
  });
  const backgroundPress = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const spaceHeld = useRef(false);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        spaceHeld.current = !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey &&
          !isTypingTarget(event.composedPath()[0] ?? event.target);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => { if (event.code === "Space") spaceHeld.current = false; };
    const onBlur = () => { spaceHeld.current = false; backgroundPress.current = null; };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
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

  const selectedFrame = scene.frames.find(
    (frame) => frame.artboard.id === selected?.id,
  );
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
  const visibleFrames = useVisibleCanvasFrames(input.surface, scene.frames, camera, [selected?.id, pan.artboardId, exportArtboardId, approvalAnchor?.artboardId, ...pinnedFrameIds]);
  const labelScale = 1 / Math.min(camera.zoom, 1);
  const previewMode = mode === "comment" && (regionMode || panMode) ? "inspect" : mode;
  return (
    <section className="workspace-area" aria-label={localized("Рабочая поверхность")}>
      {error && (
        <div className="workspace-warning error" role="alert">
          {error}
        </div>
      )}
      <div
        ref={input.surface}
        data-canvas-id={scene.canvasId}
        data-overview={camera.zoom < 0.5}
        data-artboard-count={scene.frames.length}
        data-dot-grid={showDotGrid ? "true" : "false"}
        style={{
          cursor: previewMode === "comment" && !input.dragging && !ghostPlacement ? COMMENT_CURSOR : undefined,
          ...grid,
        }}
        className={`workspace ${showDotGrid ? "dot-grid" : ""} ${panMode ? "panning" : ""} ${moveArtboards ? "moving-artboards" : ""} ${input.dragging ? "dragging" : ""} ${placingAnnotation ? "placing-annotation" : ""} ${ghostPlacement ? "ghost-placing" : ""}`}
        onPointerDown={(event) => {
          handleUserCameraAction();
          const target = event.target;
          if (event.button === 0 && ghostPlacement && target instanceof Element && !target.closest("button, [data-canvas-overlay]")) {
            event.preventDefault();
            event.stopPropagation();
            onConfirmGhost?.(pointerCanvasPoint(event, camera), event.altKey || event.metaKey || event.ctrlKey);
            return;
          }
          if (
            event.button === 0 &&
            placingAnnotation &&
            target instanceof Element &&
            !target.closest(
              ".artboard, .canvas-annotation, [data-canvas-overlay], button, input, textarea, select",
            )
          ) {
            event.preventDefault();
            onPlaceAnnotation(pointerCanvasPoint(event, camera));
            return;
          }
          backgroundPress.current = event.button === 0 &&
            !panMode && !regionMode && !placingAnnotation && !ghostPlacement && !spaceHeld.current && isBackground(target)
            ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY } : null;
          input.onPointerDown(event);
        }}
        onPointerMove={(event) => {
          onPointerCanvasMove?.(pointerCanvasPoint(event, camera), {
            bypass: event.altKey || event.metaKey || event.ctrlKey,
            shift: event.shiftKey,
          });
          const start = backgroundPress.current;
          if (start?.pointerId === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) > BACKGROUND_CLICK_SLOP_PX)
            backgroundPress.current = null;
          input.onPointerMove(event);
          if (wasRightDragRef) wasRightDragRef.current = input.lastRightDragMoved.current;
        }}
        onPointerUp={(event) => {
          const start = backgroundPress.current;
          backgroundPress.current = null;
          input.onPointerEnd(event);
          if (wasRightDragRef) wasRightDragRef.current = input.lastRightDragMoved.current;
          if (start?.pointerId === event.pointerId && event.button === 0 && !spaceHeld.current && isBackground(event.target) &&
            Math.hypot(event.clientX - start.x, event.clientY - start.y) <= BACKGROUND_CLICK_SLOP_PX) {
            inlineApproval.dismiss();
            onClearSelection();
          }
        }}
        onPointerCancel={(event) => { backgroundPress.current = null; input.onPointerEnd(event); }}
        onLostPointerCapture={input.onPointerEnd}
        onWheel={() => {
          handleUserCameraAction();
        }}
      >
        <div
          className="canvas-space"
          style={{
            transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`,
          }}
        >
          {scene.groups.map(
            (group) =>
              group.bounds && (
                <div
                  key={group.page.id}
                  className="scene-group-label"
                  data-group-id={group.page.id}
                  style={{
                    left: group.bounds.x,
                    top: group.bounds.y - 54 * labelScale,
                    fontSize: 12 * labelScale,
                  }}
                >
                  {group.page.name}
                </div>
              ),
          )}
          {visibleFrames.map((frame) => (
            <ArtboardFrame
              key={frame.artboard.id}
              frame={frame}
              approvalMenu={inlineApproval}
              active={frame.artboard.id === selected?.id}
              zoom={camera.zoom}
              busy={busy}
              panMode={panMode}
              moveArtboards={moveArtboards}
              preparing={frame.artboard.id === preparingArtboardId}
              playMode={mode === "view"}
              mounted={isMounted(frame.artboard.id)}
              render={records.get(frame.artboard.id)}
              onSelect={onSelect}
              onCloneFrame={onCloneFrame}
              onStartDragFrame={onStartDragFrame}
              onPlayFrame={onPlayFrame}
              onExportFrame={onExportFrame}
              exportOpen={frame.artboard.id === exportArtboardId}
              observeFrame={observeFrame}
              preview={{
                mode: previewMode,
                regionMode,
                selected:
                  frame.artboard.id === selected?.id ? selectedNode : null,
                onSelect: onNode,
                onTree,
                onRegion,
                onGestureEscape,
                onEscape: forwardPreviewEscape,
                selectRequest:
                  frame.artboard.id === selected?.id
                    ? selectRequest
                    : undefined,
                onDiagnostic,
                onScroll,
                onPan: (renderId, event) => {
                  if (event.phase === "start") contextMenu?.close();
                  handleUserCameraAction();
                  pan.onPreviewPan(renderId, event);
                },
                onContextMenu: onPreviewContextMenu,
                onZoomWheel: (event, point) => {
                  handleUserCameraAction();
                  input.onPreviewZoomWheel(event, point);
                },
                onWheel: (event, point) => {
                  handleUserCameraAction();
                  input.onPreviewWheel(event, point);
                },
                onPanCancel: pan.cancelPreviewPan,
                onFrameState,
                treeWanted: previewTreeWanted({
                  mode: previewMode,
                  selected: frame.artboard.id === selected?.id,
                  inspectorOpen: settingsOpen,
                  regionMode,
                }),
                clearSerial,
                ...(transitions ? {
                  transitions: buildPreviewTransitionRules(frame.artboard, transitions.artboardNames, transitions.optimisticTransitions),
                  transitionTargets: transitions.artboardNames,
                  onNavigate: transitions.navigateToArtboard,
                  onNavigateBack: transitions.goBack,
                } : {}),
                ...(live ? {
                  live: {
                    sink: live.sink,
                    stylesWanted: settingsOpen && frame.artboard.id === selected?.id,
                    hoverDomId: live.state.hoverDomId,
                  },
                } : {}),
              }}
            />
          ))}
          {savedDrawingLayer}
          {annotationLayer?.(onAnnotationBounds)}
          {dragGuides && <ArtboardDragGuides guides={dragGuides} zoom={camera.zoom} />}
          <GhostPlacementOverlay
            smartGuides={ghostPlacement?.snap}
            ghostPlacement={ghostPlacement}
            zoom={camera.zoom}
            labelScale={labelScale}
          />
        </div>
        {drawingSurface}
        {ghostPlacement && <div className="ghost-placement-catcher" data-testid="ghost-placement-catcher" />}
        {commentLayer?.(contexts)}
        <SpacingOverlay spacing={live?.state.spacing ?? null} scene={scene} camera={camera} />
        {!scene.frames.length &&
          !ghostPlacement &&
          !hasAnnotationDraft &&
          !scene.groups.some((group) => group.page.annotations?.length) && (
            <Empty title={localized("На холсте пока нет макетов")}>
              {localized("В выбранном холсте или странице нет макетов для просмотра.")}</Empty>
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
      <ZoomControls
        zoom={camera.zoom}
        mode={mode}
        onMode={onMode}
        settingsOpen={settingsOpen}
        onSettings={onSettingsToggle}
        showDotGrid={showDotGrid}
        onToggleDotGrid={onToggleDotGrid}
        onZoomIn={() => {
          handleUserCameraAction();
          input.zoomIn();
        }}
        onZoomOut={() => {
          handleUserCameraAction();
          input.zoomOut();
        }}
        onZoomTo={(value) => {
          handleUserCameraAction();
          input.zoomTo(value);
        }}
        hasFrames={!!boundsAtZoom()}
        hasSelected={!!selectedBounds}
        onFitAll={() => {
          handleUserCameraAction();
          input.fit(boundsAtZoom);
        }}
        onFitFrame={() => {
          handleUserCameraAction();
          input.fit(() => selectedBounds);
        }}
      />
      {record?.diagnostics.some((item) => item.severity === "error") && (
        <div className="render-diagnostics">
          <Notice error>
            {record.diagnostics
              .filter((item) => item.severity === "error")
              .map((item) => item.message)
              .join(" ")}
          </Notice>
        </div>
      )}
    </section>
  );
}
