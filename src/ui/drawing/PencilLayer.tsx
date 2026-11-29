import { publicSandbox } from "../publicSandbox.js";
import { useAgentDelivery } from "../agentDelivery.js";
import { AgentDeliveryControl } from "../AgentDeliveryControl.js";
import { AttachmentComposerStrip, useReviewAttachments } from "../ReviewAttachments.js";
import { CommentTextarea } from "../CommentTextarea.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { DrawingColorToken, Thread } from "../../contracts/review.js";
import type { RenderRecord } from "../../contracts/render.js";
import type { DesignClient } from "../api.js";
import { errorMessage } from "../api.js";
import { threadSchema, type Camera, type Comments, type OpenProject } from "../models.js";
import type { CanvasScene } from "../scene.js";
import { Button, Notice } from "../primitives.js";
import { submitCommentOnEnter } from "../submitCommentOnEnter.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import {
  buildDrawingPayload,
  drawingColorCss,
  hitTestStroke,
  smoothStrokePath,
  type DraftStroke,
} from "./drawingUtils.js";

/** Read-only SVG strokes for saved drawing threads, rendered inside `.canvas-space`. */
export function SavedDrawingOverlays({
  scene,
  comments,
  showAll,
  activeThreadId,
  hoveredThreadId,
  onSelectThread,
}: {
  scene: CanvasScene;
  comments: Comments | null;
  showAll: boolean;
  activeThreadId: string;
  hoveredThreadId: string | null;
  onSelectThread: (thread: Thread) => void;
}) {
  if (!comments?.threads.length) return null;
  const frameById = new Map(scene.frames.map((f) => [f.artboard.id, f]));

  return (
    <>
      {comments.threads.map(({ thread }) => {
        const drawing = thread.drawingGeometry;
        const isActive = thread.id === activeThreadId;
        const isResolved = thread.status === "resolved";
        const showDrawing = isActive || (isResolved ? thread.id === hoveredThreadId : showAll);
        if (!drawing || !showDrawing) return null;
        return drawing.layers.map((layer) => {
          const frame = frameById.get(layer.artboardId);
          if (!frame) return null;
          return (
            <svg
              key={`${thread.id}:${layer.artboardId}`}
              className={`saved-drawing-overlay ${isActive ? "active" : ""} ${isResolved ? "resolved" : ""}`}
              data-drawing-thread-id={thread.id}
              data-artboard-id={layer.artboardId}
              width={frame.artboard.viewport.width}
              height={frame.artboard.viewport.height}
              viewBox={`0 0 ${frame.artboard.viewport.width} ${frame.artboard.viewport.height}`}
              style={{
                left: frame.position.x,
                top: frame.position.y,
                width: frame.artboard.viewport.width,
                height: frame.artboard.viewport.height,
              }}
              aria-hidden={!isActive}
            >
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
                    showAll
                      ? (event) => {
                          event.stopPropagation();
                          onSelectThread(thread);
                        }
                      : undefined
                  }
                />
              ))}
            </svg>
          );
        });
      })}
    </>
  );
}

