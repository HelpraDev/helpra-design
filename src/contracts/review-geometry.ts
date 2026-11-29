import type { Rect } from './common.js';
import type { CaptureRef, RenderScene } from './render.js';
import type { Anchor, Thread } from './review.js';

function within(value: number, start: number, end: number): boolean {
  if (!Number.isFinite(end)) return false;
  // Rebuilding a drag edge from its origin and extent can round by one ULP.
  const tolerance = Number.EPSILON * 4 * Math.max(1, Math.abs(start), Math.abs(end));
  return value >= start - tolerance && value <= end + tolerance;
}

export function containsPoint(rect: Rect, point: { x: number; y: number }): boolean {
  return within(point.x, rect.x, rect.x + rect.width) &&
    within(point.y, rect.y, rect.y + rect.height);
}

export function containsRect(outer: Rect, inner: Rect): boolean {
  return containsPoint(outer, inner) &&
    containsPoint(outer, { x: inner.x + inner.width, y: inner.y + inner.height });
}

export function sameScene(first: RenderScene, second: RenderScene): boolean {
  return first.theme === second.theme && first.scenario === second.scenario &&
    first.viewport.width === second.viewport.width && first.viewport.height === second.viewport.height;
}

export function scrolledRegionScene(thread: Thread): RenderScene | undefined {
  const { target, observed, drawingGeometry } = thread;
  if (drawingGeometry || target.kind !== 'region' || !target.rect ||
    containsRect({ x: 0, y: 0, ...observed.viewport }, target.rect)) return undefined;
  const { theme, scenario, viewport } = observed;
  return { theme, scenario, viewport };
}

/** Project the location within the observed node onto its current rectangle. */
export function anchorClickPoint(anchor: Anchor, rect: Rect) {
  const point = anchor.hints?.relativePoint;
  if (!point) return undefined;
  const original = anchor.rect ?? rect;
  if (!containsPoint(original, point)) return undefined;
  if (anchor.kind === 'region') return containsPoint(rect, point) ? point : undefined;
  return {
    x: original.x === rect.x && original.width === rect.width ? point.x
      : rect.x + ((point.x - original.x) / original.width) * rect.width,
    y: original.y === rect.y && original.height === rect.height ? point.y
      : rect.y + ((point.y - original.y) / original.height) * rect.height,
  };
}

export function captureCoversRect(capture: CaptureRef, rect: Rect): boolean {
  const coverage = capture.rect ?? {
    x: 0, y: 0, width: capture.width / capture.scale, height: capture.height / capture.scale,
  };
  return containsRect(coverage, rect);
}
