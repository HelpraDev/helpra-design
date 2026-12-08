import type { Rect } from "../../contracts/common.js";
import { DEFAULT_DRAWING_STROKE_WIDTH, DRAWING_TEXT_SIZES, drawingTextBounds } from "../../contracts/review.js";
import type {
  DrawingArtboardLayer,
  DrawingColorToken,
  DrawingGeometry,
  DrawingPoint,
  DrawingStroke,
  DrawingText,
} from "../../contracts/review.js";
import type { SceneFrame } from "../scene.js";

export interface DraftStroke {
  id: string;
  colorToken: DrawingColorToken;
  width: number;
  points: DrawingPoint[];
}
export type DraftDrawingItem = DraftStroke | DrawingText;

export const DRAWING_WIDTHS = [2, DEFAULT_DRAWING_STROKE_WIDTH, 8, 14] as const;
export function drawingFontSize(width: number): DrawingText["fontSize"] {
  return DRAWING_TEXT_SIZES[DRAWING_WIDTHS.findIndex(value => value === width)] ?? 18;
}

export function drawingWidthForFontSize(fontSize: DrawingText["fontSize"]): number {
  return DRAWING_WIDTHS[DRAWING_TEXT_SIZES.indexOf(fontSize)] ?? DEFAULT_DRAWING_STROKE_WIDTH;
}

export function eraserRadiusForWidth(width: number): number {
  return 8 + width * 2;
}

export const DRAWING_COLORS: readonly {
  token: DrawingColorToken;
  labelKey: "drawingColorCopper" | "drawingColorBlue" | "drawingColorGreen" | "drawingColorViolet";
  cssVar: string;
}[] = [
  { token: "copper", labelKey: "drawingColorCopper", cssVar: "var(--note-label-copper-dot)" },
  { token: "blue", labelKey: "drawingColorBlue", cssVar: "var(--note-label-blue-dot)" },
  { token: "green", labelKey: "drawingColorGreen", cssVar: "var(--note-label-green-dot)" },
  { token: "violet", labelKey: "drawingColorViolet", cssVar: "var(--note-label-violet-dot)" },
];

export function drawingColorCss(token: DrawingColorToken): string {
  switch (token) {
    case "copper":
      return "var(--note-label-copper-dot)";
    case "blue":
      return "var(--note-label-blue-dot)";
    case "green":
      return "var(--note-label-green-dot)";
    case "violet":
      return "var(--note-label-violet-dot)";
  }
}

