import { createPortal } from "react-dom";
import { useRef } from "react";
import type { RenderRecord } from "../../contracts/render.js";
import type { CaptureLivePreview } from "../../render/bridge-client.js";
import type { Thread } from "../../contracts/review.js";
import type { DesignClient } from "../api.js";
import { CommentDraftForm, useCommentDraft, type CommentDraftInput } from "../CommentDraftForm.js";
import type { Camera, OpenProject } from "../models.js";
import { Button, Notice } from "../primitives.js";
import { publicSandbox } from "../publicSandbox.js";
import type { CanvasScene } from "../scene.js";
import type { CommentPool } from "../useCommentPool.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { buildDrawingPayload, type DraftDrawingItem } from "./drawingUtils.js";
import { useDrawingAttachment } from "./useDrawingAttachment.js";
import { sandboxArtboardView, sandboxTourViewport } from "../../sandbox/previewLocation.js";
import type { CommentDeliveryMode } from "../CommentDeliveryActions.js";
import type { CommentSubmission } from "../useCommentSubmissions.js";
import { useCommentCreation, type CommentSaveAttempt } from "../useCommentCreation.js";

type Observation = Thread["observed"];

export interface DrawingCommentDraft {
  open: boolean;
  items: DraftDrawingItem[];
  selectedArtboardId?: string;
  isBlankArtboard: (id: string) => boolean;
  getRender: (id: string) => RenderRecord | undefined;
  getCapture: (id: string) => CaptureLivePreview | undefined;
  onClose: () => void;
  onSaved: (items: DraftDrawingItem[]) => void;
  canOpenSaved: (items: DraftDrawingItem[]) => boolean;
}

