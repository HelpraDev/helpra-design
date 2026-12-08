import type { Locator, Page } from '@playwright/test';
import { board } from '../ui/canvas-multiselect-browser.js';
import { wheelDeltaForZoom } from '../ui/wheel-zoom.js';
import { expect, type DesignScenario } from './fixture.js';

const artboardId = 'artboard-landing-desktop';

export function camera(page: Page) {
  return page.locator('.canvas-space').evaluate(element => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(element).transform);
    return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
}

export async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Missing canvas bounds');
  return box;
}

export async function openPreview(page: Page, design: DesignScenario) {
  await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId })}`);
  const preview = board(page, artboardId).locator('[data-preview-layer="current"]:not([data-preview-entering]) iframe');
  await expect(preview.contentFrame().locator('.lead')).toBeVisible();
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  return preview;
}

export async function settleZoom(page: Page, frame: Locator, dpr: number, zoom: number) {
  const workspace = page.locator('.workspace');
  const area = await bounds(workspace);
  const before = await camera(page);
  await workspace.dispatchEvent('wheel', {
    ctrlKey: true, deltaY: wheelDeltaForZoom(before.zoom, zoom),
    clientX: area.x + area.width / 2, clientY: area.y + area.height / 2,
  });
  await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(zoom, 4);
  await expect.poll(() => frame.contentFrame().locator('body').evaluate(() => devicePixelRatio))
    .toBeCloseTo(dpr * zoom, 4);
}

export async function aimIntoPreview(page: Page, frame: Locator) {
  const box = await bounds(frame);
  const point = { x: Math.round(box.x + box.width * 0.43), y: Math.round(box.y + box.height * 0.37) };
  const documentRoot = frame.contentFrame().locator('html');
  await documentRoot.evaluate(element => {
    document.addEventListener('pointermove', () => element.setAttribute('data-preview-pointer', ''), {
      capture: true, once: true,
    });
  });
  // The parent DOM can hit the iframe before Chromium publishes its new compositor hit-test data.
  await expect.poll(async () => {
    await page.mouse.move(point.x - 5, point.y);
    await page.mouse.move(point.x, point.y);
    return await documentRoot.getAttribute('data-preview-pointer');
  }).toBe('');
  return point;
}

export function cursorDrift(point: { x: number; y: number }, before: Awaited<ReturnType<typeof camera>>, after: Awaited<ReturnType<typeof camera>>) {
  const factor = after.zoom / before.zoom;
  return Math.hypot(after.x + (point.x - before.x) * factor - point.x, after.y + (point.y - before.y) * factor - point.y);
}
