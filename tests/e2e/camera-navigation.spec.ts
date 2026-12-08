import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { artboardSchema, canvasSchema, pageSchema } from '../../src/contracts/project.js';
import { test, expect } from './fixture.js';

// The fixture delays one topology chunk and forwards the rest of the transport payload unchanged.
const contextSchema = z.looseObject({
  topology: z.looseObject({
    canvases: z.array(z.unknown()),
    pages: z.array(z.unknown()),
    artboards: z.array(z.looseObject({ value: artboardSchema })),
  }).optional(),
  nextCursor: z.string().optional(),
});

const firstId = 'artboard-landing-desktop';
const pendingId = 'artboard-landing-mobile';
const explicitId = 'artboard-landing-detail';
const nextPageId = 'page-landing-details';
const canvasPath = 'canvases/landing/canvas.json';
const homePagePath = 'canvases/landing/pages/main/page.json';
const homeBoardPath = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
const mobileBoardPath = 'canvases/landing/pages/main/artboards/mobile/artboard.json';
const detailsPagePath = 'canvases/landing/pages/main/details.json';
const detailsBoardPath = 'canvases/landing/pages/main/artboards/desktop/details.json';

async function seedNavigation(root: string): Promise<void> {
  const read = async (file: string): Promise<unknown> => JSON.parse(await readFile(join(root, file), 'utf8'));
  const write = (file: string, data: unknown) => writeFile(join(root, file), JSON.stringify(data));
  const canvas = canvasSchema.parse(await read(canvasPath));
  const page = pageSchema.parse(await read(homePagePath));
  const desktop = artboardSchema.parse(await read(homeBoardPath));
  const mobile = artboardSchema.parse(await read(mobileBoardPath));

  await write(canvasPath, { ...canvas, pagePaths: [...canvas.pagePaths, detailsPagePath] });
  await write(homePagePath, { ...page, artboardPaths: [homeBoardPath] });
  await write(detailsPagePath, { ...page, id: nextPageId, name: 'Details', order: 1, artboardPaths: [mobileBoardPath, detailsBoardPath] });
  await write(mobileBoardPath, {
    ...mobile, pageId: nextPageId, order: 1, position: { x: 2200, y: 200 },
    approval: { status: 'pending_approval', updatedAt: '2026-11-28T00:00:00Z' },
  });
  await write(detailsBoardPath, {
    ...desktop, id: explicitId, name: 'landing detail', pageId: nextPageId, order: 0, position: { x: 4200, y: 1800 },
  });
  await write(homeBoardPath, {
    ...desktop, transitions: [{ id: 'transition-to-details', nodeId: 'hero-primary-control', targetArtboardId: explicitId }],
  });
}

function board(page: Page, id: string) {
  return page.locator(`article[data-artboard-id="${id}"]`);
}

function followDetailsLink(page: Page) {
  return board(page, firstId).frameLocator('[data-preview-layer="current"]:not([data-preview-entering]) iframe')
    .getByRole('button', { name: 'Start your workspace' }).click();
}

async function expectCentered(page: Page, id: string, besideNavigator = false) {
  await expect(board(page, id)).toHaveClass(/\bactive\b/);
  await expect.poll(async () => {
    const frame = await board(page, id).boundingBox();
    const surface = await page.locator('.workspace').boundingBox();
    const navigator = besideNavigator ? await page.getByTestId('canvas-nav-panel').boundingBox() : null;
    if (!frame || !surface) return Infinity;
    const left = navigator ? navigator.x + navigator.width + 12 : surface.x + 40;
    const right = surface.x + surface.width - 40;
    const centerX = (left + right) / 2;
    const centerY = surface.y + surface.height / 2 + 10;
    return Math.max(Math.abs(frame.x + frame.width / 2 - centerX), Math.abs(frame.y + frame.height / 2 - centerY));
  }).toBeLessThan(8);
}

