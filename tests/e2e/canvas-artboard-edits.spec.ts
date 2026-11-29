import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { artboardSchema } from '../../src/contracts/project.js';
import { test, expect, type DesignScenario } from './fixture.js';
import { applySchema, contextSchema } from './schemas.js';
import { expectHeaderShadowAboveContent } from './chrome-shadows.js';

const desktop = 'artboard-landing-desktop';
const artboard = (page: Page, id: string) => page.locator(`article[data-artboard-id="${id}"]`);
const canvas = (page: Page) => page.locator('.canvas-space');
const transform = (page: Page) => canvas(page).evaluate(el => (el as HTMLElement).style.transform);
const context = contextSchema.extend({ topology: z.object({
  artboards: z.array(z.object({ value: artboardSchema })),
}) });
const center = (page: Page) => page.locator('.workspace').evaluate(el => {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
});
async function openArtboard(page: Page, design: DesignScenario, id = desktop) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${id}`);
  await expect(artboard(page, id)).toHaveClass(/\bactive\b/);
  await expect(artboard(page, id).locator('iframe')).toBeVisible();
}
async function savedBoard(design: DesignScenario, id: string) {
  const result = await design.client.operation('design_get_context', {
    workingCopyId: design.workingCopyId, detail: 'topology',
  }, context);
  return result.topology.artboards.find(entry => entry.value.id === id)?.value;
}

test('dragging empty header padding moves the artboard while action buttons still click', async ({ page, design }) => {
  await openArtboard(page, design);
  const frame = artboard(page, desktop);
  const header = frame.locator('.artboard-label');
  await expect(header).toHaveCSS('cursor', 'move');
  const box = await header.boundingBox();
  if (!box) throw new Error('Missing artboard header');
  const origin = { x: box.x + box.width * 0.55, y: box.y + box.height - 3 };
  expect(await header.evaluate((element, point) => document.elementFromPoint(point.x, point.y) === element, origin)).toBe(true);
  const before = await savedBoard(design, desktop);
  const saved = page.waitForResponse('**/api/operations/design_set_artboard_appearance');
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  await page.mouse.move(origin.x + 112, origin.y + 54, { steps: 6 });
  await page.mouse.up();
  expect((await saved).ok()).toBe(true);
  expect((await savedBoard(design, desktop))?.position).not.toEqual(before?.position);
  await frame.locator('.artboard-approval-chip').click();
  await expect(page.getByRole('dialog', { name: 'Статус одобрения макета' })).toBeVisible();
});

test('both editor themes keep the header shadow above an overlapping artboard and lift the floating controls', async ({ page, design }) => {
  await openArtboard(page, design);
  const frame = artboard(page, desktop);
  const paper = frame.locator('.artboard-paper');
  const board = await paper.boundingBox();
  const header = await page.locator('.app-header').boundingBox();
  if (!board || !header) throw new Error('Missing canvas test bounds');
  const edge = header.y + header.height;
  await page.locator('.workspace').dispatchEvent('wheel', { deltaY: board.y - edge + 30 });
  await expect.poll(async () => (await paper.boundingBox())?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(edge);
  const x = Math.round(board.x + board.width / 2 - 24);
  const canvasLayer = await page.addStyleTag({ content: '.canvas-space { z-index: 60; } .artboard-paper { background: #edeae5; }' });
  for (const theme of ['dark', 'light']) {
    await page.locator('html').evaluate((root, value) => { root.dataset.theme = value; }, theme);
    await expectHeaderShadowAboveContent(page, '.app-header', x);
  }
  await canvasLayer.evaluate(style => { style.parentNode?.removeChild(style); });
  for (const selector of ['.canvas-breadcrumb-trigger', '.zoom-control', '.editor-toolbar']) {
    await expect(page.locator(selector)).not.toHaveCSS('box-shadow', 'none');
  }
  await page.getByRole('button', { name: 'Холст и страница' }).click();
  await expect(page.locator('.canvas-nav-panel')).not.toHaveCSS('box-shadow', 'none');
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Ревью макетов' })).not.toHaveCSS('box-shadow', 'none');
  await page.getByRole('button', { name: 'Все комментарии' }).click();
  await expect(page.locator('.discussions-panel')).not.toHaveCSS('box-shadow', 'none');
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  await expect(page.getByTestId('minimal-inspector')).not.toHaveCSS('box-shadow', 'none');
});

test('empty artboard appears and is selected before POST finishes, preserving camera and other previews', async ({ page, design }, testInfo) => {
  await openArtboard(page, design);
  const preview = artboard(page, desktop).locator('iframe');
  const previewSrc = await preview.getAttribute('src');
  const point = await center(page);
  const camera = await transform(page);
  let finish = () => {};
  const hold = new Promise<void>(resolve => { finish = resolve; });
  await page.route('**/api/operations/design_create_artboard', async route => {
    await hold;
    await route.continue();
  });
  try {
    await page.getByTestId('tool-add-artboard').click();
    await page.mouse.move(point.x, point.y);
    await page.evaluate(() => {
      document.addEventListener('pointerdown', () => {
        const start = performance.now();
        const watch = new MutationObserver(() => {
          if (!document.querySelector('article.artboard.active:not([data-artboard-id="artboard-landing-desktop"])')) return;
          document.body.dataset.placementMs = (performance.now() - start).toFixed(1);
          watch.disconnect();
        });
        watch.observe(document.querySelector('.canvas-space')!, { subtree: true, childList: true, attributes: true });
      }, { once: true, capture: true });
    });
    await page.mouse.down();
    await page.mouse.up();
    const pending = page.locator('article.artboard.active');
    await expect(pending).toContainText('Новый макет');
    await expect(pending.locator('iframe')).toHaveCount(0);
    expect(await transform(page)).toBe(camera);
    const duration = await page.locator('body').getAttribute('data-placement-ms');
    expect(duration).toMatch(/^\d+(?:\.\d+)?$/);
    expect(Number(duration)).toBeLessThan(50);
    console.log(`Optimistic canvas placement: ${duration} ms`);
    await testInfo.attach('placement-latency', { body: `${duration} ms`, contentType: 'text/plain' });
    const id = await pending.getAttribute('data-artboard-id');
    if (!id) throw new Error('Pending frame has no ID');
    const response = page.waitForResponse('**/api/operations/design_create_artboard');
    finish();
    expect((await response).ok()).toBe(true);
    await expect(artboard(page, id).locator('iframe')).toBeVisible();
    expect(await preview.getAttribute('src')).toBe(previewSrc);
    expect(await transform(page)).toBe(camera);
  } finally { finish(); }
});

test('a failed optimistic create removes only the draft frame and reports the error', async ({ page, design }) => {
  await openArtboard(page, design);
  const point = await center(page);
  await page.route('**/api/operations/design_create_artboard', route => route.fulfill({
    status: 409, json: { ok: false, error: { code: 'source_conflict', message: 'Placement fixture failure' } },
  }));
  const original = await page.locator('.artboard').count();
  await page.getByTestId('tool-add-artboard').click();
  await page.mouse.click(point.x, point.y);
  await expect(page.getByRole('status').filter({ hasText: 'Placement fixture failure' })).toBeVisible();
  await expect(page.locator('.artboard')).toHaveCount(original);
  await expect(artboard(page, desktop)).toHaveClass(/\bactive\b/);
});

test('Delete and context menu preserve an emptied second page and camera, and canvas undo survives reload', async ({ page, design }) => {
  const workingCopyId = design.workingCopyId;
  const second = await design.client.operation('design_mutate_topology', {
    workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, kind: 'create',
    entity: 'page', parentId: 'canvas-landing', value: { name: 'Second canvas page' },
  }, applySchema);
  const topology = await design.client.operation('design_get_context', {
    workingCopyId, detail: 'topology',
  }, contextSchema.extend({ topology: z.object({ pages: z.array(z.object({ value: z.object({ id: z.string(), name: z.string() }) })) }) }));
  const secondId = topology.topology.pages.find(entry => entry.value.name === 'Second canvas page')?.value.id;
  if (!secondId) throw new Error('Second page was not created');
  const create = await design.client.operation('design_create_artboard', {
    workingCopyId, operationId: randomUUID(), expectedRevision: second.contentRevision, pageId: secondId, name: 'Only frame',
    placement: { mode: 'exact', x: 680, y: -150 }, viewport: { width: 470, height: 320 },
    background: { kind: 'solid', color: '#b87a50' },
  }, applySchema.extend({ artboardId: z.string() }));
  const id = create.artboardId;
  const original = await savedBoard(design, id);
  await openArtboard(page, design, id);
  const board = artboard(page, id);
  await page.locator('.workspace').dispatchEvent('wheel', { deltaX: -72, deltaY: -54 });
  const camera = await transform(page);
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.id = 'keyboard-guard';
    input.value = 'abcd';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(0, 0);
  });
  const field = page.locator('#keyboard-guard');
  await page.keyboard.press('Delete');
  await expect(field).toHaveValue('bcd');
  await page.keyboard.press('Control+z');
  await expect(field).toHaveValue('abcd');
  await expect(board).toHaveClass(/\bactive\b/);
  await field.evaluate(el => el.remove());
  await board.locator('.frame-title').focus();
  let result = page.waitForResponse('**/api/operations/design_delete_artboard');
  await page.keyboard.press('Delete');
  await expect(board).toHaveCount(0);
  expect((await result).ok()).toBe(true);
  await expect(page.locator('.artboard.active')).toHaveCount(0);
  expect(await transform(page)).toBe(camera);
  await expect.poll(() => new URL(page.url()).searchParams.get('pageId')).toBe(secondId);
  let restoration = page.waitForResponse('**/api/operations/design_restore_artboard');
  await page.keyboard.press('Control+z');
  expect((await restoration).ok()).toBe(true);
  await expect(board).toHaveClass(/\bactive\b/);
  expect(await transform(page)).toBe(camera);
  await page.reload();
  await expect(board).toHaveClass(/\bactive\b/);
  expect(await savedBoard(design, id)).toEqual(original);
  const reloadedCamera = await transform(page);
  await board.locator('.frame-title').click({ button: 'right' });
  result = page.waitForResponse('**/api/operations/design_delete_artboard');
  await page.getByRole('menuitem', { name: 'Удалить макет' }).click();
  expect((await result).ok()).toBe(true);
  await expect(board).toHaveCount(0);
  await expect(page.locator('.artboard.active')).toHaveCount(0);
  expect(await transform(page)).toBe(reloadedCamera);
  await expect.poll(() => new URL(page.url()).searchParams.get('pageId')).toBe(secondId);
  restoration = page.waitForResponse('**/api/operations/design_restore_artboard');
  await page.keyboard.press('Meta+z');
  expect((await restoration).ok()).toBe(true);
});

test('Move drags through the iframe overlay and Ctrl+Z persists original coordinates', async ({ page, design }) => {
  await openArtboard(page, design);
  const original = (await savedBoard(design, desktop))?.position;
  await page.keyboard.press('m');
  const toggle = page.getByRole('button', { name: 'Перемещение макетов' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const frame = artboard(page, desktop);
  const overlay = frame.locator('.artboard-move-overlay');
  await expect(page.locator('.workspace')).toHaveCSS('cursor', 'move');
  await expect(overlay).toHaveCSS('cursor', 'move');
  const box = await overlay.boundingBox();
  if (!box) throw new Error('The Move overlay is missing');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 118, y + 73, { steps: 6 });
  await expect(overlay).toHaveCSS('cursor', 'move');
  const changed = page.waitForResponse('**/api/operations/design_set_artboard_appearance');
  await page.mouse.up();
  expect((await changed).ok()).toBe(true);
  const moved = (await savedBoard(design, desktop))?.position;
  expect(moved).not.toEqual(original);
  const undone = page.waitForResponse('**/api/operations/design_set_artboard_appearance');
  await page.keyboard.press('Control+z');
  expect((await undone).ok()).toBe(true);
  await page.reload();
  await expect(frame).toHaveClass(/\bactive\b/);
  expect((await savedBoard(design, desktop))?.position).toEqual(original);
});

test('grid follows wheel pan and zoom and its dots share the controls contrast in both themes', async ({ page, design }) => {
  await openArtboard(page, design);
  const workspace = page.locator('.workspace');
  const toggle = page.getByTestId('toggle-dot-grid');
  const settings = page.getByRole('button', { name: 'Свойства', exact: true });
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(toggle.locator('svg')).toHaveAttribute('stroke-width', '3');
    const activeBackground = await toggle.evaluate(el => getComputedStyle(el).backgroundColor);
    await toggle.click();
    await page.mouse.move(1, 1);
    const controlColor = await settings.evaluate(el => getComputedStyle(el).color);
    await expect(toggle).toHaveCSS('color', controlColor);
    await expect(toggle).not.toHaveCSS('background-color', activeBackground);
    await toggle.click();
  }
  const position = await workspace.evaluate(el => getComputedStyle(el).backgroundPosition);
  await workspace.dispatchEvent('wheel', { deltaX: 44, deltaY: 71 });
  await expect.poll(() => workspace.evaluate(el => getComputedStyle(el).backgroundPosition)).not.toBe(position);
  const size = await workspace.evaluate(el => getComputedStyle(el).backgroundSize);
  await workspace.dispatchEvent('wheel', { deltaY: 150, ctrlKey: true, clientX: 700, clientY: 400 });
  await expect.poll(() => workspace.evaluate(el => getComputedStyle(el).backgroundSize)).not.toBe(size);
});

test('a delayed Move response preserves the newer rename and the next Move uses its revision', async ({ page, design }) => {
  await openArtboard(page, design);
  await page.keyboard.press('m');
  const selected = artboard(page, desktop), overlay = selected.locator('.artboard-move-overlay');
  const endpoint = '**/api/operations/design_set_artboard_appearance';
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  let responseReady = () => {};
  const firstWritten = new Promise<void>(resolve => { responseReady = resolve; });
  await page.route(endpoint, async route => {
    const response = await route.fetch();
    responseReady();
    await hold;
    await route.fulfill({ response });
  }, { times: 1 });
  const drag = async () => {
    const box = await overlay.boundingBox();
    if (!box) throw new Error('Move overlay not ready');
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 39, y + 29, { steps: 3 });
    await page.mouse.up();
  };
  try {
    const firstResponse = page.waitForResponse(endpoint);
    await drag();
    await firstWritten;
    const revision = (await design.workspace.revision(design.workingCopyId)).contentRevision;
    const name = 'Renamed after the move';
    await design.client.operation('design_set_artboard_appearance', { workingCopyId: design.workingCopyId,
      artboardId: desktop, operationId: randomUUID(), expectedRevision: revision, name }, applySchema);
    await expect(selected.locator('.frame-title')).toContainText(name);
    release();
    expect((await firstResponse).ok()).toBe(true);
    await expect(selected.locator('.frame-title')).toContainText(name);
    const secondResponse = page.waitForResponse(endpoint);
    await drag();
    expect((await secondResponse).ok()).toBe(true);
    expect((await savedBoard(design, desktop))?.name).toBe(name);
  } finally { release(); }
});


test('Delete and Ctrl+Z work with a hover tooltip and reattach a standalone entrypoint', async ({ page, design }) => {
  const descriptor = path.join(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const board = artboardSchema.parse(JSON.parse(await readFile(descriptor, 'utf8')));
  const standalone = 'standalone-preview.html';
  await writeFile(path.join(design.projectRoot, standalone), '<!doctype html><h1>Standalone fixture</h1>');
  await writeFile(descriptor, JSON.stringify({ ...board, entrypoint: { kind: 'html', path: standalone } }));
  await openArtboard(page, design);
  const frame = artboard(page, desktop);
  await expect(frame.frameLocator('iframe').getByRole('heading', { name: 'Standalone fixture' })).toBeVisible();
  await frame.locator('.frame-title').focus();
  const tool = page.getByRole('button', { name: 'Перемещение макетов' });
  const tooltip = page.getByRole('tooltip').filter({ hasText: 'Перемещение макетов' });
  await tool.hover();
  await expect(tooltip).toBeVisible();
  const deleted = page.waitForResponse('**/api/operations/design_delete_artboard');
  await page.keyboard.press('Delete');
  expect((await deleted).ok()).toBe(true);
  const detached = await design.workspace.revision(design.workingCopyId);
  expect(detached.files.find(file => file.path === standalone)).toBeUndefined();
  await expect(tooltip).toBeVisible();
  const restored = page.waitForResponse('**/api/operations/design_restore_artboard');
  await page.keyboard.press('Control+z');
  expect((await restored).ok()).toBe(true);
  await expect(frame.frameLocator('iframe').getByRole('heading', { name: 'Standalone fixture' })).toBeVisible();
});
