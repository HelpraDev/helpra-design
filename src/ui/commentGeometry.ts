import { commentPopupMargin } from "./commentPopupDrag.js";
import type { Rect } from "../contracts/common.js";
import { markerNodeKey } from "./previewMarkerRects.js";
import type { Anchor, AnchorResolution, Thread } from "../contracts/review.js";
import { anchorClickPoint } from "../contracts/review-geometry.js";
import type { Camera, Comments, OpenProject } from "./models.js";
import type { PreviewContext } from "./Preview.js";
import type { CanvasScene, SceneFrame } from "./scene.js";
import type { FrameRender } from "./useCanvasRenders.js";
import { projectArtboardOrigin, type CanvasPixelGrid } from "./camera.js";

export interface CommentGeometry {
  project: OpenProject;
  scene: CanvasScene;
  framesById?: ReadonlyMap<string, SceneFrame>;
  camera: Camera;
  pixelGrid?: CanvasPixelGrid;
  records: Map<string, FrameRender>;
  contexts: Map<string, PreviewContext>;
}
export interface ScreenPoint {
  x: number;
  y: number;
}
export interface BoxSize {
  width: number;
  height: number;
}

interface ThreadAnchor {
  thread: Thread;
  anchorStatus?: AnchorResolution;
  anchorPending?: boolean;
}

function isConfirmedMissingNode({ thread, anchorStatus, anchorPending }: ThreadAnchor): boolean {
  return thread.target.kind === "node" && !anchorPending && anchorStatus?.status === "missing";
}

function currentPreview(anchor: Anchor, geometry: CommentGeometry) {
  const { project, scene, records, contexts } = geometry;
  const frame = geometry.framesById?.get(anchor.artboardId) ?? scene.frames.find(
    ({ artboard }) => artboard.id === anchor.artboardId,
  );
  const rendered = records.get(anchor.artboardId);
  const record = rendered?.record;
  if (
    !frame ||
    rendered?.status !== "ready" ||
    !record ||
    record.status !== "ready" ||
    anchor.projectId !== project.projectId ||
    record.projectId !== project.projectId ||
    record.workingCopyId !== project.workingCopyId ||
    record.artboardId !== frame.artboard.id
  )
    return null;
  const context = contexts.get(record.renderId);
  if (
    !context ||
    context.record.renderId !== record.renderId ||
    context.record.contentRevision !== record.contentRevision ||
    context.record.artboardId !== record.artboardId
  )
    return null;
  return { frame, record, context };
}

function liveRect(anchor: Anchor, context: PreviewContext): Rect | null {
  if (anchor.kind === "region") return anchor.rect ?? null;
  const key = markerNodeKey(anchor);
  if (context.markerRects?.has(key)) return context.markerRects.get(key) ?? null;
  const matches = context.nodes.filter(
    (node) =>
      node.nodeId === anchor.nodeId && node.instanceId === anchor.instanceId,
  );
  return matches.length === 1 ? (matches[0]?.rect ?? null) : null;
}

function sameRect(first: Rect | undefined, second: Rect | undefined): boolean {
  return Boolean(
    first &&
      second &&
      first.x === second.x &&
      first.y === second.y &&
      first.width === second.width &&
      first.height === second.height,
  );
}

function anchorPin(
  anchor: Anchor, rect: Rect | null,
  scroll: ScreenPoint,
  drawingPin?: Thread["drawingGeometry"],
) {
  // Pencil strokes are drawn on the artboard frame, outside the scrolling document.
  if (anchor.kind === "region" && drawingPin?.pin.artboardId === anchor.artboardId)
    return { point: { x: drawingPin.pin.x, y: drawingPin.pin.y } };
  const documentPoint = rect && rect.width > 0 && rect.height > 0
    ? anchorClickPoint(anchor, rect) ?? { x: rect.x + rect.width, y: rect.y }
    : anchor.hints?.relativePoint;
  return documentPoint ? {
    point: { x: documentPoint.x - scroll.x, y: documentPoint.y - scroll.y },
    documentPoint,
  } : undefined;
}

export function isPointInViewport(point: ScreenPoint, viewport: BoxSize): boolean {
  return point.x >= 0 && point.y >= 0 && point.x <= viewport.width && point.y <= viewport.height;
}

/** Source-document coordinates become unscaled workspace CSS pixels once. */
export function commentAnchorGeometry(
  anchor: Anchor,
  geometry: CommentGeometry,
  expectedRenderId?: string,
  drawing?: Thread["drawingGeometry"],
) {
  const preview = currentPreview(anchor, geometry);
  if (
    !preview ||
    (expectedRenderId && preview.record.renderId !== expectedRenderId)
  )
    return null;
  return projectAnchor(anchor, liveRect(anchor, preview.context), geometry, preview.frame,
    preview.record.viewport, preview.context.scroll, drawing);
}

