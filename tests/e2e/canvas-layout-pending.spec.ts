import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page } from '@playwright/test';
import { board, boardPositions, boards, dragGroup, selectedBoards, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { test, expect } from './fixture.js';
import { applySchema } from './schemas.js';

const firstId = 'artboard-landing-desktop';
const secondId = 'artboard-landing-mobile';
const moveApi = '**/api/operations/design_batch_topology';

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error('Missing canvas geometry');
  return bounds;
}

async function groupGeometry(page: Page) {
  return Promise.all([
    box(board(page, firstId)),
    box(board(page, secondId)),
    box(page.getByTestId('canvas-group-bounds')),
  ]);
}

async function marqueeBoth(page: Page) {
  const first = await box(board(page, firstId));
  const second = await box(board(page, secondId));
  await page.mouse.move(first.x - 14, first.y - 42);
  await page.mouse.down();
  await page.mouse.move(second.x + second.width / 2, second.y + 60, { steps: 8 });
  await page.mouse.up();
  await expect(selectedBoards(page)).toHaveCount(2);
  await expect(page.getByTestId('canvas-group-bounds')).toHaveText('2 макета');
}

function shifted(geometry: Awaited<ReturnType<typeof groupGeometry>>, dx: number) {
  return geometry.map(bounds => ({ ...bounds, x: bounds.x + dx }));
}

test('group frames, outline and hit targets move together while layout saves are pending', async ({ design, page }) => {
  const { client, workingCopyId, contentRevision, controlOrigin } = design;
  await client.operation('design_batch_topology', { workingCopyId, expectedRevision: contentRevision, operationId: 'prepare-layout',
    steps: [firstId, secondId].map((id, index) => ({
      kind: 'move', entity: 'artboard', id,
      value: { position: { x: 64, y: 160 + index * 176 }, viewport: { width: 240, height: 144 }, theme: index ? 'light' : 'dark' },
    })),
  }, applySchema);
  await setCanvasPreferences(page, 'dark', 'ru');
  await page.goto(`${controlOrigin}/?${new URLSearchParams({ workingCopyId, canvasId: 'canvas-landing', pageId: 'page-landing' })}`);
  await expect(boards(page)).toHaveCount(2);
  for (const id of [firstId, secondId]) await expect(board(page, id).locator('iframe')).toBeVisible();
  await page.locator('.zoom-readout button').click();
  await page.locator('.zoom-menu').getByRole('button', { name: '100%', exact: true }).click();
  await expect(page.locator('.canvas-space')).toHaveAttribute('style', /scale\(1\)/);

  await marqueeBoth(page);
  const initial = await groupGeometry(page);
  const originals = await boardPositions(boards(page));

  const requests: unknown[] = [];
  const received: number[] = [];
  const reads: string[] = [];
  page.on('request', request => {
    const operation = new URL(request.url()).pathname.split('/').at(-1);
    if (operation === 'design_get_context' || operation === 'design_render') reads.push(operation);
  });
  page.on('response', response => {
    if (response.url().endsWith('/design_batch_topology')) received.push(response.status());
  });
  await page.route(moveApi, async route => {
    requests.push(route.request().postDataJSON());
    await delay(1500);
    await route.continue();
  });

  await dragGroup(page, 400, 0);
  await page.waitForTimeout(100);
  expect(requests).toHaveLength(1);
  expect(received).toEqual([]);
  expect(await groupGeometry(page)).toEqual(shifted(initial, 400));

  await page.keyboard.press('Escape');
  await expect(selectedBoards(page)).toHaveCount(0);
  await marqueeBoth(page);
  await dragGroup(page, 200, 0);
  expect(requests).toHaveLength(1);
  expect(received).toEqual([]);
  expect(await groupGeometry(page)).toEqual(shifted(initial, 600));

  await expect.poll(() => received).toEqual([200]);
  expect(await groupGeometry(page)).toEqual(shifted(initial, 600));
  await expect.poll(() => received).toEqual([200, 200]);
  expect(await groupGeometry(page)).toEqual(shifted(initial, 600));
  await page.keyboard.press('Control+z');
  expect(await groupGeometry(page)).toEqual(shifted(initial, 400));
  await page.keyboard.press('Control+y');
  expect(await groupGeometry(page)).toEqual(shifted(initial, 600));
  expect(received).toEqual([200, 200]);
  await expect.poll(() => received).toEqual([200, 200, 200, 200]);
  expect(await groupGeometry(page)).toEqual(shifted(initial, 600));
  expect(requests).toEqual([400, 600, 400, 600].map(dx => expect.objectContaining({
    steps: [firstId, secondId].map((id, index) => ({
      kind: 'move', entity: 'artboard', id, value: { position: { x: 64 + dx, y: 160 + index * 176 } },
    })),
  })));
  expect(reads).toEqual([]);
  await page.reload();
  await expect.poll(() => boardPositions(boards(page))).toEqual(originals.map(([x, y]) => [(x ?? 0) + 600, y]));
});
