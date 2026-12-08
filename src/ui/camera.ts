import { z } from "zod";
import { snapToDevicePixel } from "./previewPixelGrid.js";

export const MIN_ZOOM = 0.001;
export const MAX_ZOOM = 8;
export const cameraSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  zoom: z.number().min(MIN_ZOOM).max(MAX_ZOOM),
});
export type Camera = z.infer<typeof cameraSchema>;
export const initialCamera: Camera = { x: 48, y: 112, zoom: 0.55 };
export function clampZoom(zoom: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
}

type Point = { x: number; y: number };
export type CanvasPixelGrid = Point & { dpr: number };

const WHEEL_100_PX_LOG_ZOOM = 0.092;
const WHEEL_120_PX_LOG_ZOOM = 0.095;
// Pixel magnitude and log scale. Fine movement uses the original sensitivity,
// the pinch range tapers, and two or three coalesced ticks compound exactly.
const WHEEL_ZOOM_STOPS = [
  [12, 0.072],
  [16, 0.084],
  [48, 0.089],
  [100, WHEEL_100_PX_LOG_ZOOM],
  [120, WHEEL_120_PX_LOG_ZOOM],
  [200, 2 * WHEEL_100_PX_LOG_ZOOM],
  [240, 2 * WHEEL_120_PX_LOG_ZOOM],
  [300, 3 * WHEEL_100_PX_LOG_ZOOM],
  [360, 3 * WHEEL_120_PX_LOG_ZOOM],
] as const;

function wheelLogZoom(magnitude: number): number {
  let previousPixels = 0;
  let previousLogZoom = 0;
  for (const [pixels, logZoom] of WHEEL_ZOOM_STOPS) {
    if (magnitude <= pixels) {
      const progress = (magnitude - previousPixels) / (pixels - previousPixels);
      return previousLogZoom + progress * (logZoom - previousLogZoom);
    }
    previousPixels = pixels;
    previousLogZoom = logZoom;
  }
  return magnitude * (previousLogZoom / previousPixels);
}

export function viewportToCanvasPoint(point: Point, camera: Camera): Point {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}

export function zoomAroundPoint(camera: Camera, zoom: number, point: Point): Camera {
  if (!Number.isFinite(zoom)) return camera;
  const anchor = viewportToCanvasPoint(point, camera);
  const x = point.x - anchor.x * zoom;
  const y = point.y - anchor.y * zoom;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return camera;
  return { x, y, zoom };
}

export function zoomByWheel(camera: Camera, deltaY: number, deltaMode: number, surfaceHeight: number, point: Point): Camera {
  if (!Number.isFinite(deltaY) || deltaY === 0) return camera;
  const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? surfaceHeight : 1);
  if (!Number.isFinite(pixels) || pixels === 0) return camera;
  const factor = Math.exp(-Math.sign(pixels) * wheelLogZoom(Math.abs(pixels)));
  return zoomAroundPoint(camera, clampZoom(camera.zoom * factor), point);
}

export function projectArtboardOrigin(camera: Camera, position: Point, grid?: CanvasPixelGrid): Point {
  const x = camera.x + position.x * camera.zoom;
  const y = camera.y + position.y * camera.zoom;
  if (!grid) return { x, y };
  // Chromium can resample a live iframe's surface when its origin falls between
  // device pixels. Each frame has its own origin at fractional canvas zoom.
  return {
    x: snapToDevicePixel(x + grid.x, grid.dpr) - grid.x,
    y: snapToDevicePixel(y + grid.y, grid.dpr) - grid.y,
  };
}

export function artboardPixelOffset(camera: Camera, position: Point, grid?: CanvasPixelGrid): Point {
  const natural = projectArtboardOrigin(camera, position);
  const aligned = projectArtboardOrigin(camera, position, grid);
  return { x: (aligned.x - natural.x) / camera.zoom, y: (aligned.y - natural.y) / camera.zoom };
}

export function artboardPositionStyle(position: Point, camera?: Camera, grid?: CanvasPixelGrid) {
  const offset = camera ? artboardPixelOffset(camera, position, grid) : { x: 0, y: 0 };
  // Layout uses whole CSS pixels. The transform carries the saved fractional
  // remainder without passing it through Chromium's layout quantization.
  const x = position.x - Math.floor(position.x) + offset.x;
  const y = position.y - Math.floor(position.y) + offset.y;
  return {
    "--artboard-x": `${position.x}px`,
    "--artboard-y": `${position.y}px`,
    transform: x || y ? `translate(${x}px, ${y}px)` : undefined,
  };
}

export function dotGridStyle(camera: Camera) {
  const scaledStep = 32 * camera.zoom;
  const step = scaledStep < 16 ? scaledStep * 2 ** Math.ceil(Math.log2(16 / scaledStep))
    : scaledStep > 48 ? scaledStep / 2 ** Math.ceil(Math.log2(scaledStep / 48)) : scaledStep;
  return { backgroundSize: `${step}px ${step}px`,
    backgroundPosition: `${camera.x - step / 2}px ${camera.y - step / 2}px` };
}
