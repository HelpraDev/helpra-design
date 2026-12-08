import type { Locator, Page } from '@playwright/test';
import { board, selectedBoards, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { wheelDeltaForZoom } from '../ui/wheel-zoom.js';
import { expect, test, type DesignScenario } from './fixture.js';
import { applySchema } from './schemas.js';

const first = 'artboard-landing-desktop';
const second = 'artboard-landing-mobile';
const right = 'artboard-right-column';
const canvasId = 'canvas-landing';

const paper = (page: Page, id: string) => board(page, id).locator('.artboard-paper');

async function bounds(locator: Locator) {
  const result = await locator.boundingBox();
  if (!result) throw new Error('The canvas element has no bounds');
  return result;
}

async function openCanvas(design: DesignScenario, page: Page, id: string, theme: 'light' | 'dark') {
  const { client, workingCopyId, contentRevision, controlOrigin } = design;
  await client.operation('design_batch_topology', { workingCopyId, operationId: 'coordinates-fixture', expectedRevision: contentRevision,
    steps: [
      { kind: 'move', entity: 'artboard', id: first, value: { position: { x: 140, y: 100 } } },
      { kind: 'move', entity: 'artboard', id: second, value: { position: { x: 140, y: 1010 } } },
      { kind: 'create', entity: 'artboard', id: right, parentId: 'page-landing', value: { name: 'Right column', theme: 'light',
        viewport: { width: 660, height: 700 }, position: { x: 1460, y: 100 }, entrypoint: { kind: 'html', path: 'src/landing.html' } } },
    ],
  }, applySchema);
  await setCanvasPreferences(page, theme, 'ru');
  await page.goto(`${controlOrigin}/?${new URLSearchParams({ workingCopyId, canvasId, artboardId: id })}`);
  await expect(board(page, id).locator('iframe')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function fit(page: Page) {
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name: 'Уместить макет', exact: true }).click();
}

async function fitCanvas(page: Page) {
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name: 'По экрану', exact: true }).click();
}

async function expectFitted(page: Page, id: string, navOpen: boolean) {
  const surface = await bounds(page.locator('.workspace'));
  const nav = page.getByTestId('canvas-nav-panel');
  const drawer = navOpen ? await bounds(nav) : undefined;
  const left = drawer ? drawer.x + drawer.width + 12 : surface.x + 40;
  const top = surface.y + 80;
  const right = surface.x + surface.width - 40;
  const toolbar = await bounds(page.locator('.editor-toolbar'));
  const bottom = Math.min(surface.y + surface.height - 60, toolbar.y - 8);
  await expect.poll(async () => {
    const frame = await bounds(paper(page, id));
    return Math.max(left - frame.x, top - frame.y, frame.x + frame.width - right, frame.y + frame.height - bottom,
      Math.abs(frame.x + frame.width / 2 - (left + right) / 2),
      Math.abs(frame.y + frame.height / 2 - (top + bottom) / 2));
  }, { message: 'Fit centers the artboard inside the clear canvas area without clipping', timeout: 2500 }).toBeLessThanOrEqual(2);
  if (navOpen) await expect(nav).toBeVisible();
}

async function marqueeAtRight(page: Page, id: string) {
  const frame = await bounds(paper(page, id));
  const start = { x: frame.x + frame.width + 28, y: frame.y + Math.min(frame.height / 2, 96) };
  const end = { x: frame.x + frame.width - 42, y: start.y + 70 };
  await page.mouse.click(start.x, start.y);
  await expect(page.locator('.workspace .artboard.active')).toHaveCount(0);
  await expectMarquee(page, id, start, end);
}

async function expectMarquee(page: Page, id: string, start: { x: number; y: number }, end: { x: number; y: number }) {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await expectMarqueeBounds(page, start, end, [id]);
  await page.mouse.up();
  await expect(page.getByTestId('canvas-marquee')).toHaveCount(0);
  await expect(board(page, id)).toHaveClass(/\bactive\b/);
}