export function smoothStrokePath(points: readonly DrawingPoint[]): string {
  if (points.length === 0) return "";
  const first = points[0];
  if (!first) return "";
  if (points.length === 1) {
    return `M ${first.x} ${first.y} L ${first.x + 0.1} ${first.y}`;
  }
  let d = `M ${first.x} ${first.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const cur = points[i];
    const next = points[i + 1];
    if (!cur || !next) continue;
    const mx = (cur.x + next.x) / 2;
    const my = (cur.y + next.y) / 2;
    d += ` Q ${cur.x} ${cur.y} ${mx} ${my}`;
  }
  const last = points[points.length - 1];
  if (last) d += ` L ${last.x} ${last.y}`;
  return d;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampCoord(value: number, max: number): number {
  return Math.max(0, Math.min(max, round1(value)));
}

/** Liang–Barsky clipping of a segment to [0..width, 0..height]. */
function clipSegment(
  a: DrawingPoint,
  b: DrawingPoint,
  width: number,
  height: number,
): [DrawingPoint, DrawingPoint] | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const checks: readonly [number, number][] = [
    [-dx, a.x],
    [dx, width - a.x],
    [-dy, a.y],
    [dy, height - a.y],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return [
    { x: clampCoord(a.x + t0 * dx, width), y: clampCoord(a.y + t0 * dy, height) },
    { x: clampCoord(a.x + t1 * dx, width), y: clampCoord(a.y + t1 * dy, height) },
  ];
}

/** Splits and clips a local-space polyline into sub-polylines strictly inside [0..width, 0..height]. */
export function clipPolylineToViewport(
  points: readonly DrawingPoint[],
  width: number,
  height: number,
): DrawingPoint[][] {
  if (points.length === 0) return [];
  const first = points[0];
  if (!first) return [];
  if (points.length === 1) {
    if (first.x < 0 || first.y < 0 || first.x > width || first.y > height) return [];
    const p0 = { x: clampCoord(first.x, width), y: clampCoord(first.y, height) };
    const p1 = { x: clampCoord(p0.x + (p0.x + 1 <= width ? 1 : -1), width), y: p0.y };
    return [[p0, p1]];
  }
  const chunks: DrawingPoint[][] = [];
  let active: DrawingPoint[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (!a || !b) continue;
    const clipped = clipSegment(a, b, width, height);
    if (!clipped) {
      if (active.length >= 2) chunks.push(active);
      active = [];
      continue;
    }
    const [c0, c1] = clipped;
    const prev = active[active.length - 1];
    if (!prev) {
      active = [c0, c1];
    } else if (Math.hypot(prev.x - c0.x, prev.y - c0.y) <= 0.25) {
      active.push(c1);
    } else {
      if (active.length >= 2) chunks.push(active);
      active = [c0, c1];
    }
  }
  if (active.length >= 2) chunks.push(active);
  return chunks;
}

function strokeBounds(points: readonly DrawingPoint[]): Rect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

function clampRectToViewport(rect: Rect, width: number, height: number): Rect {
  const x = Math.max(0, Math.min(Math.floor(rect.x), Math.max(0, width - 2)));
  const y = Math.max(0, Math.min(Math.floor(rect.y), Math.max(0, height - 2)));
  const right = Math.max(x + 2, Math.min(Math.ceil(rect.x + rect.width), width));
  const bottom = Math.max(y + 2, Math.min(Math.ceil(rect.y + rect.height), height));
  return {
    x,
    y,
    width: Math.max(2, Math.min(width - x, right - x)),
    height: Math.max(2, Math.min(height - y, bottom - y)),
  };
}

export interface BuiltDrawingPayload {
  primaryArtboardId: string;
  targetRect: Rect;
  drawingGeometry: DrawingGeometry;
}

/** Projects canvas-world draft strokes into strictly viewport-clipped per-artboard DrawingGeometry layers. */
export function buildDrawingPayload(
  items: readonly DraftDrawingItem[],
  frames: readonly SceneFrame[],
  preferredArtboardId?: string,
): BuiltDrawingPayload | null {
  if (items.length === 0 || frames.length === 0) return null;

  const layers: DrawingArtboardLayer[] = [];
  const boundsByArtboard = new Map<string, Rect>();
  let primaryFrame: SceneFrame | null = null;
  let primaryScore = -1;
  const textsByArtboard = projectDrawingTexts(items, frames, preferredArtboardId);

  for (const frame of frames) {
    const { width, height } = frame.artboard.viewport;
    const clippedStrokes: DrawingStroke[] = [];
    const texts = textsByArtboard.get(frame.artboard.id) ?? [];
    for (const stroke of items) {
      if ("text" in stroke) continue;
      const localPoints = stroke.points.map((pt) => ({
        x: pt.x - frame.position.x,
        y: pt.y - frame.position.y,
      }));
      const segments = clipPolylineToViewport(localPoints, width, height);
      for (const [segIndex, seg] of segments.entries()) {
        if (clippedStrokes.length >= 200) break;
        clippedStrokes.push({
          id: segIndex === 0 ? stroke.id : `${stroke.id}-${segIndex}`,
          colorToken: stroke.colorToken,
          strokeWidth: Math.max(1, Math.min(16, stroke.width)),
          points: seg,
        });
      }
    }
    if (!clippedStrokes.length && !texts.length) continue;
    const allPoints = clippedStrokes.flatMap((s) => s.points);
    const textPoints = texts.flatMap(text => {
      const rect = drawingTextBounds(text, frame.artboard.viewport);
      return [text.position, { x: rect.x + rect.width, y: rect.y + rect.height }];
    });
    const clampedBounds = clampRectToViewport(strokeBounds([...allPoints, ...textPoints]), width, height);
    boundsByArtboard.set(frame.artboard.id, clampedBounds);
    layers.push({
      artboardId: frame.artboard.id,
      viewport: { width, height },
      strokes: clippedStrokes,
      ...(texts.length ? { texts } : {}),
    });
    const score =
      allPoints.length + textPoints.length +
      (frame.artboard.id === preferredArtboardId ? 0.5 : 0);
    if (score > primaryScore) {
      primaryScore = score;
      primaryFrame = frame;
    }
  }

  if (layers.length === 0 || !primaryFrame) return null;
  const primaryLayer =
    layers.find((l) => l.artboardId === primaryFrame.artboard.id) ?? layers[0];
  if (!primaryLayer) return null;
  const primaryBounds =
    boundsByArtboard.get(primaryLayer.artboardId) ?? {
      x: 0,
      y: 0,
      width: Math.min(40, primaryFrame.artboard.viewport.width),
      height: Math.min(40, primaryFrame.artboard.viewport.height),
    };
  const pin = {
    artboardId: primaryLayer.artboardId,
    x: clampCoord(primaryBounds.x + primaryBounds.width, primaryFrame.artboard.viewport.width),
    y: clampCoord(primaryBounds.y, primaryFrame.artboard.viewport.height),
  };

  return {
    primaryArtboardId: primaryLayer.artboardId,
    targetRect: primaryBounds,
    drawingGeometry: {
      schemaVersion: 1,
      coordSpace: "artboard-px",
      pin,
      bounds: primaryBounds,
      layers,
    },
  };
}

function projectDrawingTexts(items: readonly DraftDrawingItem[], frames: readonly SceneFrame[], preferredArtboardId?: string) {
  const result = new Map<string, DrawingText[]>();
  for (const item of items) {
    if (!("text" in item)) continue;
    const frame = drawingTextFrame(item.position, frames, preferredArtboardId);
    if (!frame) continue;
    const { id } = frame.artboard;
    const texts = result.get(id) ?? [];
    if (texts.length >= 200) continue;
    texts.push({ ...item, position: { x: item.position.x - frame.position.x, y: item.position.y - frame.position.y } });
    result.set(id, texts);
  }
  return result;
}

export function drawingTextFrame(point: DrawingPoint, frames: readonly SceneFrame[], preferredArtboardId?: string) {
  const containing = frames.filter(({ position, artboard: { viewport } }) =>
    point.x >= position.x && point.y >= position.y &&
    point.x < position.x + viewport.width && point.y < position.y + viewport.height);
  return containing.find(({ artboard }) => artboard.id === preferredArtboardId) ?? containing.at(-1);
}
