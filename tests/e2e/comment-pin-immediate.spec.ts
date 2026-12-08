import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { artboardSchema } from '../../src/contracts/project.js';
import { fakeOrca } from '../fixtures/orca.js';
import { beta } from '../fixtures/t3code.js';
import { commentTargetPoint } from '../ui/comment-target.js';
import { canvasUrl, chooseT3, desktopBoard, openPencilComposer, requireT3, selectCommentDelivery } from './agent-delivery-steps.js';
import { threadSchema } from './comments.js';
import { expect } from './fixture.js';
import { test } from './comment-browser-test.js';
import { applySchema, contextSchema } from './schemas.js';

const savedComment = z.object({ data: threadSchema });
const createEndpoint = '**/api/operations/design_create_comment';
const commentsEndpoint = '**/api/operations/design_list_comments';
const orca = fakeOrca();
const otherBoard = 'artboard-landing-mobile';

test.use({
  userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(orca.run); },
  t3Enabled: true,
});
test.beforeEach(({ design }) => {
  Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: design.controlOrigin, active: true, agentOpen: true, sent: [] });
});

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected visible element bounds');
  return box;
}

async function pick(page: Page, target: Locator, xRatio = 0.5, yRatio = 0.5) {
  await expect(target).toBeVisible();
  const point = await commentTargetPoint(target, xRatio, yRatio);
  await expect.poll(() => page.evaluate(({ x, y }) =>
    document.elementFromPoint(x, y)?.matches('[data-comment-pick]'), point)).toBe(true);
  await page.mouse.click(point.x, point.y);
  return point;
}

async function holdRequests(page: Page, endpoint: string) {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route(endpoint, async route => { await hold; await route.continue(); });
  return release;
}

async function expectPinAt(page: Page, id: string, point: { x: number; y: number }, preview: Locator) {
  const pin = page.locator(`.comment-pin[data-thread-id="${id}"]`);
  await expect(pin).toBeVisible({ timeout: 2_000 });
  await expect(pin).toBeInViewport({ ratio: 1 });
  const pinBox = await bounds(pin);
  const board = await bounds(preview);
  const workspace = await bounds(page.locator('.workspace'));
  expect(pinBox.width).toBeGreaterThan(0);
  expect(pinBox.height).toBeGreaterThan(0);
  expect(pinBox.x).toBeGreaterThanOrEqual(Math.max(board.x, workspace.x));
  expect(pinBox.y).toBeGreaterThanOrEqual(Math.max(board.y, workspace.y));
  expect(pinBox.x + pinBox.width).toBeLessThanOrEqual(Math.min(board.x + board.width, workspace.x + workspace.width));
  expect(pinBox.y + pinBox.height).toBeLessThanOrEqual(Math.min(board.y + board.height, workspace.y + workspace.height));
  // The bottom-left tip of the bubble is inset by 6px horizontally and 4px vertically.
  expect(Math.abs(pinBox.x + 6 - point.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(pinBox.y + pinBox.height - 4 - point.y)).toBeLessThanOrEqual(2);
  const paint = await pin.evaluate(element => {
    const box = element.getBoundingClientRect();
    let opacity = 1;
    for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
      opacity *= Number(getComputedStyle(ancestor).opacity);
    }
    return { opacity, hit: document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === element };
  });
  expect(paint.opacity).toBeGreaterThan(0);
  expect(paint.hit).toBe(true);
}

