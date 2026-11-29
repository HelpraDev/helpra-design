import type { Rect } from "../contracts/common.js";
import type { SpacingMeasurement } from "../contracts/render.js";
import type { Camera } from "./camera.js";

export interface Point { x: number; y: number }
export interface SpacingGuide { from: Point; to: Point; value: number; axis: "x" | "y" }
export interface SpacingFigure { selected: Rect; hovered: Rect; guides: SpacingGuide[] }

const right = (rect: Rect) => rect.x + rect.width;
const bottom = (rect: Rect) => rect.y + rect.height;

/** Middle of the shared projection on one axis, or the selected box's center when disjoint. */
function overlapCenter(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const start = Math.max(aStart, bStart);
  const end = Math.min(aEnd, bEnd);
  return start < end ? (start + end) / 2 : (aStart + aEnd) / 2;
}

/** Guides in logical document CSS pixels, as reported by the SDK (scroll included once). */
export function spacingFigure(measurement: SpacingMeasurement): SpacingFigure {
  const { selectedRect: child, hoveredRect: other } = measurement;
  const guides: SpacingGuide[] = [];
  if (measurement.relation === "parent") {
    const { insets } = measurement;
    const cx = child.x + child.width / 2;
    const cy = child.y + child.height / 2;
    guides.push(
      { axis: "y", value: insets.top, from: { x: cx, y: other.y }, to: { x: cx, y: child.y } },
      { axis: "y", value: insets.bottom, from: { x: cx, y: bottom(child) }, to: { x: cx, y: bottom(other) } },
      { axis: "x", value: insets.left, from: { x: other.x, y: cy }, to: { x: child.x, y: cy } },
      { axis: "x", value: insets.right, from: { x: right(child), y: cy }, to: { x: right(other), y: cy } },
    );
  } else {
    if (measurement.gapX > 0) {
      const y = overlapCenter(child.y, bottom(child), other.y, bottom(other));
      const [start, end] = right(child) <= other.x ? [right(child), other.x] : [right(other), child.x];
      guides.push({ axis: "x", value: measurement.gapX, from: { x: start, y }, to: { x: end, y } });
    }
    if (measurement.gapY > 0) {
      const x = overlapCenter(child.x, right(child), other.x, right(other));
      const [start, end] = bottom(child) <= other.y ? [bottom(child), other.y] : [bottom(other), child.y];
      guides.push({ axis: "y", value: measurement.gapY, from: { x, y: start }, to: { x, y: end } });
    }
  }
  return { selected: child, hovered: other, guides: guides.filter((guide) => guide.value !== 0) };
}

export interface FrameProjection {
  /** Frame origin in unscaled canvas coordinates. */
  frame: Point;
  /** Preview scroll in logical CSS pixels. */
  scroll: Point;
  camera: Camera;
}

/** Document point to workspace-local screen pixels: subtract scroll once, then apply the camera. */
export function projectPoint(point: Point, { frame, scroll, camera }: FrameProjection): Point {
  return {
    x: camera.x + (frame.x + point.x - scroll.x) * camera.zoom,
    y: camera.y + (frame.y + point.y - scroll.y) * camera.zoom,
  };
}

export function projectRect(rect: Rect, projection: FrameProjection): Rect {
  const origin = projectPoint(rect, projection);
  return { ...origin, width: rect.width * projection.camera.zoom, height: rect.height * projection.camera.zoom };
}

export function projectFigure(figure: SpacingFigure, projection: FrameProjection): SpacingFigure {
  return {
    selected: projectRect(figure.selected, projection),
    hovered: projectRect(figure.hovered, projection),
    guides: figure.guides.map((guide) => ({
      ...guide,
      from: projectPoint(guide.from, projection),
      to: projectPoint(guide.to, projection),
    })),
  };
}

/** Distances stay in logical pixels; fractional layout keeps at most one decimal. */
export function formatDistance(value: number): string {
  return `${Number.isInteger(value) ? value : Math.round(value * 10) / 10}`;
}
