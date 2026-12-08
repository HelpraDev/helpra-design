import { MAX_ZOOM, MIN_ZOOM, zoomByWheel } from "../../src/ui/camera.js";

export const wheelTick100Factor = Math.exp(0.092);
export const wheelTick120Factor = Math.exp(0.095);

export function wheelDeltaForZoom(startZoom: number, targetZoom: number): number {
  if (!(startZoom >= MIN_ZOOM && startZoom <= MAX_ZOOM)) {
    throw new RangeError(`Starting zoom must be between ${MIN_ZOOM} and ${MAX_ZOOM}, received ${startZoom}`);
  }
  if (!(targetZoom >= MIN_ZOOM && targetZoom <= MAX_ZOOM)) {
    throw new RangeError(`Target zoom must be between ${MIN_ZOOM} and ${MAX_ZOOM}, received ${targetZoom}`);
  }
  if (startZoom === targetZoom) return 0;
  const origin = { x: 0, y: 0 };
  const camera = { ...origin, zoom: startZoom };
  const zoomAt = (delta: number) => zoomByWheel(camera, delta, 0, 0, origin).zoom;
  let lower = -120;
  let upper = 120;
  while (zoomAt(lower) < targetZoom) lower *= 2;
  while (zoomAt(upper) > targetZoom) upper *= 2;
  // Calibrate fixture setup against the monotone camera curve.
  while (upper - lower > 1e-10) {
    const middle = (lower + upper) / 2;
    if (zoomAt(middle) >= targetZoom) lower = middle;
    else upper = middle;
  }
  return lower;
}