test('page opening, page switch, explicit preview link, back and direct URL use the intended camera target', async ({ design, page }) => {
  await design.stop();
  await seedNavigation(design.projectRoot);
  await design.restart();
  const origin = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing`;

  // The first board is not pending, so the second one wins when opening its page.
  await page.goto(`${origin}&pageId=${nextPageId}`);
  await expectCentered(page, pendingId);
  await page.locator('.canvas-breadcrumb-trigger').click();
  const navigator = page.getByTestId('canvas-nav-panel');
  await navigator.getByRole('button', { name: 'Overview', exact: true }).click();
  await expectCentered(page, firstId, true);
  await navigator.getByRole('button', { name: 'Details', exact: true }).click();
  await expectCentered(page, pendingId, true);
  await navigator.getByRole('button', { name: 'landing detail', exact: true }).click();
  await expectCentered(page, explicitId, true);

  await page.goto(`${origin}&pageId=page-landing`);
  await expectCentered(page, firstId);
  await followDetailsLink(page);
  await expectCentered(page, explicitId);
  await page.getByTestId('transition-back-pill').getByRole('button', { name: /Назад/ }).click();
  await expectCentered(page, firstId);

  await page.goto(`${origin}&artboardId=${explicitId}`);
  await expectCentered(page, explicitId);
});

test('a camera move survives reload in its tab and leaves another tab centered', async ({ design, page }) => {
  const url = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing`;
  await page.goto(url);
  await expectCentered(page, firstId);
  const saved = page.waitForResponse(response => response.url().endsWith('/design_save_ui_state') && response.status() === 200 &&
    response.request().postDataJSON().camera.x < -30);
  await page.mouse.move(30, 320);
  await page.mouse.wheel(280, 0);
  await saved;
  const moved = await board(page, firstId).boundingBox();
  if (!moved) throw new Error('The moved artboard is missing');

  // A same-origin popup receives a copy of its opener's sessionStorage.
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => { window.open(location.href, '_blank'); });
  const other = await popup;
  await expectCentered(other, firstId);
  await expect.poll(() => other.evaluate(() => sessionStorage.getItem('helpra-design:ui-session')))
    .not.toBe(await page.evaluate(() => sessionStorage.getItem('helpra-design:ui-session')));
  await page.reload();
  await expect.poll(async () => (await board(page, firstId).boundingBox())?.x).toBeCloseTo(moved.x, 0);
  await other.reload();
  await expectCentered(other, firstId);
});

for (const action of ['preview transition', 'page navigation', 'returning Home'] as const) {
  test(`a late topology response cannot undo ${action}`, async ({ design, page }) => {
    await design.stop();
    await seedNavigation(design.projectRoot);
    await design.restart();
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const delayedCursor = 'held-test-continuation';
    let continuation: z.infer<typeof contextSchema> | undefined;
    const requested = page.waitForRequest(request => request.url().endsWith('/design_get_context') &&
      request.postDataJSON().cursor === delayedCursor);
    await page.route('**/api/operations/design_get_context', async route => {
      const input = route.request().postDataJSON();
      if (input.detail !== 'topology') return route.continue();
      if (input.cursor === delayedCursor && continuation) {
        await held;
        return route.fulfill({ json: { ok: true, data: continuation } });
      }
      const response = await route.fetch();
      const body = z.object({ ok: z.literal(true), data: contextSchema }).parse(await response.json());
      const topology = body.data.topology;
      if (!topology) throw new Error('Expected the fixture topology');
      continuation = { ...body.data, topology: {
        canvases: [], pages: [], artboards: topology.artboards.filter(({ value }) => value.id === pendingId),
      }, nextCursor: undefined };
      return route.fulfill({ json: { ok: true, data: { ...body.data, nextCursor: delayedCursor, topology: {
        ...topology, artboards: topology.artboards.filter(({ value }) => value.id !== pendingId),
      } } } });
    });
    try {
      const visited = page.waitForResponse(response => response.url().endsWith('/design_touch_recent') && response.ok());
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${firstId}`);
      await requested;
      await expect(board(page, firstId)).toHaveClass(/\bactive\b/);
      if (action === 'returning Home') {
        await visited;
        await page.locator('.brand-home').click();
        await expect(page.locator('.recent-card-title')).toHaveText(['Landing']);
        return;
      }
      await visited;
      if (action === 'preview transition') {
        await followDetailsLink(page);
        await expectCentered(page, explicitId);
      } else {
        await expectCentered(page, firstId);
        const scene = page.locator('.canvas-space');
        const before = await scene.evaluate(node => getComputedStyle(node).transform);
        await page.locator('.canvas-breadcrumb-trigger').click();
        await page.getByTestId('canvas-nav-panel').getByRole('button', { name: 'Details', exact: true }).click();
        await expect(board(page, explicitId)).toHaveClass(/\bactive\b/);
        await expect(scene).toHaveCSS('transform', before);
      }
      release();
      await expect(board(page, pendingId)).toHaveCount(1);
      const targetId = action === 'page navigation' ? pendingId : explicitId;
      await expectCentered(page, targetId, action === 'page navigation');
      await expect.poll(() => new URL(page.url()).searchParams.get('artboardId')).toBe(targetId);
    } finally { release(); await page.unrouteAll({ behavior: 'wait' }); }
  });
}
