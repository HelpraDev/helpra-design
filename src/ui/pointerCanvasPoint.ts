import { viewportToCanvasPoint, type Camera } from "./camera.js";

export function pointerCanvasPoint(event: React.PointerEvent<HTMLDivElement>, camera: Camera) {
  return clientCanvasPoint(event.currentTarget, { x: event.clientX, y: event.clientY }, camera);
}

export function clientCanvasPoint(surface: HTMLDivElement, point: { x: number; y: number }, camera: Camera) {
  const bounds = surface.getBoundingClientRect();
  return viewportToCanvasPoint({ x: point.x - bounds.left, y: point.y - bounds.top }, camera);
}