export function DrawingCommentComposer({ drawing, camera, scene, client, project, pool, onSaving, pinLayer }: {
  drawing: DrawingCommentDraft;
  camera: Camera;
  scene: CanvasScene;
  client: DesignClient;
  project: OpenProject;
  pool?: CommentPool;
  onSaving: (mode: CommentDeliveryMode, items: DraftDrawingItem[]) => CommentSubmission;
  pinLayer: HTMLElement | null;
}) {
  const { open, items, selectedArtboardId, isBlankArtboard, getRender, getCapture, onClose } = drawing;
  const { language, t } = useWorkbenchLanguage();
  const creation = useCommentCreation(client);
  const submitted = useRef<{ attempt: CommentSaveAttempt; items: DraftDrawingItem[] }>(undefined);

  const payload = open ? buildDrawingPayload(items, scene.frames, selectedArtboardId) : null;

  function readyRenderFor(id: string) {
    const board = scene.frames.find(({ artboard }) => artboard.id === id)?.artboard;
    const record = getRender(id);
    if (!board || record?.status !== "ready" || record.theme !== board.theme || record.scenario !== board.scenario.id ||
      record.viewport.width !== board.viewport.width || record.viewport.height !== board.viewport.height ||
      (client.identity?.mode === "server" && record.contentRevision !== project.contentRevision)) return undefined;
    return record;
  }

  function observeDrawing(drawing: NonNullable<typeof payload>): Observation | undefined {
    const board = scene.frames.find(({ artboard }) => artboard.id === drawing.primaryArtboardId)?.artboard;
    if (!board) return;
    const observationScene = { theme: board.theme, viewport: board.viewport, scenario: board.scenario.id, scroll: { x: 0, y: 0 } };
    const populated = drawing.drawingGeometry.layers.filter(layer => !isBlankArtboard(layer.artboardId));
    if (populated.length === 0 && (publicSandbox || client.identity?.mode === "local")) {
      return { ...observationScene, kind: "artboard_geometry", contentRevision: project.contentRevision };
    }
    const record = readyRenderFor(board.id);
    const mixed = populated.length > 0 && populated.length < drawing.drawingGeometry.layers.length;
    if (!record || (mixed && populated.some(layer => !readyRenderFor(layer.artboardId)))) return;
    return { ...observationScene, renderId: record.renderId, contentRevision: record.contentRevision };
  }

  const observed = payload && observeDrawing(payload);
  const layers = observed && payload ? payload.drawingGeometry.layers.flatMap(layer => {
    const artboard = scene.frames.find(frame => frame.artboard.id === layer.artboardId)?.artboard;
    const render = readyRenderFor(layer.artboardId);
    return artboard ? [{ layer, artboard, blank: isBlankArtboard(layer.artboardId), render, capture: render && getCapture(render.renderId) }] : [];
  }) : [];
  const snapshotAvailable = !publicSandbox || layers.every(({ artboard, blank, capture }) => blank || capture ||
    sandboxArtboardView(artboard) !== "admin" && artboard.viewport.width === sandboxTourViewport.width && artboard.viewport.height === sandboxTourViewport.height);
  const snapshot = useDrawingAttachment(client, project.workingCopyId, observed?.contentRevision ?? project.contentRevision,
    open && snapshotAvailable && !creation.retry, layers, creation.captureGeneration);
  const draft = useCommentDraft(client, project.workingCopyId, { pool, enabled: open, visible: open, autoAttachment: snapshotAvailable ? {
    image: snapshot.image, pending: snapshot.pending ? t("drawingImagePending") : undefined,
  } : undefined, retryAttachments: creation.retry?.attachments });

  if (!open) return null;

  async function create({ body, attachmentIds, attachments, mode }: CommentDraftInput) {
    const prepared = creation.prepare(drawingInput(body, attachmentIds), attachments);
    if (!prepared) return;
    if (submitted.current?.attempt !== prepared.attempt) submitted.current = { attempt: prepared.attempt, items };
    const submission = onSaving(mode, submitted.current.items);
    const thread = await prepared.save();
    return { thread, acknowledge: () => submission.saved(thread) };
  }

  function drawingInput(body: string, attachmentIds: string[]) {
    if (!payload || !observed || snapshotAvailable && !snapshot.image) return;
    const { primaryArtboardId: artboardId, drawingGeometry, targetRect } = payload;
    const { x, y } = drawingGeometry.pin;
    return {
      workingCopyId: project.workingCopyId,
      target: { projectId: project.projectId, artboardId, kind: "region" as const, rect: targetRect, hints: { relativePoint: { x, y } } },
      drawingGeometry,
      ...(!publicSandbox && observed.renderId && snapshot.metadata ? { drawingLayerRenders: snapshot.metadata } : {}),
      observed,
      changeScope: { kind: "artboard" as const, artboardId },
      body: body.trim(),
      attachmentIds: snapshot.inline ? attachmentIds.filter(id => id !== snapshot.image?.attachmentId) : attachmentIds,
      ...(snapshot.inline ? { inlineAttachments: [snapshot.inline] } : {}),
      ...(snapshot.image ? { drawingAttachmentId: snapshot.image.attachmentId } : {}),
    };
  }

  const pin = draft.pending && payload?.drawingGeometry.pin;
  const frame = pin && scene.frames.find(({ artboard }) => artboard.id === pin.artboardId);
  const strokeCount = items.filter(item => "points" in item).length;
  const layerCount = payload?.drawingGeometry.layers.length ?? 0;
  const title = t("drawingCommentTitle");
  const count = strokeCount < items.length ? t("drawingItemCount").replace("{count}", String(items.length))
    : drawingStrokeCount(language, strokeCount, layerCount);
  const notice = snapshot.error || (!payload ? t("drawingNeedStroke") : !observed ? t("drawingNeedsRender") : "");

  return (
    <>
      <header className="canvas-comment-heading" data-comment-drag-handle="">
        <h2 data-no-drag="">{title}</h2>
        <span className="drawing-composer-meta" data-no-drag="">{count}</span>
        <Button variant="ghost" icon="close" aria-label={t("cancel")} onClick={onClose} />
      </header>
      <CommentDraftForm draft={draft} label={t("drawingCommentAria")} placeholder={t("drawingPlaceholder")}
        blocked={!observed && !creation.retry} alwaysShowOptions={client.identity?.mode !== "external"} create={create}
        notice={!creation.retry && notice && <Notice error>{notice}{snapshot.error && <Button variant="ghost" onClick={snapshot.retry}>{t("drawingImageRetry")}</Button>}</Notice>} />
      {pinLayer && pin && frame && createPortal(
        <span className="comment-pin pending" role="status" aria-label={t("drawingSaving")}
          style={{ left: camera.x + (frame.position.x + pin.x) * camera.zoom,
            top: camera.y + (frame.position.y + pin.y) * camera.zoom }}>…</span>,
        pinLayer,
      )}
    </>
  );
}

function drawingStrokeCount(language: "ru" | "en", strokes: number, layers: number): string {
  if (language === "en") return `${strokes} ${strokes === 1 ? "stroke" : "strokes"}${layers > 1 ? ` · ${layers} artboards` : ""}`;
  const plural = new Intl.PluralRules(language);
  const form = plural.select(strokes);
  const strokeLabel = form === "one" ? "штрих" : form === "few" ? "штриха" : "штрихов";
  const layersLabel = plural.select(layers) === "one" ? "макет" : plural.select(layers) === "few" ? "макета" : "макетов";
  return `${strokes} ${strokeLabel}${layers > 1 ? ` · ${layers} ${layersLabel}` : ""}`;
}