async function expectMarqueeBounds(page: Page, start: { x: number; y: number }, end: { x: number; y: number }, ids: string[]) {
  const marquee = page.getByTestId('canvas-marquee');
  await expect.poll(async () => {
    const rect = await marquee.evaluateAll(([element]) => {
      const bounds = element?.getBoundingClientRect();
      return bounds && { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    });
    return rect ? Math.max(Math.abs(rect.x - Math.min(start.x, end.x)), Math.abs(rect.y - Math.min(start.y, end.y)),
      Math.abs(rect.x + rect.width - Math.max(start.x, end.x)), Math.abs(rect.y + rect.height - Math.max(start.y, end.y))) : Infinity;
  }, { message: 'All four marquee edges follow the mouse in viewport pixels', timeout: 2500 }).toBeLessThanOrEqual(2);
  await expect(marquee).toHaveText(`Выбрано: ${ids.length}`);
  await expect.poll(() => selectedBoards(page).evaluateAll(elements => elements.map(element => element.getAttribute('data-artboard-id'))))
    .toEqual(ids);
}

test('Tab reveals an offscreen frame action with the camera while the canvas stays unscrolled', async ({ design, page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openCanvas(design, page, first, 'dark');
  await page.getByRole('button', { name: 'Холст и страница', exact: true }).click();
  await fit(page);
  await expectFitted(page, first, true);
  const fitted = await cameraTransform(page);
  await board(page, first).locator('.frame-title').click();
  expect(await cameraTransform(page)).toEqual(fitted);
  await board(page, right).locator('.frame-title').focus();
  const action = board(page, right).getByTestId('artboard-clone-btn');
  expect((await bounds(action)).x).toBeGreaterThan(1440);
  const before = await cameraTransform(page);
  await page.keyboard.press('Tab');
  await expect(action).toBeFocused();
  const workspace = page.locator('.workspace');
  const canvas = await bounds(workspace);
  const nav = await bounds(page.getByTestId('canvas-nav-panel'));
  const visiblePadding = async (control: Locator) => {
    const button = await bounds(control);
    return Math.min(button.x - nav.x - nav.width, button.y - canvas.y,
      canvas.x + canvas.width - button.x - button.width, canvas.y + canvas.height - button.y - button.height);
  };
  await expect.poll(() => visiblePadding(action), { timeout: 2500, message: 'The focused button is fully visible with padding' }).toBeGreaterThan(8);
  expect((await cameraTransform(page)).x).toBeLessThan(before.x);

  await fit(page);
  await expectFitted(page, first, true);
  const leftAction = board(page, first).getByTestId('artboard-clone-btn');
  const navEdge = nav.x + nav.width;
  await workspace.dispatchEvent('wheel', { deltaX: (await bounds(leftAction)).x - navEdge + 8 });
  await expect.poll(async () => (await bounds(leftAction)).x).toBeLessThan(navEdge);
  const behindDrawer = await cameraTransform(page);
  await board(page, first).getByRole('button', { name: 'Открыть макет в просмотре' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(leftAction).toBeFocused();
  await expect.poll(() => visiblePadding(leftAction)).toBeGreaterThan(8);
  expect((await cameraTransform(page)).x).toBeGreaterThan(behindDrawer.x);
  expect((await cameraTransform(page)).zoom).toBe(before.zoom);
  expect(await workspace.evaluate(el => [el.scrollLeft, el.scrollTop])).toEqual([0, 0]);

  await fit(page);
  await expectFitted(page, first, true);
  await marqueeAtRight(page, first);
});

test('a primary drag can start inside the live preview, and Interact still activates preview controls', async ({ design, page }) => {
  await openCanvas(design, page, first, 'dark');
  await fit(page);
  await expectFitted(page, first, false);
  const frame = await bounds(board(page, first).locator('iframe'));
  const start = { x: frame.x + frame.width * 0.78, y: frame.y + frame.height * 0.65 };
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y) instanceof HTMLIFrameElement, start)).toBe(true);
  await page.mouse.click(frame.x - 20, start.y);
  await expect(board(page, first)).not.toHaveClass(/\bactive\b/);
  await expectMarquee(page, first, start, { x: start.x + 66, y: start.y + 75 });

  await page.getByRole('button', { name: 'Просмотр', exact: true }).click();
  const preview = board(page, first).frameLocator('iframe');
  await preview.getByRole('button', { name: 'Start your workspace' }).click();
  await expect(preview.locator('#notice')).toHaveText('Your workspace is ready to begin.');
  await expect(page.getByTestId('canvas-marquee')).toHaveCount(0);
});

test('releasing Alt in the host clears spacing and keeps the preview marquee enabled', async ({ design, page }) => {
  await openCanvas(design, page, first, 'dark');
  await fit(page);
  await expectFitted(page, first, false);
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  const iframe = board(page, first).locator('iframe');
  const preview = iframe.contentFrame();
  await preview.getByRole('heading', { level: 1 }).click();
  await expect(page.locator('.selection-title')).toBeVisible();
  const workspace = page.locator('.workspace');
  await workspace.focus();
  const hover = await bounds(preview.locator('.lead'));
  await page.keyboard.down('Alt');
  await page.mouse.move(hover.x + 20, hover.y + hover.height / 2);
  await expect(page.locator('[data-spacing-relation="sibling"]')).toBeVisible();
  await expect(workspace).toBeFocused();
  await page.keyboard.up('Alt');
  await expect(page.locator('.spacing-overlay')).toHaveCount(0);

  const frame = await bounds(iframe);
  const start = { x: frame.x + frame.width * 0.63, y: frame.y + frame.height * 0.65 };
  await page.mouse.click(frame.x - 20, start.y);
  await expect(board(page, first)).not.toHaveClass(/\bactive\b/);
  await expectMarquee(page, first, start, { x: start.x + 66, y: start.y + 75 });
});

test('a single move between live previews selects both artboards and the next marquee can start immediately', async ({ design, page }) => {
  await openCanvas(design, page, first, 'light');
  await fitCanvas(page);
  const leftPreview = board(page, first).locator('iframe');
  const rightPreview = board(page, right).locator('iframe');
  const nextPreview = board(page, second).locator('iframe');
  for (const iframe of [leftPreview, rightPreview, nextPreview]) {
    await expect(iframe.contentFrame().getByRole('heading', { level: 1 })).toBeVisible();
  }
  const left = await bounds(leftPreview);
  const neighbor = await bounds(rightPreview);
  const next = await bounds(nextPreview);
  const start = { x: left.x + left.width - 36, y: left.y + 90 };
  const end = { x: neighbor.x + 36, y: neighbor.y + 162 };
  const nextStart = { x: next.x + next.width / 2, y: next.y + 55 };
  for (const [point, id] of [[start, first], [end, right], [nextStart, second]] as const) {
    expect(await page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return hit instanceof HTMLIFrameElement ? hit.closest('article')?.dataset.artboardId : null;
    }, point)).toBe(id);
  }

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y);
  await expectMarqueeBounds(page, start, end, [first, right]);
  await page.mouse.up();
  await expect(page.getByTestId('canvas-marquee')).toHaveCount(0);
  await expect(page.getByTestId('canvas-group-bounds')).toBeVisible();
  await expect(selectedBoards(page)).toHaveCount(2);
  await expect(nextPreview).toHaveCSS('pointer-events', 'auto');
  // The two selected frames now have a group move hit area over their previews.
  await expectMarquee(page, second, nextStart, { x: nextStart.x + 30, y: nextStart.y + 54 });
  await expect(page.getByTestId('canvas-group-bounds')).toHaveCount(0);
});

