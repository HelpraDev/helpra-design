import { describe, expect, it } from 'vitest';
import { artboardPreviewLayout } from '../../src/ui/useArtboardRenderZoom.js';
import { MIN_ZOOM } from '../../src/ui/camera.js';
import { fullscreenPlayLayout } from '../../src/ui/fullscreenPlayLayout.js';

function expectExactViewportNearCamera(
  viewport: { width: number; height: number },
  cameraZoom: number,
  dpr: number,
  checkInnerSize = false,
) {
  const displayDpr = Math.fround(dpr);
  const { size, zoom } = artboardPreviewLayout(viewport, cameraZoom, displayDpr);
  expect(zoom < 1).toBe(cameraZoom < 1);
  expect(Math.abs(zoom - cameraZoom)).toBeLessThanOrEqual(cameraZoom * 0.01);
  const density = Math.fround(Math.fround(zoom) * displayDpr);
  for (const axis of ['width', 'height'] as const) {
    const pixels = Math.round(Math.fround(size[axis] * density));
    const dip = Math.round(Math.fround(pixels * Math.fround(1 / displayDpr)));
    const isolated = Math.ceil(Math.fround(dip * displayDpr));
    expect(isolated / density).toBeGreaterThanOrEqual(viewport[axis] - 1 / 64);
    expect(isolated / density).toBeLessThan(viewport[axis] + 1 - 1 / 64);
    if (checkInnerSize) {
      const innerSize = Math.trunc(Math.fround((isolated + (density > 1 ? 0.5 : 0)) / density) + 0.01);
      expect(innerSize).toBe(viewport[axis]);
    }
  }
  return density;
}

