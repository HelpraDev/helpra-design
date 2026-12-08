import { test, expect } from './fixture.js';
import { commentsSchema, threadSchema } from './comments.js';
import { z } from 'zod';
import type { Page } from '@playwright/test';

test('comment gestures target disabled controls and cancel or save a drawn region', async ({ page, design }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const artboardId = 'artboard-landing-desktop';
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const active = page.locator('article.artboard.active');
  const tokenField = page.getByLabel('Ключ доступа', { exact: true });
  await Promise.race([
    active.waitFor({ state: 'visible' }),
    tokenField.waitFor({ state: 'visible' }),
  ]);
  if (await tokenField.isVisible()) {
    await tokenField.fill(design.token);
    await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
  }
  await expect(active).toBeVisible();
  const button = active.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' });
  await expect(button).toBeVisible();
  const nodeId = await button.evaluate(el => {
    el.setAttribute('disabled', '');
    el.setAttribute('aria-label', 'Start your workspace');
    el.innerHTML = '<svg width="14" height="14"><rect width="14" height="14"/></svg><span>Вставлено в ответ</span>';
    el.style.pointerEvents = 'none';
    return el.getAttribute('data-design-id');
  });
  const toggle = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  const draft = page.getByRole('region', { name: 'Новый комментарий' });
  const textbox = draft.getByRole('textbox', { name: 'Текст комментария' });
  const outline = page.locator('.comment-area-outline');
  const live = active.locator('.region-rect');
  await toggle.click();
  const icon = await button.locator('rect').boundingBox();
  if (!icon || !nodeId) throw new Error('Missing disabled button');
  const x = icon.x + icon.width / 2, y = icon.y + icon.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 1, y - 1);
  await page.mouse.up();
  await expect(textbox).toBeFocused();
  await expect.poll(() => new URL(page.url()).searchParams.get('nodeId')).toBe(nodeId);
  await draft.getByRole('button', { name: 'Закрыть комментарий' }).click();
  await expect(button).toBeDisabled();

  async function dragBackwards() {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 44, y - 22, { steps: 5 });
    await expect(live).toBeVisible();
    await expect(draft).toHaveCount(0);
  }
  await dragBackwards();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(draft).toHaveCount(0);
  await expect(live).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');

  await toggle.click();
  await dragBackwards();
  await page.mouse.up();
  await expect(textbox).toBeFocused();
  await expect(outline).toBeVisible();
  await textbox.fill('Отменённый черновик');
  await textbox.press('Escape');
  await expect(outline).toHaveCount(0);
  await expect(draft).toHaveCount(0);
  const list = () => design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  expect((await list()).threads).toHaveLength(0);

  await toggle.click();
  await dragBackwards();
  const bounds = await live.boundingBox();
  const surface = await active.locator('.region-overlay').boundingBox();
  const viewportWidth = await active.frameLocator('iframe').locator('html').evaluate(() => innerWidth);
  if (!bounds || !surface) throw new Error('Missing selection bounds');
  const scale = surface.width / viewportWidth;
  await page.mouse.up();
  await textbox.fill('Проверить выделенную область');
  await expect(draft.getByRole('button', { name: 'Добавить комментарий' })).toBeEnabled();
  // A rejected submission preserves the same draft for the next attempt.
  await page.route('**/api/operations/design_create_comment', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'invalid_input', message: 'Сохранение отклонено' } }),
  }), { times: 1 });
  await textbox.press('Enter');
  await expect(draft.getByRole('alert')).toContainText('Сохранение отклонено');
  await expect(textbox).toHaveValue('Проверить выделенную область');
  // The initial save can take arbitrarily long. Keep the point visible until the durable response.
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  await page.route('**/api/operations/design_create_comment', async route => { await held; await route.continue(); }, { times: 1 });
  const save = page.waitForResponse((response) => response.url().endsWith('/design_create_comment'));
  await textbox.press('Enter');
  try {
    await expect(page.getByRole('status', { name: 'Сохранение комментария' })).toBeVisible();
    await expect(draft).toBeVisible();
    expect((await list()).threads).toHaveLength(0);
  } finally { resume(); }
  expect(await (await save).json()).toMatchObject({ ok: true, data: { originalCapturePending: true } });
  await expect(draft).toHaveCount(0);
  const threads = (await list()).threads;
  expect(threads).toHaveLength(1);
  const { target } = threads[0]!.thread;
  expect(target).toMatchObject({ kind: 'region', artboardId });
  expect(target.rect!.width * scale).toBeCloseTo(bounds.width, 0);
  expect(target.rect!.height * scale).toBeCloseTo(bounds.height, 0);
  expect(target.rect!.x * scale + surface.x).toBeCloseTo(bounds.x, 0);
  expect(target.rect!.y * scale + surface.y).toBeCloseTo(bounds.y, 0);
  const start = target.hints?.relativePoint;
  if (!start) throw new Error('Missing region gesture starting point');
  expect(start.x * scale + surface.x).toBeCloseTo(x, 0);
  expect(start.y * scale + surface.y).toBeCloseTo(y, 0);
  expect(errors).toEqual([]);
});