test('Tab cancels a marquee after a move into a neighboring live preview before release', async ({ design, page }) => {
  await openCanvas(design, page, first, 'light');
  await fitCanvas(page);
  const source = board(page, first).locator('iframe');
  const destination = board(page, right).locator('iframe');
  await expect(source.contentFrame().getByRole('heading', { level: 1 })).toBeVisible();
  await expect(destination.contentFrame().getByRole('heading', { level: 1 })).toBeVisible();
  const from = await bounds(source);
  const to = await bounds(destination);
  const start = { x: from.x + from.width - 36, y: from.y + 90 };
  const end = { x: to.x + 36, y: to.y + 162 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await expect(source).toBeFocused();
  await page.mouse.move(end.x, end.y);
  await expectMarqueeBounds(page, start, end, [first, right]);
  await expect(source).toHaveCSS('pointer-events', 'none');
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('canvas-marquee')).toHaveCount(0, { timeout: 2500 });
  await expect(source.contentFrame().getByRole('button', { name: 'Start your workspace' })).toBeFocused();
  await expect(source).toHaveCSS('pointer-events', 'auto');
  await expect(destination).toHaveCSS('pointer-events', 'auto');
  await page.mouse.up();
  await expect(page.getByTestId('canvas-group-bounds')).toHaveCount(0);
  await expect(board(page, first)).toHaveClass(/\bactive\b/);
  await expect(board(page, right)).not.toHaveClass(/\bactive\b/);
});

test('releasing a preview marquee over the application header immediately completes it', async ({ design, page }) => {
  await openCanvas(design, page, first, 'dark');
  await fit(page);
  await expectFitted(page, first, false);
  const iframe = board(page, first).locator('iframe');
  const frame = await bounds(iframe);
  const start = { x: frame.x + frame.width * 0.60, y: frame.y + frame.height * 0.45 };
  const end = { x: start.x + 70, y: start.y - 60 };
  await page.mouse.click(frame.x - 20, start.y);
  await expect(board(page, first)).not.toHaveClass(/\bactive\b/);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y);
  await expectMarqueeBounds(page, start, end, [first]);

  const header = page.locator('.app-header');
  const bar = await bounds(header);
  await header.evaluate(el => el.addEventListener('pointerup', () => el.setAttribute('data-received-release', ''), { once: true }));
  await page.mouse.move(end.x, bar.y + bar.height / 2);
  await page.mouse.up();
  await expect(header).toHaveAttribute('data-received-release', '');
  await expect(page.getByTestId('canvas-marquee')).toHaveCount(0, { timeout: 2500 });
  await expect(iframe).toHaveCSS('pointer-events', 'auto');
  await expect(board(page, first)).toHaveClass(/\bactive\b/);
});