describe('artboard rendering zoom', () => {
  it('reserves a nonempty raster at the lowest camera zoom', () => {
    const { size, zoom } = artboardPreviewLayout({ width: 1, height: 1 }, MIN_ZOOM, 1);
    expect(size.width * zoom).toBe(1);
    expect(size.height * zoom).toBe(1);
  });

  it.each([1, 1.25, 2])('keeps the 914px viewport between adjacent breakpoints at 66%% and DPR %s', dpr => {
    const viewport = { width: 914, height: 591 };
    const { size, zoom } = artboardPreviewLayout(viewport, 0.66, dpr);
    expect(Math.abs(zoom / 0.66 - 1)).toBeLessThanOrEqual(0.001);
    const density = Math.fround(Math.fround(zoom) * dpr);
    for (const axis of ['width', 'height'] as const) {
      const pixels = Math.round(Math.fround(size[axis] * density));
      const isolated = Math.ceil(Math.fround(Math.round(Math.fround(pixels * Math.fround(1 / dpr))) * dpr));
      for (const raster of [pixels, isolated]) {
        expect(raster / density).toBeGreaterThanOrEqual(viewport[axis] - 1 / 64);
        expect(raster / density).toBeLessThan(viewport[axis] + 1 - 1 / 64);
      }
    }
  });

  it.each([1, 1.25, 2])('keeps the native 50%% raster for 1440 × 810 at DPR %s', dpr => {
    const size = { width: 1440, height: 810 };
    expect(artboardPreviewLayout(size, 0.5, dpr)).toEqual({ size, zoom: 0.5 });
  });

  it('keeps both authored dimensions and camera zoom when the rounded viewport fits', () => {
    const size = { width: 390, height: 844 };
    expect(artboardPreviewLayout(size, 0.57, 1.25)).toEqual({ size, zoom: 0.57 });
  });

  it.each([
    { width: 375, height: 5000, dpr: 1, zooms: [0.5, 0.509, 0.51, 0.511, 0.52], resolutionThreshold: 0.95 },
    { width: 376, height: 862, dpr: 2.5, zooms: [0.56, 0.57, 0.58], resolutionThreshold: 2 },
  ])('keeps $width × $height exact through camera zoom changes at DPR $dpr', ({ width, height, dpr, zooms, resolutionThreshold }) => {
    const densities = zooms.map(zoom => expectExactViewportNearCamera({ width, height }, zoom, dpr, true));
    expect(densities).toEqual(densities.toSorted((a, b) => a - b));
    expect(Math.max(...densities)).toBeLessThan(resolutionThreshold);
  });

  it.each([
    { width: 375, height: 812, dpr: 1.1, zooms: [0.908, 0.909, 0.91, 0.911], threshold: 1, crossesAt: 0.91 },
    { width: 360, height: 800, dpr: 2.5, zooms: [0.599, 0.6, 0.601, 0.602], threshold: 1.5, crossesAt: 0.6 },
    { width: 391, height: 811, dpr: 1.25, zooms: [0.797, 0.7999, 0.8, 0.804], threshold: 1, crossesAt: 0.8 },
  ])('keeps $width × $height on the camera side of $threshold dppx at DPR $dpr', ({
    width, height, dpr, zooms, threshold, crossesAt,
  }) => {
    for (const zoom of zooms) {
      const density = expectExactViewportNearCamera({ width, height }, zoom, dpr, true);
      expect(density >= threshold, `camera zoom ${zoom}`).toBe(zoom >= crossesAt);
    }
  });

  it.each([
    { width: 390, height: 844, dpr: 1.1, zooms: [1.103, 1.104], threshold: 1.5, highDensity: false },
    { width: 914, height: 591, dpr: 1.1, zooms: [1.084], threshold: 1.5, highDensity: false },
    { width: 320, height: 568, dpr: 1.25, zooms: [1.001], threshold: 1.5, highDensity: false },
    { width: 414, height: 896, dpr: 1.1, zooms: [1.04], threshold: 1.5, highDensity: false },
    { width: 390, height: 844, dpr: 1.5, zooms: [1.0667, 1.0668], threshold: 1.6, highDensity: true },
  ])('preserves CSS viewport bounds above 100% for $width × $height at DPR $dpr', ({ width, height, dpr, zooms, threshold, highDensity }) => {
    for (const zoom of zooms) {
      const density = expectExactViewportNearCamera({ width, height }, zoom, dpr, true);
      expect(density >= threshold, `camera zoom ${zoom}`).toBe(highDensity);
    }
  });

  it.each([
    { threshold: 1, dpr: 1.1 },
    { threshold: 1, dpr: 1.25 },
    { threshold: 1.5, dpr: 2 },
    { threshold: 1.5, dpr: 2.5 },
    { threshold: 2, dpr: 2.5 },
    { threshold: 2, dpr: 3 },
    { threshold: 2.5, dpr: 3 },
    { threshold: 3, dpr: 4 },
    { threshold: 1.5, dpr: 1.1 },
    { threshold: 1.6, dpr: 1.5 },
    { threshold: 2, dpr: 1.5 },
    { threshold: 2.5, dpr: 2 },
    { threshold: 3, dpr: 2.5 },
  ])('keeps CSS viewport and resolution breakpoints on a fine sweep at $threshold dppx and DPR $dpr', ({ threshold, dpr }) => {
    const viewports = [
      { width: 375, height: 812 },
      { width: 360, height: 800 },
      { width: 391, height: 811 },
      { width: 914, height: 591 },
      { width: 355, height: 1881 },
    ];
    for (const viewport of viewports) {
      for (let step = -30; step <= 30; step++) {
        const cameraDensity = threshold + step / 10000;
        const density = expectExactViewportNearCamera(viewport, cameraDensity / dpr, dpr);
        expect(density >= threshold, `${viewport.width} × ${viewport.height} at ${cameraDensity} dppx`)
          .toBe(step >= 0);
      }
    }
  });

  it.each([1, 1.1, 1.25, 1.5, 2, 2.5])('keeps tall, mobile and desktop viewports exact and bounded at DPR %s', dpr => {
    for (const size of [{ width: 375, height: 5000 }, { width: 376, height: 862 }, { width: 914, height: 591 }, { width: 1440, height: 810 }]) {
      for (const zoom of [0.51, 0.55, 0.57, 0.6, 0.66, 0.69, 0.72, 0.75, 0.85, 0.9]) {
        expectExactViewportNearCamera(size, zoom, dpr);
      }
    }
  });

  it.each([1, 1.1, 1.25, 1.5, 2, 2.5])('keeps CSS viewport and resolution bounds from 100%% to 150%% at DPR %s', dpr => {
    const viewports = [
      { width: 320, height: 568 },
      { width: 390, height: 844 },
      { width: 414, height: 896 },
      { width: 914, height: 591 },
      { width: 355, height: 1881 },
      { width: 1440, height: 810 },
    ];
    for (const viewport of viewports) {
      for (let step = 0; step <= 100; step++) {
        const zoom = 1 + step / 200;
        const density = expectExactViewportNearCamera(viewport, zoom, dpr);
        const cameraDensity = Math.fround(Math.fround(zoom) * Math.fround(dpr));
        for (const threshold of [1, 1.5, 1.6, 2, 2.5, 3]) {
          expect(density >= threshold).toBe(cameraDensity >= threshold);
        }
      }
    }
  });

  it('keeps CSS breakpoints when integer viewport rounding has no nearby fit', () => {
    expectExactViewportNearCamera({ width: 1878, height: 1263 }, 0.85525, 1.25);
  });

  it('keeps camera density when no grid in the bounded search can fit both axes', () => {
    const size = { width: 2, height: 862 };
    expect(artboardPreviewLayout(size, 0.55, 1)).toEqual({ size, zoom: 0.55 });
  });

  it.each([
    { width: 375, height: 812, cameraZoom: 0.5, dpr: 1.25 },
    { width: 375, height: 812, cameraZoom: 0.51, dpr: 1 },
    { width: 375, height: 812, cameraZoom: 0.51, dpr: 1.25 },
    { width: 375, height: 812, cameraZoom: 0.55, dpr: 1.25 },
    { width: 391, height: 811, cameraZoom: 0.51, dpr: 1 },
    { width: 390, height: 844, cameraZoom: 0.51, dpr: 1.1 },
    { width: 390, height: 844, cameraZoom: 0.7, dpr: 1.25 },
    { width: 375, height: 812, cameraZoom: 0.6, dpr: 1.25 },
    { width: 915, height: 591, cameraZoom: 0.66, dpr: 1.1 },
  ])('keeps both breakpoints near $cameraZoom× for $width × $height at DPR $dpr', ({ width, height, cameraZoom, dpr }) => {
    const viewport = { width, height };
    const displayDpr = Math.fround(dpr);
    const { size, zoom } = artboardPreviewLayout(viewport, cameraZoom, displayDpr);
    expect(Math.abs(zoom - cameraZoom) * Math.max(width, height) * displayDpr).toBeLessThanOrEqual(3);
    const density = Math.fround(Math.fround(zoom) * displayDpr);
    for (const axis of ['width', 'height'] as const) {
      const pixels = Math.round(Math.fround(size[axis] * density));
      const dip = Math.round(Math.fround(pixels * Math.fround(1 / displayDpr)));
      const isolated = Math.ceil(Math.fround(dip * displayDpr));
      expect(isolated / density).toBeGreaterThanOrEqual(viewport[axis] - 1 / 64);
      expect(isolated / density).toBeLessThan(viewport[axis] + 1 - 1 / 64);
    }
  });

  it('increases the raster density monotonically from 69% to 72% at DPR 1.25', () => {
    const density = [0.69, 0.7, 0.72]
      .map(zoom => artboardPreviewLayout({ width: 390, height: 844 }, zoom, 1.25).zoom * 1.25);
    expect(density).toEqual(density.toSorted((a, b) => a - b));
    expect(Math.max(...density)).toBeLessThan(0.95);
  });

  it('uses the detail camera density in Play and the display density at 100% fullscreen', () => {
    const size = { width: 1440, height: 810 };
    const dpr = 1.25;
    const layout = artboardPreviewLayout(size, 2, dpr);
    expect(layout).toEqual({ size, zoom: 2 });
    expect(layout.zoom * dpr).toBe(2.5);
    expect(fullscreenPlayLayout({ x: 0, y: 48, width: 1500, height: 900 }, size, dpr))
      .toMatchObject({ zoom: 1, layoutZoom: 1, displayScale: 1 });
  });

  it.each([
    { width: 913, height: 591, zoom: 1.25, pixels: [1427, 924] },
    { width: 913, height: 591, zoom: 1.5, pixels: [1712, 1109] },
    { width: 913, height: 591, zoom: 2.5, pixels: [2854, 1847] },
    { width: 391, height: 811, zoom: 1.25, pixels: [611, 1268] },
    { width: 391, height: 811, zoom: 1.5, pixels: [734, 1521] },
    { width: 391, height: 811, zoom: 2.5, pixels: [1222, 2535] },
    { width: 1440, height: 810, zoom: 2.0000002, pixels: [3600, 2025] },
  ])('keeps an exact viewport after rounding in Play for $width × $height at $zoom× and DPR 1.25', ({ width, height, zoom, pixels }) => {
    const viewport = { width, height };
    const density = expectExactViewportNearCamera(viewport, zoom, 1.25, true);
    const layout = artboardPreviewLayout(viewport, zoom, 1.25);
    expect(Math.abs(layout.zoom / zoom - 1)).toBeLessThanOrEqual(0.001);
    expect([layout.size.width, layout.size.height].map(size => Math.round(Math.fround(size * density)))).toEqual(pixels);
  });

  it.each([
    { width: 913, height: 591, pixels: [1255, 813], isolatedPixels: [1255, 813] },
    { width: 391, height: 811, pixels: [538, 1115], isolatedPixels: [538, 1115] },
  ])('finds a nearby Play scale before crossing the adjacent $width × $height breakpoints at 110%', ({ width, height, pixels, isolatedPixels }) => {
    const viewport = { width, height };
    const { size, zoom } = artboardPreviewLayout(viewport, 1.1, 1.25);
    expect(zoom).not.toBe(1.1);
    expect(Math.abs(zoom - 1.1)).toBeLessThan(0.0011);
    const effectiveDpr = expectExactViewportNearCamera(viewport, 1.1, 1.25, true);
    expect([size.width, size.height].map(axis => Math.round(Math.fround(axis * effectiveDpr)))).toEqual(pixels);
    for (const bounds of [pixels, isolatedPixels]) {
      expect(bounds[0] ?? 0).toBeGreaterThanOrEqual(width * effectiveDpr);
      expect(bounds[0] ?? Infinity).toBeLessThan((width + 1) * effectiveDpr);
      expect(bounds[1] ?? 0).toBeGreaterThanOrEqual(height * effectiveDpr);
      expect(bounds[1] ?? Infinity).toBeLessThan((height + 1) * effectiveDpr);
    }
  });

  it.each([
    { width: 913, height: 10000, dpr: 1.1, cameraZoom: 1.022 },
    { width: 390, height: 4000, dpr: 1.125, cameraZoom: 1.013 },
  ])('finds a Play scale within the drift budget for $width × $height at $cameraZoom×', ({ width, height, dpr, cameraZoom }) => {
    const viewport = { width, height };
    const displayDpr = Math.fround(dpr);
    const { size, zoom } = artboardPreviewLayout(viewport, cameraZoom, displayDpr);
    expect(zoom).not.toBe(cameraZoom);
    expect(Math.abs(zoom / cameraZoom - 1)).toBeLessThanOrEqual(0.001);
    const effectiveDpr = Math.fround(Math.fround(zoom) * displayDpr);
    for (const axis of ['width', 'height'] as const) {
      const physical = Math.round(Math.fround(size[axis] * effectiveDpr));
      const dip = Math.round(Math.fround(physical * Math.fround(1 / displayDpr)));
      const isolated = Math.ceil(Math.fround(dip * displayDpr));
      for (const pixels of [physical, isolated]) {
        expect(pixels / effectiveDpr).toBeGreaterThanOrEqual(viewport[axis] - 1 / 64);
        expect(pixels / effectiveDpr).toBeLessThan(viewport[axis] + 1 - 1 / 64);
      }
    }
  });

  it.each([1, 1.25, 2])('keeps the native layout at overview zoom and 100%% at DPR %s', dpr => {
    const size = { width: 390, height: 844 };
    for (const zoom of [0.25, 0.4, 1]) expect(artboardPreviewLayout(size, zoom, dpr)).toEqual({ size, zoom: 1 });
  });
});
