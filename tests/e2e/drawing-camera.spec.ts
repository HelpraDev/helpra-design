import type { Locator, Page } from '@playwright/test';
import { wheelTick120Factor } from '../ui/wheel-zoom.js';
import { threadSchema } from './comments.js';
import { expect, test, type DesignScenario } from './fixture.js';

type Point = { x: number; y: number };

const paths = (page: Page) => page.getByTestId('pencil-surface').locator('[data-draft-stroke-id]');

async function openCanvas(page: Page, design: DesignScenario) {
  const id = 'artboard-landing-desktop';
  await page.addInitScript(() => {
    localStorage.setItem('helpra.ui.language', 'en');
    window.addEventListener('contextmenu', event => {
      document.documentElement.dataset.contextMenuPrevented = String(event.defaultPrevented);
    });
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${id}`);
  const board = page.locator(`article[data-artboard-id="${id}"]`);
  await expect(board.locator('iframe').contentFrame().getByRole('button', { name: 'Start your workspace' })).toBeVisible();
  return board;
}

async function camera(page: Page) {
  return page.locator('.canvas-space').evaluate(element => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
}

async function pointOnBoard(board: Locator): Promise<Point> {
  const box = await board.locator('.artboard-paper').boundingBox();
  if (!box) throw new Error('Missing artboard paper');
  return { x: Math.round(box.x + box.width * 0.3), y: Math.round(box.y + box.height * 0.3) };
}

async function pathBounds(path: Locator) {
  return path.evaluate(element => {
    if (!(element instanceof SVGPathElement)) throw new Error('Missing drawing path');
    const box = element.getBBox();
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  });
}

async function expectEndpoint(path: Locator, cursor: Point) {
  await expect.poll(() => path.evaluate((element, cursor) => {
    if (!(element instanceof SVGPathElement)) throw new Error('Missing drawing path');
    const box = element.getBBox();
    const tip = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(element.getScreenCTM() ?? undefined);
    return Math.hypot(cursor.x - tip.x, cursor.y - tip.y);
  }, cursor)).toBeLessThan(1);
}

async function expectPan(page: Page, before: Awaited<ReturnType<typeof camera>>, x: number, y: number) {
  await expect.poll(async () => {
    const actual = await camera(page);
    return Math.hypot(actual.x - before.x - x, actual.y - before.y - y);
  }).toBeLessThan(0.01);
  expect((await camera(page)).zoom).toBe(before.zoom);
}

async function expectContextMenuSuppressed(page: Page) {
  await expect(page.locator('html')).toHaveAttribute('data-context-menu-prevented', 'true');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function dragStart(page: Page, start: Point, dx: number, dy: number) {
  const point = { x: start.x + dx, y: start.y + dy };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(point.x, point.y);
  return point;
}

async function rightDragStart(page: Page, from: Point, dx: number, dy: number) {
  const point = { x: from.x + dx, y: from.y + dy };
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(point.x, point.y, { steps: 4 });
  return point;
}

test('pans on the pencil surface with only the right button held', async ({ page, design }) => {
  const board = await openCanvas(page, design);
  await page.getByTestId('tool-pencil').click();
  const before = await camera(page);
  const start = await pointOnBoard(board);
  await page.mouse.move(start.x, start.y);
  const end = await rightDragStart(page, start, 50, 35);
  await page.mouse.up({ button: 'right' });
  await page.mouse.move(end.x + 20, end.y + 20);
  await expectPan(page, before, 50, 35);
  await expectContextMenuSuppressed(page);
  await expect(paths(page)).toHaveCount(0);
});

for (const tool of ['line', 'arrow', 'rectangle', 'ellipse']) {
  test(`pans with both buttons and commits the ${tool} once on primary release`, async ({ page, design }) => {
    const board = await openCanvas(page, design);
    await page.getByTestId(`pencil-${tool}`).click();
    const before = await camera(page);
    const cursor = await dragStart(page, await pointOnBoard(board), 85, 60);
    const draft = paths(page).first();
    await expectEndpoint(draft, cursor);
    const id = await draft.getAttribute('data-draft-stroke-id');
    const panned = await rightDragStart(page, cursor, 55, 30);
    await expectPan(page, before, 55, 30);
    await expectEndpoint(draft, panned);
    await page.mouse.up({ button: 'right' });
    await expectContextMenuSuppressed(page);
    await page.keyboard.press('Control+z');
    expect(await draft.getAttribute('data-draft-stroke-id')).toBe(id);

    const end = { x: panned.x + 25, y: panned.y + 28 };
    await page.mouse.move(end.x, end.y);
    await expectEndpoint(draft, end);
    await expectPan(page, before, 55, 30);
    await page.mouse.up();
    await page.keyboard.press('Control+z');
    await expect(draft).toHaveCount(0);
    await page.keyboard.press('Control+Shift+z');
    await expect(paths(page)).toHaveCount(1);
    await expectEndpoint(draft, end);
    expect(await draft.getAttribute('data-draft-stroke-id')).toBe(id);
  });
}

test('accepts mouse button events alongside pointer capture when both buttons are used', async ({ page, design }) => {
  const board = await openCanvas(page, design);
  await page.getByTestId('pencil-line').click();
  const surface = page.getByTestId('pencil-surface');
  await surface.evaluate(element => {
    element.addEventListener('pointerdown', event => {
      if (event instanceof PointerEvent) element.setAttribute('data-test-pointer', String(event.pointerId));
    }, { once: true });
  });
  const before = await camera(page);
  const cursor = await dragStart(page, await pointOnBoard(board), 85, 60);
  const pointerId = Number(await surface.getAttribute('data-test-pointer'));
  expect(pointerId).toBeGreaterThan(0);
  const position = { clientX: cursor.x, clientY: cursor.y };
  await surface.dispatchEvent('mousedown', { button: 2, buttons: 3, ...position });
  const moved = { clientX: cursor.x + 55, clientY: cursor.y + 30 };
  await surface.dispatchEvent('pointermove', { pointerId, button: -1, buttons: 3, ...moved });
  await expectPan(page, before, 55, 30);
  await surface.dispatchEvent('mouseup', { button: 2, buttons: 1, ...moved });
  await surface.dispatchEvent('pointermove', { pointerId, button: -1, buttons: 1, clientX: moved.clientX + 24, clientY: moved.clientY + 24 });
  await expectEndpoint(paths(page).first(), { x: moved.clientX + 24, y: moved.clientY + 24 });
  await expectPan(page, before, 55, 30);
  await page.mouse.up();
  await expect(paths(page)).toHaveCount(1);
});

test('releasing the primary button first commits the shape while right pan continues', async ({ page, design }) => {
  const board = await openCanvas(page, design);
  await page.getByTestId('pencil-line').click();
  const before = await camera(page);
  const cursor = await dragStart(page, await pointOnBoard(board), 85, 60);
  const panned = await rightDragStart(page, cursor, 55, 30);
  await expectPan(page, before, 55, 30);
  await page.mouse.wheel(0, 25);
  await expectPan(page, before, 55, 5);
  await page.mouse.up();
  const draft = paths(page).first();
  await expectEndpoint(draft, panned);
  const geometry = await draft.getAttribute('d');
  await page.mouse.move(panned.x + 30, panned.y + 28, { steps: 3 });
  await expectPan(page, before, 85, 33);
  await expect(draft).toHaveAttribute('d', geometry ?? '');
  await page.mouse.up({ button: 'right' });
  await page.keyboard.press('Control+z');
  await expect(draft).toHaveCount(0);
});

test('commits after releasing both buttons without another pointer move', async ({ page, design }) => {
  const board = await openCanvas(page, design);
  await page.getByTestId('pencil-line').click();
  const before = await camera(page);
  const cursor = await dragStart(page, await pointOnBoard(board), 85, 60);
  const panned = await rightDragStart(page, cursor, 55, 30);
  await page.mouse.up({ button: 'right' });
  await page.mouse.up();
  await expectPan(page, before, 55, 30);
  await expectEndpoint(paths(page).first(), panned);
  await page.keyboard.press('Control+z');
  await expect(paths(page)).toHaveCount(0);
  await page.keyboard.press('Control+Shift+z');
  await expectEndpoint(paths(page).first(), panned);
});

test('keeps a shape under the pointer through wheel pan and zoom and saves its world coordinates and PNG', async ({ page, design }) => {
  const board = await openCanvas(page, design);
  await page.getByTestId('pencil-line').click();
  const end = await dragStart(page, await pointOnBoard(board), 125, 95);
  const draft = paths(page).first();
  await expectEndpoint(draft, end);
  const before = await camera(page);
  await page.mouse.wheel(0, 55);
  await expectPan(page, before, 0, -55);
  await expectEndpoint(draft, end);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, 45);
  await expectPan(page, before, -45, -55);
  await page.keyboard.up('Shift');
  await expectEndpoint(draft, end);
  for (const key of ['Control', 'Meta']) {
    const view = await camera(page);
    await page.keyboard.down(key);
    await page.mouse.wheel(0, -120);
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(view.zoom * wheelTick120Factor, 4);
    await expectEndpoint(draft, end);
    await page.keyboard.up(key);
  }
  await page.mouse.up();
  const paper = await board.locator('.artboard-paper').boundingBox();
  if (!paper) throw new Error('Missing artboard paper');
  const { zoom } = await camera(page);
  await page.getByTestId('pencil-confirm').click();
  const composer = page.getByTestId('drawing-composer');
  const snapshot = composer.getByAltText('drawing.png');
  await expect(snapshot).toBeVisible();
  await expect.poll(() => snapshot.evaluate(image => image instanceof HTMLImageElement ? image.naturalWidth : 0)).toBeGreaterThan(0);
  const note = composer.getByRole('textbox', { name: 'Drawing comment text' });
  await note.fill('Line drawn while moving the camera');
  const saved = page.waitForResponse('**/api/operations/design_create_comment');
  await note.press('Enter');
  const response = await saved;
  expect(response.ok()).toBe(true);
  const thread = threadSchema.parse((await response.json()).data);
  const stroke = thread.drawingGeometry?.layers[0]?.strokes[0];
  expect(stroke?.points).toHaveLength(2);
  expect(stroke?.points.at(-1)?.x).toBeCloseTo((end.x - paper.x) / zoom, 0);
  expect(stroke?.points.at(-1)?.y).toBeCloseTo((end.y - paper.y) / zoom, 0);
  expect(thread.messages[0]?.attachments).toMatchObject([{ fileName: 'drawing.png', mimeType: 'image/png' }]);
});

test('preserves a freehand stroke through right-pan and zoom without drawing across wheel pan', async ({ page, design }) => {
  const board = await openCanvas(page, design);
  await page.getByTestId('tool-pencil').click();
  const cursor = await dragStart(page, await pointOnBoard(board), 65, 45);
  const draft = paths(page).first();
  await expectEndpoint(draft, cursor);
  const before = await camera(page);
  const original = await draft.getAttribute('d');
  const moved = await rightDragStart(page, cursor, 65, 55);
  await expectPan(page, before, 65, 55);
  await page.mouse.up({ button: 'right' });
  await expectContextMenuSuppressed(page);
  await expect(draft).toHaveAttribute('d', original ?? '');
  await expectEndpoint(draft, moved);
  const next = { x: moved.x + 25, y: moved.y + 20 };
  await page.mouse.move(next.x, next.y);
  await expectEndpoint(draft, next);
  await expect(paths(page)).toHaveCount(1);

  const continuous = await draft.getAttribute('d');
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -40);
  await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(before.zoom);
  await page.keyboard.up('Control');
  await expectEndpoint(draft, next);
  await expect(draft).toHaveAttribute('d', continuous ?? '');
  const view = await camera(page);
  await page.mouse.wheel(0, 65);
  await expectPan(page, view, 0, -65);
  await expect(draft).toHaveAttribute('d', continuous ?? '');
  await expect(paths(page)).toHaveCount(1);

  const end = { x: next.x + 26, y: next.y + 18 };
  await page.mouse.move(end.x, end.y);
  await expect(paths(page)).toHaveCount(2);
  await expectEndpoint(paths(page).last(), end);
  const segment = await pathBounds(paths(page).last());
  expect(segment.width * view.zoom).toBeCloseTo(26, 0);
  expect(segment.height * view.zoom).toBeCloseTo(18, 0);
  await page.mouse.up();
  await page.keyboard.press('Control+z');
  await expect(paths(page)).toHaveCount(0);
  await page.keyboard.press('Control+Shift+z');
  await expect(paths(page)).toHaveCount(2);
});

test('Escape cancels a shape after a chorded pan while the primary button is still held', async ({ page, design }) => {
  const board = await openCanvas(page, design);
  await page.getByTestId('pencil-rectangle').click();
  const before = await camera(page);
  const cursor = await dragStart(page, await pointOnBoard(board), 85, 65);
  const moved = await rightDragStart(page, cursor, 45, 30);
  await expectPan(page, before, 45, 30);
  await page.mouse.up({ button: 'right' });
  await page.keyboard.press('Escape');
  await page.mouse.move(moved.x + 35, moved.y + 25);
  await page.mouse.up();
  await expect(paths(page)).toHaveCount(0);
  await expectPan(page, before, 45, 30);
  await dragStart(page, cursor, 50, 35);
  await page.mouse.up();
  await expect(paths(page)).toHaveCount(1);
});

test('keeps a comment region anchored to its artboard through right drag and wheel pan', async ({ page, design }) => {
  const board = await openCanvas(page, design);
  await page.getByRole('button', { name: 'Leave comment', exact: true }).click();
  const cursor = await dragStart(page, await pointOnBoard(board), 100, 70);
  const region = board.locator('.region-rect');
  const before = await camera(page);
  const panned = await rightDragStart(page, cursor, 50, 35);
  await expectPan(page, before, 50, 35);
  const form = page.getByRole('region', { name: 'New comment', exact: true });
  await expect(form).toHaveCount(0);
  await page.mouse.up({ button: 'right' });
  await expectContextMenuSuppressed(page);
  await page.mouse.wheel(0, 35);
  await expectPan(page, before, 50, 0);
  await expect.poll(async () => {
    const box = await region.boundingBox();
    return box ? { x: Math.round(box.x + box.width), y: Math.round(box.y + box.height) } : null;
  }).toEqual(panned);
  await page.mouse.up();
  await expect(form.getByRole('textbox', { name: 'Comment text' })).toBeFocused();
  await expect(region).toHaveCount(0);
  await expect(page.locator('.comment-area-outline')).toBeVisible();
});
