import { drawingTextBounds, type DrawingPoint, type DrawingText } from "../../contracts/review.js";
import { clipPolylineToViewport, type DraftDrawingItem, type DraftStroke } from "./drawingUtils.js";

type Interval = [start: number, end: number];
const epsilon = 1e-9;

function diskInterval(a: DrawingPoint, b: DrawingPoint, center: DrawingPoint, radius: number): Interval | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const x = center.x - a.x;
  const y = center.y - a.y;
  const length = Math.hypot(dx, dy);
  if (!length) return Math.hypot(x, y) < radius ? [0, 1] : null;
  const along = (x * dx + y * dy) / length;
  const across = (x * dy - y * dx) / length;
  if (Math.abs(across) >= radius) return null;
  const halfChord = Math.sqrt((radius - across) * (radius + across));
  return [(along - halfChord) / length, (along + halfChord) / length];
}

function axisInterval(from: number, to: number, min: number, max: number): Interval {
  if (from === to) return from > min && from < max ? [0, 1] : [1, 0];
  const entry = (min - from) / (to - from);
  const exit = (max - from) / (to - from);
  return [Math.min(entry, exit), Math.max(entry, exit)];
}

function capsule(
  from: DrawingPoint, to: DrawingPoint,
): (a: DrawingPoint, b: DrawingPoint, radius: number) => Interval | null {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  if (!length) return (a, b, radius) => diskInterval(a, b, from, radius);
  const ux = (to.x - from.x) / length;
  const uy = (to.y - from.y) / length;
  const project = (p: DrawingPoint): DrawingPoint => {
    const x = p.x - from.x;
    const y = p.y - from.y;
    return { x: x * ux + y * uy, y: y * ux - x * uy };
  };
  return (a, b, radius) => {
    const start = project(a);
    const end = project(b);
    const along = axisInterval(start.x, end.x, 0, length);
    const across = axisInterval(start.y, end.y, -radius, radius);
    const middle: Interval = [Math.max(along[0], across[0]), Math.min(along[1], across[1])];
    // A capsule is convex. The strip and its round ends form one interval on the segment.
    const intervals = [middle, diskInterval(a, b, from, radius), diskInterval(a, b, to, radius)]
      .filter((span): span is Interval => span !== null && span[0] < span[1]);
    if (!intervals.length) return null;
    return [Math.min(...intervals.map(span => span[0])), Math.max(...intervals.map(span => span[1]))];
  };
}

function interpolate(a: DrawingPoint, b: DrawingPoint, t: number): DrawingPoint {
  return t === 0 ? a : t === 1 ? b : { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function cutStroke(stroke: DraftStroke, cut: ReturnType<typeof capsule>, radius: number, fragmentPrefix: string): DraftStroke[] {
  const first = stroke.points[0];
  if (!first) return [];
  // Leave enough room for the rendered round caps at both cut edges.
  const clearance = radius + stroke.width / 2;
  if (stroke.points.length === 1) return cut(first, first, clearance) ? [] : [stroke];
  const fragments: DraftStroke[] = [];
  let changed = false;
  let active: DrawingPoint[] = [first];
  function append(point: DrawingPoint) {
    const last = active.at(-1);
    if (!last || Math.hypot(point.x - last.x, point.y - last.y) > epsilon) active.push(point);
  }
  function finish() {
    if (active.length >= 2) {
      const id = fragments.length ? `${fragmentPrefix}-${fragments.length}` : stroke.id;
      fragments.push({ ...stroke, id, points: active });
    }
    active = [];
  }
  for (let i = 1; i < stroke.points.length; i++) {
    const a = stroke.points[i - 1];
    const b = stroke.points[i];
    if (!a || !b) continue;
    const span = cut(a, b, clearance);
    const start = Math.max(0, span?.[0] ?? 1);
    const end = Math.min(1, span?.[1] ?? 0);
    if (end <= start) {
      append(b);
      continue;
    }
    changed = true;
    if (start > 0) append(interpolate(a, b, start));
    finish();
    if (end < 1) {
      append(interpolate(a, b, end));
      append(b);
    }
  }
  if (!changed) return [stroke];
  finish();
  return fragments;
}

export function eraseStrokes(
  strokes: DraftStroke[], from: DrawingPoint, to: DrawingPoint, radius: number, sweepId: string,
): DraftStroke[];
export function eraseStrokes(
  strokes: DraftDrawingItem[], from: DrawingPoint, to: DrawingPoint, radius: number, sweepId: string,
): DraftDrawingItem[];
export function eraseStrokes(
  strokes: DraftDrawingItem[], from: DrawingPoint, to: DrawingPoint, radius: number, sweepId: string,
): DraftDrawingItem[] {
  const cut = capsule(from, to);
  const fragments = strokes.flatMap<DraftDrawingItem>((stroke, i) => {
    if ("text" in stroke) return hitsText(stroke, from, to, radius) ? [] : [stroke];
    return cutStroke(stroke, cut, radius, `${sweepId}-${i}`);
  });
  return fragments.length === strokes.length && fragments.every((stroke, i) => stroke === strokes[i])
    ? strokes : fragments;
}

function hitsText(text: DrawingText, from: DrawingPoint, to: DrawingPoint, radius: number): boolean {
  const rect = drawingTextBounds(text);
  const points = [from, to].map(point => ({ x: point.x - rect.x + radius, y: point.y - rect.y + radius }));
  return clipPolylineToViewport(points, rect.width + 2 * radius, rect.height + 2 * radius).length > 0;
}