/** Interactive C02 freehand drawing & eraser surface + comment composer. */
export function PencilDrawingSurface({
  active,
  eraser,
  color,
  strokes,
  setStrokes,
  composerOpen,
  onCloseComposer,
  onFinished,
  camera,
  scene,
  client,
  project,
  selectedArtboardId,
  isBlankArtboard,
  getRender,
}: {
  active: boolean;
  eraser: boolean;
  color: DrawingColorToken;
  strokes: DraftStroke[];
  setStrokes: React.Dispatch<React.SetStateAction<DraftStroke[]>>;
  composerOpen: boolean;
  onCloseComposer: () => void;
  onFinished: (created: Thread) => void;
  camera: Camera;
  scene: CanvasScene;
  client: DesignClient;
  project: OpenProject;
  selectedArtboardId?: string;
  isBlankArtboard: (id: string) => boolean;
  getRender: (id: string) => RenderRecord | undefined;
}) {
  const { language, t } = useWorkbenchLanguage();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const activeStrokeId = useRef<string | null>(null);
  const erasingRef = useRef(false);
  const [hoveredEraseId, setHoveredEraseId] = useState<string | null>(null);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const delivery = useAgentDelivery(client, composerOpen);
  const media = useReviewAttachments(client, project.workingCopyId);
  const hasContent = Boolean(body.trim() || media.attachments.length);

  useEffect(() => {
    if (composerOpen) {
      setError("");
      setTimeout(() => textareaRef.current?.focus(), 0);
    }
  }, [composerOpen]);

  useEffect(() => {
    if (!active) {
      activeStrokeId.current = null;
      erasingRef.current = false;
      setHoveredEraseId(null);
      setBody("");
      setError("");
    }
  }, [active]);

  if (!active) return null;

  function toWorld(clientX: number, clientY: number) {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left - camera.x) / camera.zoom,
      y: (clientY - rect.top - camera.y) / camera.zoom,
    };
  }

  function eraseAt(worldPt: { x: number; y: number }) {
    const tol = 14 / Math.max(camera.zoom, 0.25);
    setStrokes((prev) => {
      const hit = prev.find((s) => hitTestStroke(s, worldPt, tol));
      return hit ? prev.filter((s) => s.id !== hit.id) : prev;
    });
  }

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || composerOpen) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const pt = toWorld(event.clientX, event.clientY);
    if (eraser) {
      erasingRef.current = true;
      eraseAt(pt);
      return;
    }
    const id = `stroke-${crypto.randomUUID()}`;
    activeStrokeId.current = id;
    const strokeWidth = Math.max(2.5, Math.min(6, 3 / Math.min(camera.zoom, 1)));
    setStrokes((prev) => [
      ...prev,
      { id, colorToken: color, width: strokeWidth, points: [pt] },
    ]);
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (composerOpen) return;
    const pt = toWorld(event.clientX, event.clientY);
    if (eraser) {
      const tol = 14 / Math.max(camera.zoom, 0.25);
      if (erasingRef.current) {
        eraseAt(pt);
        setHoveredEraseId(null);
      } else {
        const hit = strokes.find((s) => hitTestStroke(s, pt, tol));
        setHoveredEraseId(hit?.id ?? null);
      }
      return;
    }
    const currentId = activeStrokeId.current;
    if (!currentId) return;
    const minDist = 2.5 / Math.max(camera.zoom, 0.25);
    setStrokes((prev) =>
      prev.map((stroke) => {
        if (stroke.id !== currentId) return stroke;
        const last = stroke.points[stroke.points.length - 1];
        if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < minDist) {
          return stroke;
        }
        return { ...stroke, points: [...stroke.points, pt] };
      }),
    );
  }

  function onPointerUp(event: React.PointerEvent<HTMLDivElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    activeStrokeId.current = null;
    erasingRef.current = false;
  }

  const payload = composerOpen ? buildDrawingPayload(strokes, scene.frames, selectedArtboardId) : null;

  function readyRenderFor(id: string) {
    const board = scene.frames.find(({ artboard }) => artboard.id === id)?.artboard;
    const record = getRender(id);
    if (!board || record?.status !== "ready" || record.theme !== board.theme || record.scenario !== board.scenario.id ||
      record.viewport.width !== board.viewport.width || record.viewport.height !== board.viewport.height ||
      (client.identity?.mode === "server" && record.contentRevision !== project.contentRevision)) return undefined;
    return record;
  }

  async function submitDrawingComment(event: FormEvent) {
    event.preventDefault();
    if (busy || media.uploading || !hasContent || strokes.length === 0) return;
    const board = payload && scene.frames.find(({ artboard }) => artboard.id === payload.primaryArtboardId)?.artboard;
    if (!payload || !board) {
      setError(t("drawingNeedStroke"));
      return;
    }
    const observationScene = { theme: board.theme, viewport: board.viewport, scenario: board.scenario.id, scroll: { x: 0, y: 0 } };
    const { layers } = payload.drawingGeometry;
    const populatedLayers = layers.filter(layer => !isBlankArtboard(layer.artboardId));
    const mixed = populatedLayers.length > 0 && populatedLayers.length < layers.length;
    let observed: Thread["observed"];
    if (populatedLayers.length === 0 && (publicSandbox || client.identity?.mode === "local")) {
      observed = { ...observationScene, kind: "artboard_geometry", contentRevision: project.contentRevision };
    } else {
      const record = readyRenderFor(board.id);
      if (!record || (mixed && populatedLayers.some(layer => !readyRenderFor(layer.artboardId)))) {
        setError(t("drawingNeedsRender"));
        return;
      }
      observed = { ...observationScene, renderId: record.renderId, contentRevision: record.contentRevision };
    }
    setBusy(true);
    setError("");
    try {
      const created = await client.operation(
        "design_create_comment",
        {
          workingCopyId: project.workingCopyId,
          target: {
            projectId: project.projectId,
            artboardId: payload.primaryArtboardId,
            kind: "region",
            rect: payload.targetRect,
            hints: {
              relativePoint: {
                x: payload.drawingGeometry.pin.x,
                y: payload.drawingGeometry.pin.y,
              },
            },
          },
          drawingGeometry: payload.drawingGeometry,
          observed,
          changeScope: {
            kind: "artboard",
            artboardId: payload.primaryArtboardId,
          },
          body: body.trim(),
          ...(media.attachments.length ? { attachmentIds: media.attachments.map(item => item.attachmentId) } : {}),
        },
        threadSchema,
      );
      setBody("");
      media.reset();
      onFinished(created);
      await delivery.send(project.workingCopyId, created);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  const layerCount = payload?.drawingGeometry.layers.length ?? 0;
  const pendingPin = busy ? payload?.drawingGeometry.pin : undefined;
  const pinFrame = pendingPin && scene.frames.find(frame => frame.artboard.id === pendingPin.artboardId);

  return (
    <>
      <div
        ref={surfaceRef}
        className={`pencil-surface ${eraser ? "eraser" : "drawing"} ${composerOpen ? "composer-open" : ""}`}
        data-testid="pencil-surface"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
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
                opacity={hoveredEraseId === stroke.id ? 0.35 : 0.95}
                data-draft-stroke-id={stroke.id}
              />
            ))}
          </g>
        </svg>
      </div>

      {pendingPin && pinFrame && <span className="comment-pin pending" role="status" aria-label={t("drawingSaving")}
        style={{ left: camera.x + (pinFrame.position.x + pendingPin.x) * camera.zoom,
          top: camera.y + (pinFrame.position.y + pendingPin.y) * camera.zoom }}>…</span>}
      {composerOpen && !busy && (
        <section
          className="drawing-composer"
          aria-label={t("drawingCommentTitle")}
          data-testid="drawing-composer"
          data-canvas-overlay=""
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onCloseComposer();
            }
          }}
        >
          <header className="drawing-composer-head">
            <h3>{t("drawingCommentTitle")}</h3>
            <span className="drawing-composer-meta">
              {language === "en"
                ? `${strokes.length} ${strokes.length === 1 ? "stroke" : "strokes"}${layerCount > 1 ? ` · ${layerCount} artboards` : ""}`
                : `${strokes.length} ${strokes.length === 1 ? "штрих" : strokes.length < 5 ? "штриха" : "штрихов"}${layerCount > 1 ? ` · ${layerCount} ${layerCount < 5 ? "макета" : "макетов"}` : ""}`}
            </span>
            <Button variant="ghost" icon="close" aria-label={t("cancel")} onClick={onCloseComposer} />
          </header>
          <form data-review-composer onSubmit={(event) => void submitDrawingComment(event)} onPaste={media.onPaste}
            onDragOver={(event) => event.preventDefault()} onDrop={media.onDrop}>
            <CommentTextarea
              ref={textareaRef}
              value={body}
              maxLength={100000}
              onChange={(event) => setBody(event.target.value)}
              onKeyDown={submitCommentOnEnter}
              placeholder={t("drawingPlaceholder")}
              aria-label={t("drawingCommentAria")}
              required={media.attachments.length === 0}
            />
            <AttachmentComposerStrip client={client} workingCopyId={project.workingCopyId}
              attachments={media.attachments} onChange={media.setAttachments} onAddFiles={media.addFiles}
              uploading={media.uploading} uploadError={media.uploadError} disabled={busy} compact />
            {error && <Notice error>{error}</Notice>}
            <div className="comment-compose-actions">
              {!publicSandbox && <AgentDeliveryControl delivery={delivery} />}
              <Button type="submit" variant="primary" disabled={busy || media.uploading || !hasContent}>
                {t("drawingAdd")}
              </Button>
            </div>
          </form>
        </section>
      )}
    </>
  );
}