test('each delivery mode opens the saved thread beside its pin at a fixed camera', async ({ design, page }) => {
  const initialList = page.waitForResponse(commentsEndpoint);
  await page.goto(canvasUrl(design));
  expect((await initialList).ok()).toBe(true);
  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] iframe`);
  const heading = preview.contentFrame().locator('[data-design-id="hero-title"]');
  const tool = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  const composer = page.getByRole('region', { name: 'Новый комментарий' });
  const threadCard = page.getByRole('region', { name: 'Обсуждение комментария' });
  const canvas = page.locator('.canvas-space');
  const zoom = page.getByRole('button', { name: 'Масштаб', exact: true });
  await expect(heading).toBeVisible();
  await zoom.click();
  await page.getByRole('button', { name: '45%', exact: true }).click();
  await expect(zoom).toHaveText('45%');
  await tool.click();
  await pick(page, heading, 0.38, 0.22);
  await composer.getByRole('button', { name: 'Закрыть комментарий', exact: true }).click();
  await expect(composer).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.comment-pin')).toHaveCount(0);

  const transform = await canvas.evaluate(element => getComputedStyle(element).transform);
  for (const [mode, status, x, y] of [
    ['Сохранить', '', 0.24, 0.31], ['В пул', 'В пуле', 0.67, 0.35],
    ['Отправить', 'Отправлено', 0.25, 0.8], ['В очередь', 'В очереди · T3 Code', 0.70, 0.87],
  ] as const) {
    const point = await pick(page, heading, x, y);
    if (mode === 'В очередь') {
      await selectCommentDelivery(page, composer, 'Отправить');
      await chooseT3(page, composer, beta);
    }
    await selectCommentDelivery(page, composer, mode);
    await composer.getByRole('textbox').fill(`Comment: ${mode}`);
    const created = page.waitForResponse(createEndpoint);
    await composer.getByRole('button', { name: mode, exact: true }).click();
    const response = await created;
    expect(response.ok()).toBe(true);
    const { data } = savedComment.parse(await response.json());
    await expect(composer).toHaveCount(0);
    await expectPinAt(page, data.id, point, preview);
    await expect(threadCard).toHaveAttribute('data-thread-id', data.id);
    await expect(threadCard.getByRole('textbox', { name: 'Ответ в обсуждении' })).toBeFocused();
    await expect(threadCard.getByText(`Comment: ${mode}`, { exact: true })).toBeVisible();
    if (status) await expect(threadCard.locator('.thread-primary-message').getByText(new RegExp(`^${status}`, 'u'))).toBeVisible();
    await expect(canvas).toHaveCSS('transform', transform);
    await threadCard.getByRole('button', { name: 'Закрыть комментарий', exact: true }).click();
  }
  await expect(page.locator('.comment-pin[data-thread-id]')).toHaveCount(4);
  await expect.poll(() => orca.state.sent).toHaveLength(1);
  await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([beta]);
});

test('a pin appears before the discussion refresh when an unrelated edit retains the preview', async ({ design, page }) => {
  const initialList = page.waitForResponse(commentsEndpoint);
  await page.goto(canvasUrl(design));
  expect((await initialList).ok()).toBe(true);
  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] iframe`);
  const heading = preview.contentFrame().locator('[data-design-id="hero-title"]');
  await expect(heading).toBeVisible();
  const source = await preview.getAttribute('src');
  if (!source) throw new Error('Missing preview source');
  const newName = 'Renamed mobile board';
  const next = await design.client.operation('design_set_artboard_appearance', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, artboardId: otherBoard, name: newName,
  }, applySchema);
  await expect(page.locator(`article[data-artboard-id="${otherBoard}"] .frame-title`)).toHaveText(newName);
  await expect(preview).toHaveAttribute('src', source);

  const canvas = page.locator('.canvas-space');
  const transform = await canvas.evaluate(element => getComputedStyle(element).transform);
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const point = await pick(page, heading);
  const composer = page.getByRole('region', { name: 'Новый комментарий' });
  await selectCommentDelivery(page, composer, 'Сохранить');
  await composer.getByRole('textbox').fill('Review the unchanged preview');
  // Keep the real save and event stream, but do not let a follow-up read supply the pin.
  const release = await holdRequests(page, commentsEndpoint);
  try {
    const created = page.waitForResponse(createEndpoint);
    await composer.getByRole('button', { name: 'Сохранить', exact: true }).click();
    const response = await created;
    expect(response.ok()).toBe(true);
    const { data } = savedComment.parse(await response.json());
    expect(data.observed.contentRevision).toBe(design.contentRevision);
    expect(data.observed.contentRevision).not.toBe(next.contentRevision);
    await expect(composer).toHaveCount(0);
    await expectPinAt(page, data.id, point, preview);
    await expect(page.locator('.canvas-thread-popup')).toHaveAttribute('data-thread-id', data.id);
    await expect(preview).toHaveAttribute('src', source);
    await expect(canvas).toHaveCSS('transform', transform);
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('the saved drawing pin replaces the pending pin before the discussion refresh', async ({ design, page }) => {
  const initialList = page.waitForResponse(commentsEndpoint);
  await page.goto(canvasUrl(design));
  expect((await initialList).ok()).toBe(true);
  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] iframe`);
  await expect(preview.contentFrame().locator('[data-design-id="hero-title"]')).toBeVisible();
  const source = await preview.getAttribute('src');
  const newName = 'Renamed before the sketch';
  const next = await design.client.operation('design_set_artboard_appearance', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, artboardId: otherBoard, name: newName,
  }, applySchema);
  await expect(page.locator(`article[data-artboard-id="${otherBoard}"] .frame-title`)).toHaveText(newName);
  await expect(preview).toHaveAttribute('src', source ?? '');

  const composer = await openPencilComposer(page);
  await selectCommentDelivery(page, composer, 'Сохранить');
  await composer.getByRole('textbox').fill('Review the sketch on the retained preview');
  await expect(composer.getByAltText('drawing.png')).toBeVisible();
  await expect(composer.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  const canvas = page.locator('.canvas-space');
  const transform = await canvas.evaluate(element => getComputedStyle(element).transform);
  const releaseList = await holdRequests(page, commentsEndpoint);
  const releaseSave = await holdRequests(page, createEndpoint);
  try {
    const created = page.waitForResponse(createEndpoint);
    await composer.getByRole('textbox').press('Enter');
    const pending = page.locator('.comment-pin.pending');
    await expect(pending).toBeVisible();
    const pendingBox = await bounds(pending);
    releaseSave();
    const response = await created;
    expect(response.ok()).toBe(true);
    const { data } = savedComment.parse(await response.json());
    expect(data.observed.contentRevision).toBe(design.contentRevision);
    expect(data.observed.contentRevision).not.toBe(next.contentRevision);
    expect(data.drawingGeometry?.layers[0]?.strokes).toHaveLength(1);
    await expect(pending).toHaveCount(0);
    await expectPinAt(page, data.id, { x: pendingBox.x + 6, y: pendingBox.y + pendingBox.height - 4 }, preview);
    const card = page.locator('.canvas-thread-popup');
    await expect(card).toHaveAttribute('data-thread-id', data.id);
    await expect(card.getByAltText('drawing.png')).toBeVisible();
    await expect(canvas).toHaveCSS('transform', transform);
  } finally {
    releaseSave();
    releaseList();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('the first pin on a blank artboard survives a revision change while its save is in flight', async ({ design, page }) => {
  const { workingCopyId, contentRevision } = design;
  const context = await design.client.operation('design_get_context', { workingCopyId, detail: 'topology' },
    contextSchema.extend({ topology: z.object({ artboards: z.array(z.object({ value: artboardSchema })) }) }));
  const landing = context.topology.artboards.find(({ value }) => value.id === desktopBoard)?.value;
  if (!landing) throw new Error('Missing landing artboard');
  const blank = await design.client.operation('design_create_artboard', {
    workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(), pageId: landing.pageId,
    name: 'Blank comment board', mode: 'empty_sketch', preset: 'modal',
    placement: { mode: 'exact', x: landing.position.x - 730, y: landing.position.y, avoidOverlap: false },
  }, applySchema.extend({ artboardId: z.string() }));
  const initialList = page.waitForResponse(commentsEndpoint);
  await page.goto(canvasUrl(design, blank.artboardId));
  expect((await initialList).ok()).toBe(true);
  const preview = page.locator(`article[data-artboard-id="${blank.artboardId}"] iframe`);
  await expect(preview).toBeVisible();
  const zoom = page.getByRole('button', { name: 'Масштаб', exact: true });
  await zoom.click();
  await page.getByRole('button', { name: '100%', exact: true }).click();
  await expect(zoom).toHaveText('100%');
  const canvas = page.locator('.canvas-space');
  const transform = await canvas.evaluate(element => getComputedStyle(element).transform);
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const point = await pick(page, preview);
  const composer = page.getByRole('region', { name: 'Новый комментарий' });
  await selectCommentDelivery(page, composer, 'Сохранить');
  await composer.getByRole('textbox').fill('First comment on the blank board');
  await expect(page.locator('.comment-pin')).toHaveCount(0);
  const releaseList = await holdRequests(page, commentsEndpoint);
  const releaseSave = await holdRequests(page, createEndpoint);
  try {
    const created = page.waitForResponse(createEndpoint);
    await composer.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(composer).toBeVisible();
    const pending = page.getByRole('status', { name: 'Сохранение комментария' });
    await expect(pending).toBeVisible();
    const newName = 'Rename while comment is saving';
    await design.client.operation('design_set_artboard_appearance', {
      workingCopyId, expectedRevision: blank.contentRevision, artboardId: otherBoard, name: newName,
    }, applySchema);
    await expect(page.locator(`article[data-artboard-id="${otherBoard}"] .frame-title`)).toHaveText(newName);
    releaseSave();
    const response = await created;
    expect(response.ok()).toBe(true);
    const { data } = savedComment.parse(await response.json());
    expect(data.target).toMatchObject({ artboardId: blank.artboardId, kind: 'region' });
    expect(data.observed.contentRevision).toBe(blank.contentRevision);
    await expect(pending).toHaveCount(0);
    await expectPinAt(page, data.id, point, preview);
    await expect(canvas).toHaveCSS('transform', transform);
  } finally {
    releaseSave();
    releaseList();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
