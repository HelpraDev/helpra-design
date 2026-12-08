import { expect, it } from 'vitest';
import { previewCaptureCrop } from '../../src/render/preview-capture-geometry.js';

const viewport = { width: 400, height: 300 };

it('maps unscaled artboard coordinates to the requested DPR', () => {
  const rect = { x: 20, y: 70, width: 120, height: 80 };
  expect(previewCaptureCrop(rect, viewport, 1)).toEqual({ rect, width: 120, height: 80 });
  expect(previewCaptureCrop(rect, viewport, 2)).toEqual({ rect, width: 240, height: 160 });
});

it('rounds fractional edges on the device pixel grid and clamps to the artboard', () => {
  expect(previewCaptureCrop({ x: -2.25, y: 299.25, width: 21.4, height: 12 }, viewport, 2)).toEqual({
    rect: { x: 0, y: 299, width: 19.5, height: 1 }, width: 39, height: 2,
  });
  expect(previewCaptureCrop({ x: 399.4, y: 10.3, width: 8, height: 20.9 }, viewport, 2)).toEqual({
    rect: { x: 399, y: 10, width: 1, height: 21.5 }, width: 2, height: 43,
  });
});

it('rejects a region with no intersection', () => {
  expect(previewCaptureCrop({ x: 400.5, y: 30, width: 20, height: 20 }, viewport, 2)).toBeNull();
});
