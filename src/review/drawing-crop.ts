import type { Rect } from '../contracts/common.js';
import { drawingTextBounds, type DrawingArtboardLayer } from '../contracts/review.js';

export function drawingCrop(layer: DrawingArtboardLayer): Rect {
  const { width, height } = layer.viewport;
  const padding = 24;
  let left = width, top = height, right = 0, bottom = 0;
  function include(x: number, y: number, radius = 0) {
    left = Math.min(left, Math.floor(x - radius - padding));
    top = Math.min(top, Math.floor(y - radius - padding));
    right = Math.max(right, Math.ceil(x + radius + padding));
    bottom = Math.max(bottom, Math.ceil(y + radius + padding));
  }
  for (const stroke of layer.strokes) {
    for (const { x, y } of stroke.points) include(x, y, stroke.strokeWidth / 2);
  }
  for (const text of layer.texts ?? []) {
    const bounds = drawingTextBounds(text, layer.viewport);
    include(bounds.x, bounds.y);
    include(bounds.x + bounds.width, bounds.y + bounds.height);
  }
  const x = Math.max(0, left), y = Math.max(0, top);
  return { x, y, width: Math.min(right, width) - x, height: Math.min(bottom, height) - y };
}
