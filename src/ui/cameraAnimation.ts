import type { Camera } from "./camera.js";

export interface ViewportPoint {
  x: number;
  y: number;
}

export function easeOutCubic(progress: number): number {
  const clamped = Math.max(0, Math.min(1, progress));
  return 1 - (1 - clamped) ** 3;
}

export function interpolateCamera(
  from: Camera,
  to: Camera,
  progress: number,
  viewportCenter: ViewportPoint,
): Camera {
  if (progress <= 0) return from;
  if (progress >= 1) return to;
  const zoom = from.zoom + (to.zoom - from.zoom) * progress;
  const fromWorldX = (viewportCenter.x - from.x) / from.zoom;
  const fromWorldY = (viewportCenter.y - from.y) / from.zoom;
  const toWorldX = (viewportCenter.x - to.x) / to.zoom;
  const toWorldY = (viewportCenter.y - to.y) / to.zoom;
  const worldX = fromWorldX + (toWorldX - fromWorldX) * progress;
  const worldY = fromWorldY + (toWorldY - fromWorldY) * progress;
  return {
    x: viewportCenter.x - worldX * zoom,
    y: viewportCenter.y - worldY * zoom,
    zoom,
  };
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function animateCameraFlight(options: {
  from: Camera;
  to: Camera;
  viewportCenter: ViewportPoint;
  durationMs?: number;
  onFrame: (camera: Camera) => void;
  onDone?: () => void;
}): () => void {
  const { from, to, viewportCenter, durationMs = 340, onFrame, onDone } = options;
  const negligible =
    Math.abs(from.x - to.x) < 0.5 &&
    Math.abs(from.y - to.y) < 0.5 &&
    Math.abs(from.zoom - to.zoom) < 0.001;
  if (negligible || prefersReducedMotion() || typeof requestAnimationFrame !== "function") {
    onFrame(to);
    onDone?.();
    return () => {};
  }
  let cancelled = false;
  let frameId = 0;
  const startedAt = performance.now();

  const step = (now: number) => {
    if (cancelled) return;
    const raw = durationMs > 0 ? (now - startedAt) / durationMs : 1;
    const eased = easeOutCubic(raw);
    if (raw >= 1) {
      onFrame(to);
      onDone?.();
      return;
    }
    onFrame(interpolateCamera(from, to, eased, viewportCenter));
    frameId = requestAnimationFrame(step);
  };
  frameId = requestAnimationFrame(step);
  return () => {
    cancelled = true;
    cancelAnimationFrame(frameId);
  };
}