test('Escape, pointer cancellation and blur release an in-progress preview marquee', async ({ design, page }) => {
  await openCanvas(design, page, first, 'light');
  await fit(page);
  await expectFitted(page, first, false);
  const iframe = board(page, first).locator('iframe');
  const frame = await bounds(iframe);
  const start = { x: frame.x + frame.width * 0.77, y: frame.y + frame.height * 0.65 };
  const end = { x: start.x + 60, y: start.y + 70 };
  const marquee = page.getByTestId('canvas-marquee');
  await page.mouse.click(frame.x - 20, start.y);
  for (const [name, cancel] of [
    ['Escape', () => page.keyboard.press('Escape')],
    ['pointer cancellation', () => page.locator('.workspace').dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse' })],
    ['pointer cancellation outside the canvas', () => page.locator('.app-header').dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse' })],
    ['window blur', () => page.evaluate(() => window.dispatchEvent(new Event('blur')))],
  ] as const) {
    await test.step(name, async () => {
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 6 });
      await expect(marquee).toBeVisible();
      await cancel();
      await expect(marquee).toHaveCount(0);
      await expect(iframe).toHaveCSS('pointer-events', 'auto');
      await page.mouse.up();
      await expect(board(page, first)).not.toHaveClass(/\bactive\b/);
    });
  }
  await expectMarquee(page, first, start, end);
});

async function cameraTransform(page: Page) {
  return page.locator('.canvas-space').evaluate(stage => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(stage).transform);
    return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
}

async function zoomAndPan(page: Page, id: string, zoom: number, overPreview: boolean) {
  const workspace = page.locator('.workspace');
  const surface = await bounds(workspace);
  const preview = overPreview ? await bounds(board(page, id).locator('iframe')) : undefined;
  const cursor = preview
    ? { x: preview.x - surface.x + preview.width / 2, y: preview.y - surface.y + 100 }
    : { x: surface.width / 2, y: 60 };
  const before = await cameraTransform(page);
  await page.mouse.move(surface.x + cursor.x, surface.y + cursor.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -60);
  await page.keyboard.up('Control');
  await expect.poll(async () => (await cameraTransform(page)).zoom).toBeGreaterThan(before.zoom);
  const after = await cameraTransform(page);
  expect(Math.abs(after.x + (cursor.x - before.x) * after.zoom / before.zoom - cursor.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(after.y + (cursor.y - before.y) * after.zoom / before.zoom - cursor.y)).toBeLessThanOrEqual(2);

  // Use CSS pixel deltas to set the exact test zoom on each device scale factor.
  const deltaY = wheelDeltaForZoom(after.zoom, zoom);
  await workspace.dispatchEvent('wheel', { ctrlKey: true, deltaY, clientX: surface.x + cursor.x, clientY: surface.y + cursor.y });
  await expect.poll(async () => (await cameraTransform(page)).zoom).toBeCloseTo(zoom, 4);
  const frame = await bounds(paper(page, id));
  const rightEdge = surface.x + surface.width * 0.73;
  // Position the right edge and keep the marquee endpoints onscreen at high zoom.
  await workspace.dispatchEvent('wheel', { deltaX: frame.x + frame.width - rightEdge, deltaY: frame.y - surface.y - 124 });
  await expect.poll(async () => {
    const shifted = await bounds(paper(page, id));
    return Math.max(Math.abs(shifted.x + shifted.width - rightEdge), Math.abs(shifted.y - surface.y - 124));
  }).toBeLessThanOrEqual(1);
}

for (const { id, zoom, theme, viewport, deviceScaleFactor, navOpen } of [
  { id: first, zoom: 0.5, theme: 'dark', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, navOpen: false },
  { id: second, zoom: 1, theme: 'light', viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2, navOpen: true },
  { id: right, zoom: 1.5, theme: 'dark', viewport: { width: 900, height: 600 }, deviceScaleFactor: 2, navOpen: true },
  { id: first, zoom: 2, theme: 'light', viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, navOpen: false },
] as const) {
  test.describe(`${zoom * 100}% with ${navOpen ? 'open' : 'closed'} navigation`, () => {
    test.use({ viewport, deviceScaleFactor, reducedMotion: 'reduce' });

    test('marquee selects the exact frame across the live preview and Fit centers it', async ({ design, page }) => {
      await openCanvas(design, page, id, theme);
      if (navOpen) await page.getByRole('button', { name: 'Холст и страница', exact: true }).click();
      await fit(page);
      await expectFitted(page, id, navOpen);
      await zoomAndPan(page, id, zoom, id === right);
      await marqueeAtRight(page, id);
      await fit(page);
      await expectFitted(page, id, navOpen);
    });
  });
}
