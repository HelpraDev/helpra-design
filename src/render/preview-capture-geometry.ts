import type { Rect, Viewport } from '../contracts/common.js';

// Also serialized into the isolated preview runtime.
export function previewCaptureCrop(rect: Rect, viewport: Viewport, scale: number) {
  if (rect.width <= 0 || rect.height <= 0 || scale <= 0) return null;
  const left = Math.max(0, Math.floor(rect.x * scale));
  const top = Math.max(0, Math.floor(rect.y * scale));
  const right = Math.min(Math.floor(viewport.width * scale), Math.ceil((rect.x + rect.width) * scale));
  const bottom = Math.min(Math.floor(viewport.height * scale), Math.ceil((rect.y + rect.height) * scale));
  if (!Number.isFinite(right - left + bottom - top) || right <= left || bottom <= top) return null;
  return {
    rect: { x: left / scale, y: top / scale, width: (right - left) / scale, height: (bottom - top) / scale },
    width: right - left,
    height: bottom - top,
  };
}
