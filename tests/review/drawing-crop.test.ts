import { expect, it } from 'vitest';
import type { DrawingArtboardLayer } from '../../src/contracts/review.js';
import { drawingCrop } from '../../src/review/drawing-crop.js';

it('keeps the full stroke width and surrounding context inside the artboard', () => {
  const layer: DrawingArtboardLayer = { artboardId: 'board', viewport: { width: 400, height: 300 }, strokes: [
    { id: 'stroke', colorToken: 'blue', strokeWidth: 8, points: [{ x: 0, y: 70 }, { x: 120, y: 70 }] },
  ] };
  expect(drawingCrop(layer)).toEqual({ x: 0, y: 42, width: 148, height: 56 });
});

it('leaves room for text and clips the crop to the bottom and right edges', () => {
  const layer: DrawingArtboardLayer = { artboardId: 'board', viewport: { width: 400, height: 300 }, strokes: [], texts: [
    { id: 'label', colorToken: 'copper', fontSize: 18, width: 92, text: 'Label', position: { x: 382, y: 288 } },
  ] };
  expect(drawingCrop(layer)).toEqual({ x: 358, y: 264, width: 42, height: 36 });
});
