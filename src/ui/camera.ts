import { z } from "zod";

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

export function dotGridStyle(camera: Camera) {
  const scaledStep = 32 * camera.zoom;
  const step = scaledStep < 16 ? scaledStep * 2 ** Math.ceil(Math.log2(16 / scaledStep))
    : scaledStep > 48 ? scaledStep / 2 ** Math.ceil(Math.log2(scaledStep / 48)) : scaledStep;
  return { backgroundSize: `${step}px ${step}px`,
    backgroundPosition: `${camera.x - step / 2}px ${camera.y - step / 2}px` };
}
