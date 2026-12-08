import { showCommentOverlay } from "../commentState.js";
import { useContext, type Dispatch, type Ref } from "react";
import type { DrawingColorToken, DrawingText, Thread } from "../../contracts/review.js";
import { drawingThemeColors } from "../../review/drawing-text-style.js";
import type { CameraStore } from "../cameraStore.js";
import { useCameraValue } from "../cameraStore.js";
import type { Comments } from "../models.js";
import type { CanvasScene } from "../scene.js";
import type { CommentPool } from "../useCommentPool.js";
import {
  drawingColorCss,
  drawingTextFrame,
  smoothStrokePath,
  type DraftDrawingItem,
} from "./drawingUtils.js";
import type { DrawingHistoryAction } from "./drawingHistory.js";
import type { DrawingTool } from "./shapePoints.js";
import { useDrawingGesture } from "./useDrawingGesture.js";
import { CanvasGestureContext } from "../canvasGesture.js";
import { artboardPositionStyle } from "../camera.js";
import { CanvasPixelGridContext } from "../useCanvasPixelGrid.js";
import { DrawingTextInput, DrawingTextMark, type DrawingTextDraft, type DrawingTextEditor } from "./DrawingText.js";

/** Read-only SVG strokes for saved drawing threads, rendered inside `.canvas-space`. */
export function SavedDrawingOverlays({
  scene,
  comments,
  pool,
  showOpen,
  activeThreadId,
  hoveredThreadId,
  onSelectThread,
}: {
  scene: CanvasScene;
  comments: Comments | null;
  pool?: CommentPool;
  showOpen: boolean;
  activeThreadId: string;
  hoveredThreadId: string | null;
  onSelectThread: (thread: Thread) => void;
}) {
  const store = useContext(CanvasGestureContext)?.store;
  if (!store || !comments?.threads.length || !comments.threads.some(({ thread }) => thread.drawingGeometry)) return null;
  return (
    <SavedDrawingOverlaysInner
      store={store}
      scene={scene}
      comments={comments}
      pool={pool}
      showOpen={showOpen}
      activeThreadId={activeThreadId}
      hoveredThreadId={hoveredThreadId}
      onSelectThread={onSelectThread}
    />
  );
}

function SavedDrawingOverlaysInner({
  store,
  scene,
  comments,
  pool,
  showOpen,
  activeThreadId,
  hoveredThreadId,
  onSelectThread,
}: {
  store: CameraStore;
  scene: CanvasScene;
  comments: Comments;
  pool?: CommentPool;
  showOpen: boolean;
  activeThreadId: string;
  hoveredThreadId: string | null;
  onSelectThread: (thread: Thread) => void;
}) {
  const camera = useCameraValue(store);
  const pixelGrid = useContext(CanvasPixelGridContext);
  const frameById = new Map(scene.frames.map((f) => [f.artboard.id, f]));

  return (
    <>
      {comments.threads.map(({ thread }) => {
        const drawing = thread.drawingGeometry;
        const isActive = thread.id === activeThreadId;
        const isClosed = thread.status !== "open";
        if (!drawing || !showCommentOverlay(thread, showOpen, activeThreadId, hoveredThreadId)) return null;
        return drawing.layers.map((layer) => {
          const frame = frameById.get(layer.artboardId);
          if (!frame) return null;
          return (
            <div
              key={`${thread.id}:${layer.artboardId}`}
              className={`saved-drawing-overlay ${isActive ? "active" : ""} ${isClosed ? "closed" : ""}`}
              data-drawing-thread-id={thread.id}
              data-thread-id={pool?.canToggle(thread) ? thread.id : undefined}
              data-comment-pool-menu={pool?.canToggle(thread) ? "" : undefined}
              data-artboard-id={layer.artboardId}
              style={{
                ...artboardPositionStyle(frame.position, camera, pixelGrid),
                width: frame.artboard.viewport.width,
                height: frame.artboard.viewport.height,
              }}
              aria-hidden={!isActive}
            >
              <svg width={frame.artboard.viewport.width} height={frame.artboard.viewport.height}>
                {layer.strokes.map((stroke, idx) => (
                  <path
                    key={idx}
                    d={smoothStrokePath(stroke.points)}
                    fill="none"
                    stroke={drawingColorCss(stroke.colorToken)}
                    strokeWidth={stroke.strokeWidth}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    onClick={
                      showOpen
                        ? (event) => {
                            event.stopPropagation();
                            onSelectThread(thread);
                          }
                        : undefined
                    }
                  />
                ))}
              </svg>
              {Boolean(layer.texts?.length) && (
                <div className="saved-drawing-texts">
                  {layer.texts?.map(label => (
                    <DrawingTextMark key={label.id} label={label} color={drawingThemeColors(frame.artboard.theme)[label.colorToken]} onSelect={showOpen ? () => onSelectThread(thread) : undefined} />
                  ))}
                </div>
              )}
            </div>
          );
        });
      })}
    </>
  );
}

