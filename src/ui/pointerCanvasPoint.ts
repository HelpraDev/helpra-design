import type { Camera } from "./camera.js";

export function pointerCanvasPoint(event: React.PointerEvent<HTMLDivElement>, camera: Camera) {
  const bounds = event.currentTarget.getBoundingClientRect();
  return { x: (event.clientX - bounds.left - camera.x) / camera.zoom, y: (event.clientY - bounds.top - camera.y) / camera.zoom };
}