test('a comment rejected during Play can be restored and retried', async ({ page, design }) => {
  const errors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(error.message));
  const artboardId = 'artboard-landing-desktop';
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const target = page.locator('article.artboard.active iframe').contentFrame()
    .getByRole('button', { name: 'Start your workspace' });
  await expect(target).toBeVisible();
  const commentMode = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  const play = page.getByRole('button', { name: 'Просмотр', exact: true });
  await commentMode.click();
  await target.click();
  const draft = page.getByRole('region', { name: 'Новый комментарий' });
  const textbox = draft.getByRole('textbox', { name: 'Текст комментария' });
  const capture = draft.getByRole('checkbox', { name: 'Сохранить снимок области' });
  const submit = draft.getByRole('button', { name: 'Добавить комментарий', exact: true });
  const body = 'Сохранить черновик при переключении в просмотр';
  await textbox.fill(body);
  await draft.getByRole('button', { name: 'Новый комментарий', exact: true }).click();
  await capture.uncheck();

  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const endpoint = '**/api/operations/design_create_comment';
  await page.route(endpoint, async route => {
    await held;
    await route.fulfill({ json: { ok: false, error: { code: 'invalid_input', message: 'Сохранение отклонено' } } });
  }, { times: 1 });
  const isCommentPost = (event: { url(): string }) => event.url().endsWith('/design_create_comment');
  const submitted = page.waitForRequest(isCommentPost);
  const rejected = page.waitForResponse(isCommentPost);
  let firstRequest;
  try {
    await submit.click();
    firstRequest = await submitted;
    await play.click();
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.canvas-comment-layer')).toHaveCount(0);
  } finally { release(); }
  await rejected;
  await play.click();
  const failure = page.getByRole('alert').filter({ hasText: body });
  await expect(failure).toContainText('Сохранение отклонено');
  await commentMode.click();
  await failure.getByRole('button', { name: 'Вернуть в черновик' }).click();
  await expect(textbox).toHaveValue(body);
  await draft.getByRole('button', { name: 'Новый комментарий', exact: true }).click();
  await expect(capture).not.toBeChecked();

  const retried = page.waitForResponse(isCommentPost);
  await submit.click();
  const saved = await retried;
  const original = firstRequest.postDataJSON();
  const retry = saved.request().postDataJSON();
  expect(retry).toEqual({ ...original, submissionId: expect.any(String) });
  expect(retry.submissionId).not.toBe(original.submissionId);
  const { data: thread } = z.object({ ok: z.literal(true), data: threadSchema }).parse(await saved.json());
  await expect(page.locator(`.comment-pin[data-thread-id="${thread.id}"]`)).toBeVisible();
  await expect(failure).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('open tabs reconcile create, reply and delete without reloading frames or listing discussions', async ({ page, context, design }) => {
  const other = await context.newPage();
  const tabs = [page, other];
  const heavy: string[] = [];
  const errors: string[] = [];
  const artboardId = 'artboard-landing-desktop';
  const deliveryStatus = (tab: Page) => tab.waitForResponse(response =>
    response.request().method() === 'GET' && response.url().endsWith('/dispatches'));
  for (const tab of tabs) {
    tab.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    tab.on('pageerror', error => errors.push(error.message));
    const loaded = tab.waitForResponse(response => response.url().endsWith('/design_list_comments'));
    await tab.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
    await tab.locator('article.artboard.active iframe').contentFrame().locator('body').waitFor();
    await loaded;
    await tab.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
    await tab.locator('article.artboard.active iframe').evaluate(el => { el.dataset.commentTest = 'mounted'; });
    tab.on('request', request => {
      if (/\/(design_get_context|design_list_comments|design_render)$/.test(request.url())) heavy.push(request.url());
    });
  }
  await page.locator("article.artboard.active iframe").contentFrame().getByRole("button", { name: "Start your workspace" }).click();
  const draft = page.locator(".canvas-comment-composer");
  await draft.getByRole("textbox").fill("Проверка синхронизации обсуждений");
  const saved = page.waitForResponse(response => response.url().endsWith("/design_create_comment"));
  const creatorStatus = deliveryStatus(page);
  await draft.getByRole("button", { name: "Добавить комментарий", exact: true }).click();
  const { data: thread } = z.object({ ok: z.literal(true), data: threadSchema }).parse(await (await saved).json());
  for (const tab of tabs) {
    const pin = tab.locator(`.comment-pin[data-thread-id="${thread.id}"]`);
    await expect(pin).toBeVisible();
  }
  const otherStatus = deliveryStatus(other);
  await other.locator(`.comment-pin[data-thread-id="${thread.id}"]`).click();
  for (const response of await Promise.all([creatorStatus, otherStatus])) expect(response.ok()).toBe(true);

  const scope = { workingCopyId: design.workingCopyId, threadId: thread.id };
  const replyStatuses = Promise.all(tabs.map(deliveryStatus));
  const reply = await design.client.operation('design_reply_comment', { ...scope, expectedThreadVersion: thread.threadVersion, body: 'Ответ во второй вкладке' }, threadSchema);
  for (const tab of tabs) await expect(tab.locator('.canvas-thread-popup')).toContainText('Ответ во второй вкладке');
  // Delete after both tabs finish the delivery refresh triggered by the new reply.
  for (const response of await replyStatuses) expect(response.ok()).toBe(true);
  await design.client.operation('design_delete_comment', { ...scope, expectedThreadVersion: reply.threadVersion }, z.object({ deleted: z.literal(true) }));
  for (const tab of tabs) {
    await expect(tab.locator(`.comment-pin[data-thread-id="${thread.id}"]`)).toHaveCount(0);
    await expect(tab.locator('article.artboard.active iframe')).toHaveAttribute('data-comment-test', 'mounted');
  }
  expect(heavy).toEqual([]);
  expect(errors).toEqual([]);
});