export function draftAnchorGeometry(anchor: Anchor, geometry: CommentGeometry, record: PreviewContext["record"], scroll: ScreenPoint) {
  const frame = geometry.framesById?.get(anchor.artboardId);
  if (!frame || record.artboardId !== frame.artboard.id || record.workingCopyId !== geometry.project.workingCopyId) return null;
  return projectAnchor(anchor, anchor.rect, geometry, frame, record.viewport,
    geometry.contexts.get(record.renderId)?.scroll ?? scroll);
}

function projectAnchor(anchor: Anchor, rect: Rect | null | undefined, { camera, pixelGrid }: CommentGeometry, frame: SceneFrame,
  viewport: BoxSize, scroll: ScreenPoint, drawing?: Thread["drawingGeometry"]) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const point = anchorPin(anchor, rect, scroll, drawing)?.point;
  // A scrolled-out target must not put a pin over a different frame.
  if (!point || !isPointInViewport(point, viewport)) return null;
  const { x: frameLeft, y: frameTop } = projectArtboardOrigin(camera, frame.position, pixelGrid);
  const left = rect.x - (drawing ? 0 : scroll.x);
  const top = rect.y - (drawing ? 0 : scroll.y);
  const visibleLeft = Math.max(0, left);
  const visibleTop = Math.max(0, top);
  const visibleWidth = Math.min(viewport.width, left + rect.width) - visibleLeft;
  const visibleHeight = Math.min(viewport.height, top + rect.height) - visibleTop;
  return {
    point: { x: frameLeft + point.x * camera.zoom, y: frameTop + point.y * camera.zoom },
    outline: anchor.kind === "region" && visibleWidth > 0 && visibleHeight > 0 && {
      left: frameLeft + visibleLeft * camera.zoom,
      top: frameTop + visibleTop * camera.zoom,
      width: visibleWidth * camera.zoom,
      height: visibleHeight * camera.zoom,
    },
  };
}

export function commentThreadGeometry(
  item: Comments["threads"][number],
  comments: Comments,
  geometry: CommentGeometry,
) {
  const { thread, anchorStatus } = item;
  const anchor = anchorStatus.anchor;
  if (
    comments.projectId !== geometry.project.projectId ||
    comments.workingCopyId !== geometry.project.workingCopyId ||
    comments.contentRevision !== geometry.project.contentRevision ||
    item.anchorPending ||
    anchorStatus.status !== "exact"
  )
    return null;
  if (thread.drawingGeometry && !thread.observed.renderId) {
    const frame = geometry.framesById?.get(anchor.artboardId) ?? geometry.scene.frames.find(({ artboard }) => artboard.id === anchor.artboardId);
    const rect = anchorStatus.rect;
    const pin = thread.drawingGeometry.pin;
    if (!frame || !rect || !sameRect(rect, anchor.rect) || pin.artboardId !== frame.artboard.id) return null;
    const { camera, pixelGrid } = geometry;
    const { zoom } = camera;
    const { x: left, y: top } = projectArtboardOrigin(camera, frame.position, pixelGrid);
    return { point: { x: left + pin.x * zoom, y: top + pin.y * zoom },
      outline: { left: left + rect.x * zoom, top: top + rect.y * zoom, width: rect.width * zoom, height: rect.height * zoom } };
  }
  if (
    anchor.kind === "region" &&
    (thread.observed.renderId !== anchorStatus.renderId ||
      thread.observed.contentRevision !== geometry.records.get(anchor.artboardId)?.record?.contentRevision ||
      !sameRect(thread.target.rect, anchor.rect) ||
      !sameRect(anchor.rect, anchorStatus.rect))
  )
    return null;
  return commentAnchorGeometry(anchor, geometry, anchorStatus.renderId, thread.drawingGeometry);
}

function clampToViewport(point: ScreenPoint, viewport: BoxSize): ScreenPoint {
  return {
    x: Math.max(0, Math.min(viewport.width, point.x)),
    y: Math.max(0, Math.min(viewport.height, point.y)),
  };
}

/**
 * Projects saved coordinates while live geometry is unavailable.
 * A confirmed missing node has no current pin.
 */
