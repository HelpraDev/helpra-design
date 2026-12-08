import { commentTargetPoint } from '../ui/comment-target.js';
import type { Locator } from '@playwright/test';
import { commentsSchema, createComment } from './comments.js';
import { test, expect } from './fixture.js';

const artboardId = 'artboard-landing-desktop';
type Point = { x: number; y: number };

async function artboardPoint(frame: Locator, point: Point): Promise<Point> {
  const preview = frame.locator('iframe');
  const box = await preview.boundingBox();
  if (!box) throw new Error('Missing preview bounds');
  const scale = box.width / Number(await preview.getAttribute('width'));
  return { x: (point.x - box.x) / scale, y: (point.y - box.y) / scale };
}

async function pinPoint(frame: Locator, pin: Locator): Promise<Point> {
  const point = await pin.evaluate((element) => {
    if (!(element instanceof HTMLElement)) throw new Error('Missing comment pin');
    const layer = element.offsetParent?.getBoundingClientRect();
    if (!layer) throw new Error('Missing comment layer');
    return {
      x: layer.left + Number.parseFloat(element.style.left),
      y: layer.top + Number.parseFloat(element.style.top),
    };
  });
  return artboardPoint(frame, point);
}

test('two off-center comments on one element keep distinct click positions across reload', async ({ design, page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  const heading = frame.frameLocator('iframe').locator('[data-design-id="hero-title"]');
  const toggle = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  const draft = page.getByRole('region', { name: 'Новый комментарий' });
  const textbox = draft.getByRole('textbox', { name: 'Текст комментария' });
  await expect(heading).toBeVisible();
  const zoom = page.getByRole('button', { name: 'Масштаб', exact: true });
  await zoom.click();
  await page.getByRole('button', { name: '45%', exact: true }).click();
  await expect(zoom).toHaveText('45%');
  await page.keyboard.press('c');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const clicked = new Map<string, Point>();
  for (const [xRatio, yRatio] of [[0.24, 0.31], [0.67, 0.73]] as const) {
    const point = await commentTargetPoint(heading, xRatio, yRatio);
    const body = `Pinned at ${xRatio}`;
    clicked.set(body, await artboardPoint(frame, point));
    await page.mouse.click(point.x, point.y);
    await expect(textbox).toBeFocused();
    await textbox.fill(body);
    const created = page.waitForResponse('**/api/operations/design_create_comment');
    await draft.getByRole('button', { name: 'Добавить комментарий' }).click();
    expect((await created).ok()).toBe(true);
    await expect(draft).toHaveCount(0);
    const card = page.getByRole('region', { name: 'Обсуждение комментария' });
    await expect(card.getByText(body)).toBeVisible();
    await card.getByRole('button', { name: 'Закрыть комментарий', exact: true }).click();
  }
  await expect(page.getByRole('status', { name: 'Сохранение комментария' })).toHaveCount(0);
  const { threads } = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  expect(threads).toHaveLength(2);
  const pin = (id: string) => page.locator(`.comment-pin[data-thread-id="${id}"]`);
  const beforeReload = new Map<string, Point>();
  for (const { thread } of threads) {
    expect(thread.target).toMatchObject({ kind: 'node', nodeId: 'hero-title' });
    await expect(pin(thread.id)).toBeVisible();
    beforeReload.set(thread.id, await pinPoint(frame, pin(thread.id)));
  }

  await page.reload();
  await expect(heading).toBeVisible();
  if (await toggle.getAttribute('aria-pressed') === 'false') await toggle.click();
  for (const { thread } of threads) {
    const click = clicked.get(thread.messages[0]?.body ?? '');
    const before = beforeReload.get(thread.id);
    if (!before || !click) throw new Error('Missing measured pin or click');
    await expect(pin(thread.id)).toBeVisible();
    const after = await pinPoint(frame, pin(thread.id));
    expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThanOrEqual(2);
    expect(Math.hypot(after.x - click.x, after.y - click.y)).toBeLessThanOrEqual(2);
  }
  expect(errors).toEqual([]);
});

test('the first click on an inactive artboard keeps its exact position across reload', async ({ design, page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const mobileId = 'artboard-landing-mobile';
  const frame = page.locator(`article[data-artboard-id="${mobileId}"]`);
  const desktop = page.locator(`article[data-artboard-id="${artboardId}"]`);
  const heading = frame.frameLocator('iframe').locator('[data-design-id="hero-title"]');
  const toggle = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  const zoom = page.getByRole('button', { name: 'Масштаб', exact: true });
  await expect(desktop).toHaveClass(/\bactive\b/);
  await zoom.click();
  await page.getByRole('button', { name: '25%', exact: true }).click();
  await expect(heading).toBeVisible();
  await toggle.click();
  await expect(frame).not.toHaveClass(/\bactive\b/);
  const click = await commentTargetPoint(heading, 0.35, 0.73);
  const expected = await artboardPoint(frame, click);
  await page.mouse.click(click.x, click.y);
  await expect(frame).toHaveClass(/\bactive\b/);
  const draft = page.getByRole('region', { name: 'Новый комментарий' });
  await draft.getByRole('textbox', { name: 'Текст комментария' }).fill('First mobile click');
  const created = page.waitForResponse('**/api/operations/design_create_comment');
  await draft.getByRole('button', { name: 'Добавить комментарий' }).click();
  expect((await created).ok()).toBe(true);
  await expect(draft).toHaveCount(0);
  await expect(page.getByRole('status', { name: 'Сохранение комментария' })).toHaveCount(0);
  const saved = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  const thread = saved.threads[0]?.thread;
  expect(thread?.target).toMatchObject({ kind: 'node', artboardId: mobileId, nodeId: 'hero-title' });
  const marker = page.locator(`.comment-pin[data-thread-id="${thread?.id}"]`);
  await expect(marker).toBeVisible();
  const before = await pinPoint(frame, marker);

  await page.reload();
  await expect(heading).toBeVisible();
  if (await toggle.getAttribute('aria-pressed') === 'false') await toggle.click();
  await expect(marker).toBeVisible();
  const after = await pinPoint(frame, marker);
  expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThanOrEqual(2);
  expect(Math.hypot(after.x - expected.x, after.y - expected.y)).toBeLessThanOrEqual(2);
  expect(errors).toEqual([]);
});

test('opening a legacy discussion reveals its offscreen node before centering', async ({ design, page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const thread = await createComment(design, artboardId, 'footer-primary');
  expect(thread.target.hints?.relativePoint).toBeUndefined();
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  const footerButton = frame.frameLocator('iframe').locator('[data-design-id="footer-primary"]');
  const initial = await footerButton.evaluate((element) => ({
    scroll: window.scrollY, top: element.getBoundingClientRect().top, height: innerHeight,
  }));
  expect(initial.scroll).toBe(0);
  expect(initial.top).toBeGreaterThan(initial.height);
  await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
  const discussions = page.getByTestId('discussions-panel');
  await discussions.locator(`[data-thread-id="${thread.id}"] .discussion-row-body`).click();
  const marker = page.locator(`.comment-pin.selected[data-thread-id="${thread.id}"]`);
  await expect(marker).toBeVisible();
  expect(await footerButton.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect.poll(async () => {
    const markerBox = await marker.boundingBox();
    const drawerBox = await discussions.boundingBox();
    const workspaceBox = await page.locator('.workspace').boundingBox();
    if (!markerBox || !drawerBox || !workspaceBox) return Infinity;
    const usableCenterX = (workspaceBox.x + 40 + drawerBox.x - 12) / 2;
    return Math.abs(markerBox.x + markerBox.width / 2 - usableCenterX);
  }).toBeLessThan(16);
  expect(errors).toEqual([]);
});

test('a scrolled background pin is brought into view and a Pencil drawing stays fixed to the frame', async ({ design, page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  const preview = frame.locator('iframe');
  const body = frame.frameLocator('iframe').locator('body');
  const toggle = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  const draft = page.getByRole('region', { name: 'Новый комментарий' });
  const discussions = page.getByTestId('discussions-panel');
  await expect(body).toBeVisible();
  await expect(frame.locator('.preview-loading')).toHaveCount(0);
  await toggle.click();

  const scroll = await body.evaluate(() => {
    scrollTo(0, document.documentElement.scrollHeight);
    return { y: scrollY, height: innerHeight };
  });
  expect(scroll.y).toBeGreaterThan(0);
  const box = await preview.boundingBox();
  if (!box) throw new Error('Missing preview bounds');
  const click = { x: Math.round(box.x + box.width * 0.06), y: Math.round(box.y + box.height * 0.86) };
  const expected = await artboardPoint(frame, click);
  expect(expected.y + scroll.y).toBeGreaterThan(scroll.height);
  await page.mouse.click(click.x, click.y);
  await draft.getByRole('textbox', { name: 'Текст комментария' }).fill('Scrolled background');
  await draft.getByRole('button', { name: 'Добавить комментарий' }).click();
  await expect(draft).toHaveCount(0);

  await page.getByTestId('tool-pencil').click();
  const start = { x: box.x + box.width * 0.18, y: box.y + box.height * 0.45 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 90, start.y + 40, { steps: 8 });
  await page.mouse.up();
  await page.getByTestId('pencil-confirm').click();
  const drawingComposer = page.getByTestId('drawing-composer');
  await drawingComposer.getByLabel('Текст комментария к рисунку').fill('Drawing over scrolled preview');
  await drawingComposer.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(drawingComposer).toHaveCount(0);
  await expect(page.getByRole('status', { name: 'Сохранение…' })).toHaveCount(0);

  const { threads } = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  const background = threads.find(({ thread }) => thread.messages[0]?.body === 'Scrolled background');
  const drawing = threads.find(({ thread }) => thread.drawingGeometry)?.thread;
  if (!background || !drawing?.drawingGeometry) throw new Error('Missing saved background or drawing');
  expect(background.thread.target).toMatchObject({ kind: 'region', rect: { width: 1, height: 1 } });
  expect(background.anchorStatus.status).toBe('exact');
  expect(background.thread.originalCapture?.rect).toEqual(background.thread.target.rect);
  const path = page.locator(`[data-drawing-thread-id="${drawing.id}"] path`);
  const drawingPin = page.locator(`.comment-pin[data-thread-id="${drawing.id}"]`);
  await expect(path).toBeVisible();
  await expect(drawingPin).toBeVisible();
  expect(await body.evaluate(() => window.scrollY)).toBe(scroll.y);
  const beforeDrawingPin = await pinPoint(frame, drawingPin);
  const beforePath = await path.getAttribute('d');

  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(drawing.id);
  await page.reload();
  await expect(body).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(path).toHaveAttribute('d', beforePath ?? '');
  await expect(drawingPin).toBeVisible();
  const afterDrawingPin = await pinPoint(frame, drawingPin);
  expect(Math.hypot(afterDrawingPin.x - beforeDrawingPin.x, afterDrawingPin.y - beforeDrawingPin.y)).toBeLessThanOrEqual(2);
  const savedPin = drawing.drawingGeometry.pin;
  expect(Math.hypot(afterDrawingPin.x - savedPin.x, afterDrawingPin.y - savedPin.y)).toBeLessThanOrEqual(2);

  await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
  const backgroundId = background.thread.id;
  await discussions.locator(`[data-thread-id="${backgroundId}"] .discussion-row-body`).click();
  const marker = page.locator(`.comment-pin.selected[data-thread-id="${backgroundId}"]`);
  await expect(marker).toBeVisible();
  await expect.poll(async () => {
    const actual = await pinPoint(frame, marker);
    const scrollY = await body.evaluate(() => window.scrollY);
    return Math.hypot(actual.x - expected.x, actual.y + scrollY - expected.y - scroll.y);
  }).toBeLessThanOrEqual(2);
  await expect.poll(async () => {
    const markerBox = await marker.boundingBox();
    const drawerBox = await discussions.boundingBox();
    const workspaceBox = await page.locator('.workspace').boundingBox();
    if (!markerBox || !drawerBox || !workspaceBox) return Infinity;
    const usableCenterX = (workspaceBox.x + 40 + drawerBox.x - 12) / 2;
    return Math.abs(markerBox.x + markerBox.width / 2 - usableCenterX);
  }).toBeLessThan(16);
  expect(errors).toEqual([]);
});
test('same-revision polling clears a transient context error after recovery', async ({ design, page }) => {
  const errors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.route(target => target.origin === design.controlOrigin && target.pathname === '/api/events',
    route => route.fulfill({ status: 204 }));
  const commentsResponse = () => page.waitForResponse(response =>
    response.url().endsWith('/api/operations/design_list_comments') && response.ok(),
  );
  const initialComments = commentsResponse();
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await initialComments;
  await expect(page.locator('article.artboard.active')).toBeVisible();

  const operation = '**/api/operations/design_get_context';
  const message = 'Transient context failure';
  await page.route(operation, route => route.fulfill({
    json: { ok: false, error: { code: 'service_unavailable', message } },
  }), { times: 1 });
  await page.clock.fastForward(12_000);
  const error = page.locator('.global-error');
  await expect(error).toContainText(message);

  const recoveredComments = commentsResponse();
  await page.clock.fastForward(12_000);
  const response = await recoveredComments;
  expect(await response.json()).toMatchObject({ ok: true, data: { contentRevision: design.contentRevision } });
  await expect(error).toHaveCount(0);
  expect(errors).toEqual([]);
});
