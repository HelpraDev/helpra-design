import { describe, expect, it } from 'vitest';
import { artboardPixelOffset, artboardPositionStyle, projectArtboardOrigin, viewportToCanvasPoint, zoomAroundPoint } from '../../src/ui/camera.js';
import { cameraForArtboardCenter, fitArea, fitCanvas, focusRevealOffset, restoreFocusWithoutCanvasPan } from '../../src/ui/canvasFit.js';

const domRect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}) });

describe('canvas camera coordinates', () => {
  it.each([1, 1.25, 1.5, 2])('aligns individual frame origins to the device grid at DPR %s', dpr => {
    const grid = { x: 12.25, y: 48.4, dpr };
    const camera = { x: -31.375, y: 24.25, zoom: 0.85 };
    const first = { x: 0, y: 0 };
    const second = { x: 1536, y: -96.25 };
    expect(artboardPixelOffset(camera, first, grid)).not.toEqual(artboardPixelOffset(camera, second, grid));
    for (const position of [first, second]) {
      const correction = artboardPixelOffset(camera, position, grid);
      const origin = projectArtboardOrigin(camera, position, grid);
      for (const axis of ['x', 'y'] as const) {
        const pixel = (grid[axis] + origin[axis]) * dpr;
        expect(pixel).toBeCloseTo(Math.round(pixel), 8);
        expect(camera[axis] + (position[axis] + correction[axis]) * camera.zoom).toBeCloseTo(origin[axis], 8);
        expect(Math.abs(correction[axis] * camera.zoom * dpr)).toBeLessThanOrEqual(0.5);
      }
    }
    expect(artboardPixelOffset({ x: 64, y: 80, zoom: 1 }, first, { x: 0, y: 48, dpr })).toEqual(first);
  });

  it('carries positive and negative layout remainders in the artboard transform', () => {
    const position = { x: 0.013, y: -2.25 };
    expect(artboardPositionStyle(position)).toEqual({
      '--artboard-x': '0.013px',
      '--artboard-y': '-2.25px',
      transform: 'translate(0.013px, 0.75px)',
    });
  });

  it.each([0.5, 1, 1.5, 2])('recovers the same canvas point after zooming to %s around the cursor', zoom => {
    const before = { x: -130, y: 66, zoom: 0.8 };
    const cursor = { x: 510, y: 290 };
    const world = { x: 800, y: 280 };
    expect(viewportToCanvasPoint(cursor, before)).toEqual(world);
    const after = zoomAroundPoint(before, zoom, cursor);
    expect(after).toEqual({ x: cursor.x - world.x * zoom, y: cursor.y - world.y * zoom, zoom });
    expect(viewportToCanvasPoint(cursor, after)).toEqual(world);
  });

  it.each([390, 70])('keeps a usable fit above the raised toolbar in a low %ipx-wide viewport', width => {
    const toolbar = { getBoundingClientRect: () => domRect(8, 94, 360, 44) };
    const container = { querySelector: () => toolbar };
    const surface = {
      closest: (selector: string) => selector === '.editor-center' ? container : null,
      getBoundingClientRect: () => domRect(0, 48, width, 130),
    } as unknown as HTMLElement;
    expect(fitArea(surface).width).toBeGreaterThanOrEqual(width / 2);
    const frame = { x: 0, y: 0, width: 320, height: 400 };
    const camera = fitCanvas(surface, () => frame);
    if (!camera) throw new Error('The canvas must fit into the available space');
    expect(frame.height * camera.zoom).toBeGreaterThanOrEqual(24);
    expect(48 + camera.y + frame.height * camera.zoom).toBeLessThanOrEqual(94 - 8);
  });

  it.each([[420, 310], [312, 181]])('keeps the fit above the raised toolbar in a %ipx-high viewport', (height, toolbarTop) => {
    const surfaceTop = 48;
    const toolbar = { getBoundingClientRect: () => domRect(8, toolbarTop, 360, 44) };
    const surface = {
      closest: (selector: string) => selector === '.editor-center' ? { querySelector: () => toolbar } : null,
      getBoundingClientRect: () => domRect(0, surfaceTop, 390, height),
    } as unknown as HTMLElement;
    const frame = { x: 0, y: 0, width: 320, height: 400 };
    const camera = fitCanvas(surface, () => frame);
    if (!camera) throw new Error('The canvas must fit into the available space');
    expect(surfaceTop + camera.y + frame.height * camera.zoom).toBeCloseTo(toolbarTop - 8);
  });

  it('fits above the toolbar when a toast occupies the lower strip of a 320px-high viewport', () => {
    const toolbar = domRect(8, 170, 360, 44);
    const toast = domRect(8, 244, 360, 50);
    const surface = {
      closest: (selector: string) => selector === '.editor-center'
        ? { querySelector: () => ({ getBoundingClientRect: () => toolbar }) } : null,
      getBoundingClientRect: () => domRect(0, 48, 390, 320 - 48),
    } as unknown as HTMLElement;
    const frame = { x: 0, y: 0, width: 320, height: 400 };
    const camera = fitCanvas(surface, () => frame);
    if (!camera) throw new Error('The canvas must fit into the available space');
    expect(frame.height * camera.zoom).toBeGreaterThan(100);
    expect(48 + camera.y).toBeGreaterThanOrEqual(48);
    const frameBottom = 48 + camera.y + frame.height * camera.zoom;
    expect(frameBottom).toBeLessThanOrEqual(toolbar.top - 8);
    expect(frameBottom).toBeLessThan(toast.top);
  });

  it('fits clear of a 71px toast stack in a 390 × 220 viewport', () => {
    const viewportHeight = 220;
    const headerHeight = 48;
    const toolbarHeight = 46;
    const toastStack = domRect(0, viewportHeight - 71, 390, 71);
    const toolbar = domRect(8, toastStack.top - 12 - toolbarHeight, 360, toolbarHeight);
    const surface = {
      closest: (selector: string) => selector === '.editor-center'
        ? { querySelector: () => ({ getBoundingClientRect: () => toolbar }) } : null,
      getBoundingClientRect: () => domRect(0, headerHeight, 390, viewportHeight - headerHeight),
    } as unknown as HTMLElement;
    const frame = { x: 0, y: 0, width: 320, height: 400 };
    const camera = fitCanvas(surface, () => frame);
    if (!camera) throw new Error('The canvas must fit into the available space');
    const height = frame.height * camera.zoom;
    const bottom = headerHeight + camera.y + height;
    expect(height).toBeGreaterThan(24);
    expect(bottom).toBeLessThanOrEqual(toolbar.top - 8);
    expect(bottom).toBeLessThanOrEqual(toastStack.top);
  });

  it.each([210, 224])('uses the base fit for a %ipx toast lift in a 320px-high viewport', stackHeight => {
    const viewportHeight = 320;
    const headerHeight = 48;
    const toolbarHeight = 44;
    const toolbarTop = viewportHeight - stackHeight - toolbarHeight - 12;
    const surface = {
      closest: (selector: string) => selector === '.editor-center' ? {
        querySelector: () => ({ getBoundingClientRect: () => domRect(8, toolbarTop, 360, toolbarHeight) }),
      } : null,
      getBoundingClientRect: () => domRect(0, headerHeight, 390, viewportHeight - headerHeight),
    } as unknown as HTMLElement;
    const frame = { x: 0, y: 0, width: 320, height: 400 };
    expect(fitArea(surface)).toEqual(fitArea({ ...surface, closest: () => null }));
    const camera = fitCanvas(surface, () => frame);
    expect(camera).not.toBeNull();
    expect(frame.height * (camera?.zoom ?? 0)).toBeGreaterThan(64);
  });

  it.each([
    { width: 1440, height: 852, zoom: 0.89, center: { x: 720, y: 436 } },
    { width: 900, height: 552, zoom: 0.515, center: { x: 450, y: 286 } },
  ])('fits and focuses the same offset artboard in a $width × $height viewport', ({ width, height, zoom, center }) => {
    const left = 36;
    const top = 52;
    const surface = {
      closest: () => null,
      getBoundingClientRect: () => domRect(left, top, width, height),
    };
    const frame = { x: 1460, y: -100, width: 1120, height: 800 };
    const camera = fitCanvas(surface, () => frame);
    expect(camera?.zoom).toBeCloseTo(zoom);
    expect(cameraForArtboardCenter(surface, frame)).toEqual({ camera, viewportCenter: center });
    if (!camera) throw new Error('The artboard must fit into a nonempty viewport');
    const frameCenter = viewportToCanvasPoint(center, camera);
    expect(frameCenter.x).toBeCloseTo(frame.x + frame.width / 2);
    expect(frameCenter.y).toBeCloseTo(frame.y + frame.height / 2);
    expect(camera.x + frame.x * zoom).toBeGreaterThanOrEqual(40);
    expect(camera.x + (frame.x + frame.width) * zoom).toBeLessThanOrEqual(width - 40);
    expect(camera.y + frame.y * zoom).toBeCloseTo(80);
    expect(camera.y + (frame.y + frame.height) * zoom).toBeCloseTo(height - 60);
  });

  it.each([
    { left: 300, top: 200, offset: { x: 0, y: 0 } },
    { left: 1220, top: 40, offset: { x: -104, y: 92 } },
    { left: -200, top: 900, offset: { x: 276, y: -276 } },
  ])('moves the focused control at ($left, $top) only as far as needed', ({ left, top, offset }) => {
    const surface = { closest: () => null, getBoundingClientRect: () => domRect(36, 52, 1140, 652) };
    expect(focusRevealOffset(surface, { getBoundingClientRect: () => domRect(left, top, 20, 20) })).toEqual(offset);
  });

  it('restores modal focus without panning and still reveals the next control reached by keyboard', () => {
    const surface = { closest: () => null, getBoundingClientRect: () => domRect(36, 52, 1140, 652) };
    const trigger = { getBoundingClientRect: () => domRect(1220, 40, 20, 20) };
    restoreFocusWithoutCanvasPan(() => {
      expect(focusRevealOffset(surface, trigger)).toEqual({ x: 0, y: 0 });
    });
    expect(focusRevealOffset(surface, trigger)).toEqual({ x: -104, y: 92 });
  });
});
