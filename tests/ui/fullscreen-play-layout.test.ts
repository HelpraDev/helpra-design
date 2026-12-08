import { describe, expect, it } from 'vitest';
import { fullscreenPlayLayout } from '../../src/ui/fullscreenPlayLayout.js';

const viewport = { width: 911, height: 591 };

describe.each([1, 1.25, 1.5, 2])('fullscreen play layout at DPR %s', dpr => {
  it.each([
    { width: 801, height: 617, expectedZoom: 753 / 911 },
    { width: 997, height: 549, expectedZoom: 501 / 591 },
    { width: 1007, height: 713, expectedZoom: 1 },
    { width: 499, height: 311, expectedZoom: 263 / 591 },
  ])('centers an exact child viewport in a $width × $height stage', ({ width, height, expectedZoom }) => {
    const stage = { x: 0.25, y: 48.75, width, height };
    const layout = fullscreenPlayLayout(stage, viewport, dpr);
    if (!layout) throw new Error('A visible stage needs a layout');
    const { zoom, layoutZoom, displayScale, displaySize, x, y } = layout;
    expect(zoom).toBeCloseTo(expectedZoom, 12);
    expect(layoutZoom).toBeLessThanOrEqual(1);
    expect(layoutZoom * displayScale).toBeCloseTo(zoom, 12);

    const widthPx = displaySize.width * dpr;
    const heightPx = displaySize.height * dpr;
    expect(widthPx).toBeCloseTo(Math.round(viewport.width * zoom * dpr), 10);
    expect(heightPx).toBeCloseTo(Math.round(viewport.height * zoom * dpr), 10);
    if (layoutZoom < 1) {
      for (const dimension of [viewport.width, viewport.height]) {
        const remotePixels = Math.ceil(Math.round(dimension * layoutZoom) * dpr);
        expect(remotePixels / (layoutZoom * dpr)).toBeCloseTo(dimension, 10);
      }
    }

    for (const [offset, origin, stageSize, pixels] of [
      [x, stage.x, width, widthPx],
      [y, stage.y, height, heightPx],
    ] as const) {
      const physicalOrigin = (offset + origin) * dpr;
      expect(physicalOrigin).toBeCloseTo(Math.round(physicalOrigin), 10);
      expect(Math.abs(offset + pixels / dpr / 2 - stageSize / 2)).toBeLessThanOrEqual(0.5 / dpr + 1e-9);
    }
  });
});

it('keeps 100% layout and display scales at DPR 1.25', () => {
  const layout = fullscreenPlayLayout({ x: 0, y: 48, width: 1007, height: 713 }, { width: 913, height: 591 }, 1.25);
  expect(layout).toMatchObject({ zoom: 1, layoutZoom: 1, displayScale: 1, displaySize: { width: 912.8, height: 591.2 } });
});

it.each([1, 1.25, 2])('derives the new fitting geometry for a 1440px to 500px resize at DPR %s', dpr => {
  const size = { width: 914, height: 591 };
  const stage = { x: 0, y: 48, width: 1440, height: 852 };
  expect(fullscreenPlayLayout(stage, size, dpr)).toMatchObject({
    zoom: 1, displaySize: { width: Math.round(size.width * dpr) / dpr },
  });
  const resized = fullscreenPlayLayout({ ...stage, width: 500 }, size, dpr);
  expect(resized).toMatchObject({ x: 24, zoom: 452 / size.width, displaySize: { width: 452 } });
  expect((resized?.layoutZoom ?? 0) * (resized?.displayScale ?? 0)).toBeCloseTo(452 / size.width, 12);
});

it('uses a smaller layout zoom when both viewport axes survive Chromium rounding', () => {
  const layout = fullscreenPlayLayout({ x: 0, y: 48, width: 499, height: 311 }, { width: 390, height: 844 }, 1.25);
  expect(layout).toMatchObject({ zoom: 263 / 844, layoutZoom: 0.8, displayScale: 263 / 844 / 0.8 });
});

it.each([1, 1.25, 2])('fits a different screen against the same stage at DPR %s', dpr => {
  const stage = { x: 0, y: 48, width: 801, height: 617 };
  const wide = fullscreenPlayLayout(stage, { width: 911, height: 591 }, dpr);
  const tall = fullscreenPlayLayout(stage, { width: 390, height: 844 }, dpr);
  expect(wide?.zoom).toBeCloseTo(753 / 911, 12);
  expect(tall).toMatchObject({ zoom: 569 / 844, displaySize: { height: Math.round(569 * dpr) / dpr } });
  expect(tall?.x).toBeGreaterThan(wide?.x ?? Infinity);
  expect(tall?.y).toBeLessThan(wide?.y ?? 0);
});

it.each([
  { dpr: 1.1, stage: { width: 801, height: 617 }, size: { width: 1366, height: 768 }, zoom: 753 / 1366 },
  { dpr: 1.2, stage: { width: 499, height: 311 }, size: viewport, zoom: 263 / 591 },
  { dpr: 1.33, stage: { width: 1007, height: 713 }, size: viewport, zoom: 1 },
  { dpr: 1.875, stage: { width: 1007, height: 713 }, size: { width: 913, height: 591 }, zoom: 1 },
  { dpr: 2.625, stage: { width: 1007, height: 713 }, size: { width: 937, height: 591 }, zoom: 1 },
])('keeps native layout at DPR $dpr when the fit candidate is unsafe or the artboard is at 100%', ({ dpr, stage, size, zoom }) => {
  expect(fullscreenPlayLayout({ x: 0, y: 48, ...stage }, size, Math.fround(dpr)))
    .toMatchObject({ zoom, layoutZoom: 1, displayScale: zoom });
});

it('keeps space for the shadow in a 600 × 115 window at DPR 1.25', () => {
  const layout = fullscreenPlayLayout({ x: 0, y: 48, width: 600, height: 67.2 }, viewport, 1.25);
  expect(layout).toMatchObject({ y: 4, zoom: 59.2 / viewport.height });
  expect(layout?.displaySize.height).toBeCloseTo(59.2, 10);
});

it.each([1, 1.25, 1.5, 2])('leaves shadow clearance at 390 × 168 at DPR %s', dpr => {
  const layout = fullscreenPlayLayout({ x: 0, y: 48, width: 390, height: 120 }, viewport, dpr);
  if (!layout) throw new Error('A visible stage needs a layout');
  expect(layout.y).toBeGreaterThanOrEqual(3);
  expect(120 - layout.y - layout.displaySize.height).toBeGreaterThanOrEqual(3);
});

it('keeps a one-device-pixel frame reachable when a stage is smaller than one device pixel', () => {
  const layout = fullscreenPlayLayout({ x: 0.25, y: 48.25, width: 0.5, height: 0.5 }, viewport, 1);
  expect(layout).toMatchObject({ x: 0.75, y: 0.75, displaySize: { width: 1, height: 1 } });
});

it.each([[0, 0], [0, 500], [500, 0]])('defers layout for an empty %s × %s stage', (width, height) => {
  expect(fullscreenPlayLayout({ x: 0, y: 48, width, height }, viewport, 1.25)).toBeUndefined();
});