export function commentFallbackPinGeometry(
  item: Comments["threads"][number],
  geometry: CommentGeometry,
) {
  if (isConfirmedMissingNode(item)) return null;
  const { thread } = item;
  const anchor = effectiveCommentAnchor(item);
  const frame = geometry.framesById?.get(anchor.artboardId) ?? geometry.scene.frames.find(
    ({ artboard }) => artboard.id === anchor.artboardId,
  );
  if (!frame) return null;

  // If the live preview IS ready and resolved the DOM node, and it's simply scrolled offscreen,
  // keep it hidden instead of forcing a fallback pin over another frame.
  const preview = currentPreview(anchor, geometry);
  if (preview) {
    const resolvedRect = liveRect(anchor, preview.context);
    if (resolvedRect && resolvedRect.width > 0 && resolvedRect.height > 0) {
      const livePoint = anchorPin(anchor, resolvedRect, preview.context.scroll, thread.drawingGeometry)?.point;
      if (livePoint && !isPointInViewport(livePoint, preview.record.viewport)) return null;
    }
  }

  const viewport = preview?.record.viewport ?? frame.artboard.viewport;
  const scroll = preview?.context.scroll ?? thread.observed.scroll ?? { x: 0, y: 0 };
  let localPoint: ScreenPoint | undefined;

  if (thread.drawingGeometry?.pin.artboardId === frame.artboard.id) {
    localPoint = { x: thread.drawingGeometry.pin.x, y: thread.drawingGeometry.pin.y };
  } else if (anchor.hints?.relativePoint) {
    const rp = anchor.hints.relativePoint;
    const adjusted = { x: rp.x - scroll.x, y: rp.y - scroll.y };
    localPoint = isPointInViewport(adjusted, viewport)
      ? adjusted
      : isPointInViewport(rp, viewport)
        ? rp
        : clampToViewport(adjusted, viewport);
  } else if (anchor.rect && anchor.rect.width > 0 && anchor.rect.height > 0) {
    const click = anchorClickPoint(anchor, anchor.rect) ?? {
      x: anchor.rect.x + anchor.rect.width / 2,
      y: anchor.rect.y + anchor.rect.height / 2,
    };
    localPoint = clampToViewport({ x: click.x - scroll.x, y: click.y - scroll.y }, viewport);
  } else if (thread.drawingGeometry?.bounds) {
    const b = thread.drawingGeometry.bounds;
    localPoint = clampToViewport({ x: b.x + b.width / 2, y: b.y + b.height / 2 }, viewport);
  }

  if (!localPoint) return null;
  const { camera, pixelGrid } = geometry;
  const { x: frameLeft, y: frameTop } = projectArtboardOrigin(camera, frame.position, pixelGrid);
  return {
    point: {
      x: frameLeft + localPoint.x * camera.zoom,
      y: frameTop + localPoint.y * camera.zoom,
    },
    outline: undefined,
  };
}

export interface ResolvedArtboardPin {
  artboardId: string;
  point: ScreenPoint;
  documentPoint?: ScreenPoint;
}

export function effectiveCommentAnchor(
  item: ThreadAnchor,
): Anchor {
  return item.anchorStatus?.status === "exact"
    ? item.anchorStatus.anchor
    : item.thread.target;
}

export function commentVerifiedLivePin(
  item: ThreadAnchor,
  records: ReadonlyMap<string, FrameRender>,
  contexts: ReadonlyMap<string, PreviewContext>,
): ResolvedArtboardPin | undefined {
  const { thread, anchorStatus } = item;
  const anchor = effectiveCommentAnchor(item);
  const rendered = records.get(anchor.artboardId);
  const record = rendered?.record;
  if (
    item.anchorPending ||
    !record ||
    rendered?.status !== "ready" ||
    record.status !== "ready" ||
    (anchorStatus?.status === "exact" &&
      anchorStatus.renderId &&
      anchorStatus.renderId !== record.renderId)
  ) {
    return undefined;
  }
  const context = contexts.get(record.renderId);
  if (!context || context.record.renderId !== record.renderId) {
    return undefined;
  }
  const rect = liveRect(anchor, context);
  if (!rect || rect.width <= 0 || rect.height <= 0) return undefined;
  const pin = anchorPin(anchor, rect, context.scroll, thread.drawingGeometry);
  return pin ? { artboardId: anchor.artboardId, ...pin } : undefined;
}

export function commentLiveArtboardPin(
  item: ThreadAnchor,
  records: ReadonlyMap<string, FrameRender>,
  contexts: ReadonlyMap<string, PreviewContext>,
): ResolvedArtboardPin | null {
  if (isConfirmedMissingNode(item)) return null;
  const { thread } = item;
  const anchor = effectiveCommentAnchor(item);
  const rendered = records.get(anchor.artboardId);
  const record = rendered?.record;
  const context =
    record &&
    rendered?.status === "ready" &&
    record.status === "ready"
      ? contexts.get(record.renderId)
      : undefined;
  const rect = context ? liveRect(anchor, context) : (anchor.rect ?? null);
  const pin = anchorPin(anchor, rect, context?.scroll ?? { x: 0, y: 0 }, thread.drawingGeometry);
  return pin ? { artboardId: anchor.artboardId, ...pin } : null;
}

export function positionCommentPopup(
  point: ScreenPoint | null,
  viewport: BoxSize,
  popup: BoxSize,
): ScreenPoint {
  const margin = commentPopupMargin;
  const gap = 18;
  const width = Math.min(popup.width, Math.max(0, viewport.width - margin * 2));
  const height = Math.min(
    popup.height,
    Math.max(0, viewport.height - margin * 2),
  );
  const preferredX = point
    ? point.x + gap + width <= viewport.width - margin
      ? point.x + gap
      : point.x - gap - width
    : (viewport.width - width) / 2;
  return {
    x: Math.max(margin, Math.min(preferredX, viewport.width - width - margin)),
    y: Math.max(
      margin,
      Math.min(point ? point.y - 20 : 72, viewport.height - height - margin),
    ),
  };
}