/** Interactive C02 freehand drawing and eraser surface. */
export function PencilDrawingSurface({
  active,
  eraser,
  tool,
  color,
  width,
  items,
  dispatch,
  textDraft,
  onText,
  textEditorRef,
  selectedTextId,
  onSelectText,
  finishText,
  onFinishText,
  composerOpen,
  cameraStore,
  scene,
  selectedArtboardId,
}: {
  active: boolean;
  eraser: boolean;
  tool: DrawingTool;
  color: DrawingColorToken;
  width: number;
  items: DraftDrawingItem[];
  dispatch: Dispatch<DrawingHistoryAction>;
  textDraft: DrawingTextDraft | null;
  onText: (draft: DrawingTextDraft) => void;
  textEditorRef: Ref<DrawingTextEditor>;
  selectedTextId?: string;
  onSelectText: (label: DrawingText | null) => void;
  finishText: () => boolean;
  onFinishText: (label: DrawingText | null) => void;
  composerOpen: boolean;
  cameraStore: CameraStore;
  scene: CanvasScene;
  selectedArtboardId?: string;
}) {
  const camera = useCameraValue(cameraStore);
  const labels = items.filter(item => "text" in item);
  const { eraserCursor, eraserRadius, pointerHandlers } = useDrawingGesture({
    active: active && !composerOpen, eraser, tool, color, width, dispatch, camera, labels, textDraft, onText, onSelectText, finishText,
  });
  if (!active) return null;

  function textColor(label: DrawingTextDraft) {
    const board = drawingTextFrame(label.position, scene.frames, selectedArtboardId)?.artboard;
    return board ? drawingThemeColors(board.theme)[label.colorToken] : drawingColorCss(label.colorToken);
  }

  const strokes = items.filter(item => "points" in item);

  return (
    <>
      <div
        className={`pencil-surface ${eraser ? "eraser" : tool === "text" ? "text-tool" : "drawing"} ${composerOpen ? "composer-open" : ""}`}
        data-testid="pencil-surface"
        data-canvas-gesture={composerOpen ? undefined : ""}
        {...pointerHandlers}
      >
        <svg className="pencil-draft-svg" aria-hidden="true">
          <g transform={`translate(${camera.x}, ${camera.y}) scale(${camera.zoom})`}>
            {strokes.map((stroke) => (
              <path
                key={stroke.id}
                d={smoothStrokePath(stroke.points)}
                fill="none"
                stroke={drawingColorCss(stroke.colorToken)}
                strokeWidth={stroke.width}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={0.95}
                data-draft-stroke-id={stroke.id}
              />
            ))}
          </g>
          {eraser && eraserCursor && !composerOpen && (
            <g className="pencil-eraser-cursor" data-testid="pencil-eraser-cursor" fill="none">
              <circle cx={eraserCursor.x} cy={eraserCursor.y} r={eraserRadius} />
              <circle cx={eraserCursor.x} cy={eraserCursor.y} r={eraserRadius} />
            </g>
          )}
        </svg>
        <div className="drawing-text-world"
          style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}>
          {labels.filter(label => label.id !== textDraft?.id).map(label => (
            <DrawingTextMark key={label.id} label={label} color={textColor(label)} draft selected={!composerOpen && label.id === selectedTextId} />
          ))}
          {textDraft && !composerOpen && (
            <DrawingTextInput key={textDraft.id} draft={textDraft} color={textColor(textDraft)} onFinish={onFinishText} editorRef={textEditorRef} />
          )}
        </div>
      </div>

    </>
  );
}
