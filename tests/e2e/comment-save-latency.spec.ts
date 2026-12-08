import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { createThreadInputSchema } from '../../src/contracts/review.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { fakeOrca } from '../fixtures/orca.js';
import { canvasUrl, desktopBoard, openComment, openPencilComposer, selectCommentDelivery } from './agent-delivery-steps.js';
import { deliveredText, measureSubmit } from './comment-submit-timing.js';
import { commentsSchema, threadSchema } from './comments.js';
import { expect, test, type DesignScenario } from './fixture.js';
import { captureSchema, renderSchema } from './schemas.js';

const orca = fakeOrca();
const createEndpoint = '**/api/operations/design_create_comment';
const commentReads = '**/api/operations/design_list_comments';
const poolCount = (page: Page) => page.locator('.header-comment-control .comment-pool-segment > button');

test.use({ userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0', orcaCommand: async ({}, use) => { await use(orca.run); } });
test.beforeEach(({ design }) => {
  Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: design.controlOrigin, active: true, agentOpen: true, fail: false, sent: [], beforeSend: undefined });
});

async function seedReview(design: DesignScenario, count: number) {
  await design.stop();
  for (let index = 0; index < count; index++) {
    await writeFile(join(design.projectRoot, 'src', `unrelated-${index}.html`), `<p>Fixture page ${index}</p>`);
  }
  await design.restart();
  const render = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: desktopBoard }, renderSchema);
  expect(render.status).toBe('ready');
  const date = new Date().toISOString();
  const dir = join(design.projectRoot, '.system', 'review', 'threads');
  await mkdir(dir, { recursive: true });
  for (let index = 0; index < count; index++) {
    const id = `thread_fixture_${index}`;
    const thread = threadSchema.parse({
      schemaVersion: 1, id, projectId: render.projectId, threadVersion: 1, status: 'open',
      changeScope: { kind: 'artboard', artboardId: desktopBoard }, createdAt: date, updatedAt: date,
      messages: [{ id: `message_fixture_${index}`, author: 'human', body: `Existing comment ${index}`, createdAt: date }],
      target: { kind: 'region', projectId: render.projectId, artboardId: desktopBoard, rect: { x: 2, y: 2, width: 8, height: 8 } },
      observed: { renderId: render.renderId, contentRevision: render.contentRevision, theme: render.theme,
        scenario: render.scenario, viewport: render.viewport, scroll: { x: 0, y: 0 } },
    });
    await writeFile(join(dir, `${id}.json`), JSON.stringify(thread));
  }
}

async function openRegion(page: Page, scrolled = false) {
  const paper = page.locator('article.artboard.active .artboard-paper');
  const iframe = paper.frameLocator('iframe');
  await expect(iframe.getByRole('button', { name: 'Start your workspace' })).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  if (scrolled) {
    const top = await iframe.locator('body').evaluate(() => { scrollTo(0, document.documentElement.scrollHeight); return scrollY; });
    expect(top).toBeGreaterThan(0);
  }
  const rect = await paper.boundingBox();
  if (!rect) throw new Error('Missing artboard');
  const x = rect.x + rect.width * 0.42, y = rect.y + rect.height * (scrolled ? 0.8 : 0.45);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 65, y + 24, { steps: 5 });
  await page.mouse.up();
  return page.locator('.canvas-comment-composer');
}

test('submit timing waits for the visible label and pool count', async ({ page }, info) => {
  const delay = 650;
  const controls = [
    { mode: 'В пул', bordered: false },
    { mode: 'В пул', bordered: true },
    { mode: 'Отправить', bordered: false },
  ] as const;
  for (const { mode, bordered } of controls) {
    const border = bordered ? 'border: solid transparent; border-width: 0 32px 0 8px;' : '';
    await page.setContent(`
      <div id="composer"><form><button type="submit">${mode}</button></form></div>
      <header class="header-comment-control">
        <div class="comment-pool-segment" style="width: 0; overflow: hidden; ${border}">
          <button style="width: 48px"><span>1</span></button>
        </div>
      </header>
      <div class="canvas-thread-popup" style="opacity: 0">
        <div class="thread-primary-message">
          <div class="comment-delivery-status"><small role="status">${deliveredText}</small></div>
        </div>
      </div>
    `);
    if (bordered) {
      const segment = page.locator('.comment-pool-segment');
      expect(await segment.evaluate(element => ({
        clientWidth: element.clientWidth, outerWidth: element.getBoundingClientRect().width,
      }))).toEqual({ clientWidth: 0, outerWidth: 40 });
    }
    const composer = page.locator('#composer');
    await composer.locator('form').evaluate((form, delay) => {
      document.addEventListener('submit', event => {
        event.preventDefault();
        form.remove();
        setTimeout(() => {
          for (const element of document.querySelectorAll('.comment-pool-segment, .canvas-thread-popup')) element.removeAttribute('style');
        }, delay);
      }, { once: true });
    }, delay);
    const timing = await measureSubmit(composer, mode);
    const visibleMs = mode === 'В пул' ? timing.poolMs : timing.sendMs;
    await info.attach('visibility-control', { body: JSON.stringify({ mode, bordered, visibleMs }), contentType: 'application/json' });
    expect(visibleMs).toBeGreaterThanOrEqual(delay);
  }
});

const cases = [
  { kind: 'point', mode: 'Сохранить', threads: 0 },
  { kind: 'point', mode: 'В пул', threads: 0 },
  { kind: 'point', mode: 'Отправить', threads: 0 },
  { kind: 'region', mode: 'В пул', threads: 0 },
  { kind: 'region', mode: 'Отправить', threads: 0 },
  { kind: 'region', mode: 'В пул', threads: 258 },
  { kind: 'region', mode: 'Отправить', threads: 258 },
  { kind: 'cold-region', mode: 'В пул', threads: 0 },
  { kind: 'cold-region', mode: 'Отправить', threads: 0 },
  { kind: 'cold-region', mode: 'В пул', threads: 258 },
  { kind: 'cold-region', mode: 'Отправить', threads: 258 },
  { kind: 'drawing', mode: 'В пул', threads: 0 },
  { kind: 'drawing', mode: 'Отправить', threads: 0 },
  { kind: 'drawing', mode: 'В пул', threads: 258 },
  { kind: 'drawing', mode: 'Отправить', threads: 258 },
] as const;

for (const { kind, mode, threads } of cases) {
  test(`${kind} ${mode} with ${threads} existing threads`, async ({ design, page }, info) => {
    if (threads) await seedReview(design, threads);
    Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: design.controlOrigin });
    await page.goto(canvasUrl(design));
    const geometryReady = kind === 'cold-region' ? page.waitForResponse(response =>
      response.url().endsWith('/design_inspect') && response.request().postDataJSON()?.view === 'comment') : undefined;
    const form = await ({ point: openComment, region: openRegion, 'cold-region': (page: Page) => openRegion(page, true), drawing: openPencilComposer })[kind](page);
    const fileName = kind === 'point' ? undefined : kind === 'drawing' ? 'drawing.png' : 'region.png';
    const body = `Review a ${kind} comment`;
    if (fileName) await expect(form.getByAltText(fileName)).toBeVisible();
    await form.getByRole('textbox').fill(body);
    await selectCommentDelivery(page, form, mode);
    await expect(form.getByRole('button', { name: mode, exact: true })).toBeEnabled();
    const preflight = await geometryReady;
    expect(preflight?.ok() ?? true).toBe(true);
    // Hold refreshes to prove that the save response alone can replace the composer and update the pool.
    await page.route(commentReads, route => route.abort());
    const response = page.waitForResponse(createEndpoint);
    const delivery = mode === 'Отправить' ? page.waitForResponse('**/api/comments/*/dispatch-agent') : undefined;
    let receivedAt: number | undefined;
    orca.state.beforeSend = async () => { receivedAt = Date.now(); };
    const { elapsedMs, startedAt, poolMs, sendMs } = await measureSubmit(form, mode);
    const saved = await response;
    const { requestStart, responseEnd } = saved.request().timing();
    const apiMs = Math.round(responseEnd - requestStart);
    const dispatched = await delivery;
    const agentTiming = dispatched?.request().timing();
    const dispatchMs = agentTiming && Math.round(agentTiming.startTime + agentTiming.responseEnd - startedAt);
    const agentMs = receivedAt !== undefined ? Math.round(receivedAt - startedAt) : undefined;
    const geometryTiming = preflight?.request().timing();
    const geometryMs = geometryTiming && Math.round(geometryTiming.responseEnd - geometryTiming.requestStart);
    await info.attach('comment-save-timing', { body: JSON.stringify({ kind, mode, threads, elapsedMs, apiMs, poolMs, sendMs, dispatchMs, agentMs, geometryMs }), contentType: 'application/json' });
    expect(saved.ok(), await saved.text()).toBe(true);
    const thread = threadSchema.parse((await saved.json()).data);
    const discussion = page.locator('.canvas-thread-popup');
    await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
    await expect(page.locator(`.comment-pin[data-thread-id="${thread.id}"]`)).toBeVisible();
    if (mode === 'В пул') await expect(poolCount(page)).toHaveText('1');
    if (dispatched) {
      expect(dispatched.ok(), await dispatched.text()).toBe(true);
      expect(orca.state.sent.at(-1)).toContain(body);
    }
    if (fileName) {
      await expect(discussion.getByAltText(fileName)).toBeVisible();
      const image = thread.messages[0]?.attachments?.[0];
      expect(image).toMatchObject({ fileName, mimeType: 'image/png' });
      if (!image) throw new Error('Missing saved attachment');
      const png = await design.client.resource(image.url);
      expect(createHash('sha256').update(png).digest('hex')).toBe(image.sha256);
      if (kind === 'drawing') expect(thread.drawingAttachmentId).toBe(image.id);
    }
    if (kind === 'cold-region') expect(thread.target.rect?.y).toBeGreaterThan(thread.observed.viewport.height);
    if (kind === 'region' || kind === 'cold-region') {
      const original = await design.client.operation('design_screenshot_comment', {
        workingCopyId: design.workingCopyId, threadId: thread.id, mode: 'original',
      }, captureSchema);
      expect(createHash('sha256').update(await design.client.resource(original.resource.url)).digest('hex')).toBe(original.sha256.slice(7));
    }
    expect(elapsedMs, `UI acknowledgement, API: ${apiMs} ms`).toBeLessThan(300);
    if (mode === 'В пул') expect(poolMs, 'Visible pool count').toBeLessThan(300);
    if (mode === 'Отправить') expect(sendMs, `Visible Orca receipt, agent received at ${agentMs} ms`).toBeLessThan(500);
  });
}

test('a rejected snapshot unlocks the region draft for a new render and permanently retires its key', async ({ design, page }) => {
  const rendered = page.waitForResponse(response => response.url().endsWith('/design_render') && response.ok() &&
    response.request().postDataJSON()?.artboardId === desktopBoard);
  await page.goto(canvasUrl(design));
  const form = await openRegion(page);
  const shown = renderSchema.parse((await (await rendered).json()).data);
  const text = form.getByRole('textbox');
  const attachment = form.getByAltText('region.png');
  await expect(attachment).toBeVisible();
  await text.fill('Keep this region draft');
  await selectCommentDelivery(page, form, 'Сохранить');
  const button = form.getByRole('button', { name: 'Сохранить', exact: true });
  await expect(button).toBeEnabled();

  const snapshot = join(design.projectRoot, historyPrefix(shown.contentRevision), 'files', 'src', 'landing.html');
  const pristine = await readFile(snapshot);
  await writeFile(snapshot, '<p>Damaged immutable member</p>');
  const rejected = page.waitForResponse(createEndpoint);
  try {
    await button.click();
    const response = await rejected;
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: {
      code: 'submission_not_saved', details: { reason: 'snapshot_unavailable' },
    } });
    await expect(form.getByRole('alert')).toContainText('Снимок макета недоступен');
    await expect(text).toBeEditable();
    await expect(text).toHaveValue('Keep this region draft');
  } finally {
    await writeFile(snapshot, pristine);
  }
  const first = createThreadInputSchema.parse((await rejected).request().postDataJSON());
  expect(first.submissionId).toBeDefined();
  expect(first.observed.renderId).toBe(shown.renderId);
  const retry = await design.client.failure('design_create_comment', first, 409, ['submission_not_saved']);
  expect(retry.details).toMatchObject({ reason: 'snapshot_unavailable' });

  const preview = page.locator('article.artboard.active [data-preview-layer="current"] iframe');
  const html = join(design.projectRoot, 'src', 'landing.html');
  await text.fill('Edited after refreshing the snapshot');
  await writeFile(html, (await readFile(html, 'utf8')) + '\n<!-- fresh comment evidence -->\n');
  await expect(preview).not.toHaveAttribute('src', new RegExp(shown.renderId));
  await expect(attachment).toBeVisible();
  await expect(button).toBeEnabled();
  const saved = page.waitForResponse(createEndpoint);
  await button.click();
  const response = await saved;
  expect(response.ok(), await response.text()).toBe(true);
  const second = createThreadInputSchema.parse(response.request().postDataJSON());
  expect(second.submissionId).toBeDefined();
  expect(second.submissionId).not.toBe(first.submissionId);
  expect(second.observed.renderId).not.toBe(first.observed.renderId);
  const thread = threadSchema.parse((await response.json()).data);
  expect(thread.messages[0]).toMatchObject({ body: 'Edited after refreshing the snapshot', attachments: [{ fileName: 'region.png' }] });
  await expect(form).toHaveCount(0);
  const { threads } = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  expect(threads.map(item => item.thread.id)).toEqual([thread.id]);
});

test('a lost create response times out, keeps the draft and retries the same saved thread', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const form = await openRegion(page);
  await expect(form.getByAltText('region.png')).toBeVisible();
  const body = 'Keep this draft after a lost save response';
  const input = form.getByRole('textbox');
  await input.fill(body);
  await selectCommentDelivery(page, form, 'В пул');
  let acknowledgeStorage: (threadId: string) => void = () => {};
  const stored = new Promise<string>(resolve => { acknowledgeStorage = resolve; });
  let release: () => void = () => {};
  const blocked = new Promise<void>(resolve => { release = resolve; });
  await page.route(createEndpoint, async route => {
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    acknowledgeStorage(threadSchema.parse((await response.json()).data).id);
    await blocked;
    await route.abort().catch(() => {});
  }, { times: 1 });
  const button = form.getByRole('button', { name: 'В пул', exact: true });
  try {
    await button.click();
    const threadId = await stored;
    await expect(form.locator('[aria-busy="true"]')).toBeVisible();
    await expect(button).toBeEnabled({ timeout: 12_000 });
    await expect(form.getByRole('alert')).toContainText('Сервис не подтвердил сохранение');
    await expect(input).toHaveValue(body);
    await expect(form.getByAltText('region.png')).toBeVisible();
    await page.route(createEndpoint, route => route.fulfill({ status: 404, json: {
      ok: false, error: { code: 'missing_reference', message: 'Temporary lookup failure' },
    } }), { times: 1 });
    const lookup = page.waitForResponse(createEndpoint);
    await button.click();
    const failed = await lookup;
    await expect(form.getByRole('alert')).toContainText('Сервис не подтвердил сохранение');
    await expect(input).toHaveValue(body);
    const recovered = page.waitForResponse(createEndpoint);
    await button.click();
    expect((await recovered).request().postDataJSON()).toEqual(failed.request().postDataJSON());
    await expect(form).toHaveCount(0);
    await expect(poolCount(page)).toHaveText('1');
    const { threads } = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId, waitForOriginals: false }, commentsSchema);
    expect(threads.map(({ thread }) => thread.id)).toEqual([threadId]);
  } finally { release(); }
});

for (const deleted of [false, true]) {
  test(`drawing replay after render and PNG replacement ${deleted ? 'does not revive a deleted thread' : 'reuses the first request'}`, async ({ design, page }) => {
    await page.goto(canvasUrl(design));
    const form = await openPencilComposer(page);
    const preview = page.locator('article.artboard.active [data-preview-layer="current"] iframe');
    const priorRender = await preview.getAttribute('src');
    const png = form.getByAltText('drawing.png');
    await expect(png).toBeVisible();
    const priorImage = await png.getAttribute('src');
    const body = 'Keep my original drawing during the source refresh';
    await form.getByRole('textbox').fill(body);
    await selectCommentDelivery(page, form, 'В пул');
    const button = form.getByRole('button', { name: 'В пул', exact: true });
    let acknowledge: (thread: z.infer<typeof threadSchema>) => void = () => {};
    const stored = new Promise<z.infer<typeof threadSchema>>(resolve => { acknowledge = resolve; });
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(createEndpoint, async route => {
      const response = await route.fetch();
      expect(response.ok(), await response.text()).toBe(true);
      acknowledge(threadSchema.parse((await response.json()).data));
      await held;
      await route.fulfill({ status: 502, body: 'Response lost' });
    }, { times: 1 });
    const first = page.waitForRequest(request => request.url().endsWith('/design_create_comment'));
    try {
      await button.click();
      const original = await stored;
      const filename = join(design.projectRoot, 'src', 'landing.html');
      const html = await readFile(filename, 'utf8');
      await writeFile(filename, html.replace('</head>', '<style>body { filter: invert(1) }</style></head>'));
      await expect(preview).not.toHaveAttribute('src', priorRender ?? '');
      await expect(png).toBeVisible();
      await expect(png).not.toHaveAttribute('src', priorImage ?? '');
      if (deleted) {
        await design.client.operation('design_delete_comment', {
          workingCopyId: design.workingCopyId, threadId: original.id, expectedThreadVersion: original.threadVersion,
        }, z.object({ deleted: z.literal(true) }));
      }
      release();
      await expect(form.getByRole('alert')).toBeVisible();
      await expect(form.getByRole('textbox')).toHaveValue(body);
      await expect(png).toHaveAttribute('src', priorImage ?? '');
      const retried = page.waitForResponse(createEndpoint);
      await button.click();
      const response = await retried;
      expect(response.request().postDataJSON()).toEqual((await first).postDataJSON());
      if (deleted) {
        expect(response.status()).toBe(410);
        await expect(form.getByRole('alert')).toContainText('The saved discussion was deleted');
        await expect(form.getByRole('textbox')).toBeEditable();
        const fresh = page.waitForResponse(createEndpoint);
        await button.click();
        const newResponse = await fresh;
        expect(newResponse.ok(), await newResponse.text()).toBe(true);
        expect(newResponse.request().postDataJSON().submissionId).not.toBe((await first).postDataJSON().submissionId);
        const thread = threadSchema.parse((await newResponse.json()).data);
        expect(thread.id).not.toBe(original.id);
        expect(thread.observed.renderId).not.toBe(original.observed.renderId);
        expect(thread.observed.contentRevision).not.toBe(original.observed.contentRevision);
        expect(thread.drawingAttachmentId).not.toBe(original.drawingAttachmentId);
      } else {
        expect(response.ok(), await response.text()).toBe(true);
        const thread = threadSchema.parse((await response.json()).data);
        expect(thread.id).toBe(original.id);
        expect(thread.drawingAttachmentId).toBe(original.drawingAttachmentId);
      }
      await expect(form).toHaveCount(0);
      await expect(poolCount(page)).toHaveText('1');
      const { threads } = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId, waitForOriginals: false }, commentsSchema);
      expect(threads).toHaveLength(1);
    } finally { release(); }
  });
}

test('retry after a lost drawing response leaves strokes added after Escape in the pencil draft', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const form = await openPencilComposer(page);
  const strokes = page.locator('[data-draft-stroke-id]');
  await expect(strokes).toHaveCount(1);
  const first = await strokes.getAttribute('data-draft-stroke-id');
  const button = form.getByRole('button', { name: 'Сохранить', exact: true });
  const text = form.getByRole('textbox');
  await text.fill('Save the first stroke');
  await selectCommentDelivery(page, form, 'Сохранить');
  await expect(form.getByAltText('drawing.png')).toBeVisible();
  let saved: z.infer<typeof threadSchema> | undefined;
  await page.route(createEndpoint, async route => {
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    saved = threadSchema.parse((await response.json()).data);
    await route.fulfill({ status: 502, body: 'Response lost' });
  }, { times: 1 });
  await button.click();
  await expect(form.getByRole('alert')).toContainText('Сервис не подтвердил сохранение');
  await text.press('Escape');
  await expect(form).toHaveCount(0);
  const paper = await page.locator('article.artboard.active .artboard-paper').boundingBox();
  if (!paper) throw new Error('Missing artboard');
  const x = paper.x + paper.width * 0.42, y = paper.y + paper.height * 0.6;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 49, y + 18, { steps: 5 });
  await page.mouse.up();
  await expect(strokes).toHaveCount(2);
  const second = await strokes.last().getAttribute('data-draft-stroke-id');
  if (!first || !second || !saved) throw new Error('Missing stored drawing or draft strokes');
  expect(second).not.toBe(first);
  await page.getByTestId('pencil-confirm').click();
  const replay = page.waitForResponse(createEndpoint);
  await button.click();
  const response = await replay;
  expect(response.ok(), await response.text()).toBe(true);
  const returned = threadSchema.parse((await response.json()).data);
  expect(returned.id).toBe(saved.id);
  expect(returned.drawingGeometry?.layers.flatMap(layer => layer.strokes.map(stroke => stroke.id))).toEqual([first]);
  await expect(strokes).toHaveCount(1);
  await expect(strokes).toHaveAttribute('data-draft-stroke-id', second);
  await expect(page.locator('.canvas-thread-popup')).toHaveCount(0);
  const { threads } = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId, waitForOriginals: false }, commentsSchema);
  expect(threads.map(item => item.thread.id)).toEqual([saved.id]);
});

for (const code of ['submission_not_saved', 'drawing_recapture_required']) {
  test(`${code} unlocks the same drawing draft and captures fresh evidence`, async ({ design, page }) => {
    await page.goto(canvasUrl(design));
    const form = await openPencilComposer(page);
    const png = form.getByAltText('drawing.png');
    await expect(png).toBeVisible();
    const originalUrl = await png.getAttribute('src');
    const reference = 'manual-reference.png';
    await form.locator('input[type=file]').setInputFiles({ name: reference, mimeType: 'image/png', buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+aXYAAAAASUVORK5CYII=', 'base64',
    ) });
    await expect(form.getByAltText(reference)).toBeVisible();
    const text = form.getByRole('textbox');
    await text.fill('Retain this drawing draft');
    await selectCommentDelivery(page, form, 'Сохранить');
    const button = form.getByRole('button', { name: 'Сохранить', exact: true });
    await page.route(createEndpoint, route => route.fulfill({ status: 502, body: 'First response lost' }), { times: 1 });
    const submitted = page.waitForRequest(createEndpoint);
    await button.click();
    const first = (await submitted).postDataJSON();
    await expect(form.getByRole('alert')).toContainText('Сервис не подтвердил сохранение');
    await expect(text).not.toBeEditable();

    const preview = page.locator('article.artboard.active [data-preview-layer="current"] iframe');
    const originalPreview = await preview.getAttribute('src');
    const html = join(design.projectRoot, 'src', 'landing.html');
    await writeFile(html, (await readFile(html, 'utf8')).replace('</head>', '<style>body { filter: invert(1) }</style></head>'));
    await expect(preview).not.toHaveAttribute('src', originalPreview ?? '');
    await page.route(createEndpoint, route => route.fulfill({ status: 409, json: {
      ok: false, error: { code, message: 'Confirmed no write' },
    } }), { times: 1 });
    const checked = page.waitForRequest(createEndpoint);
    await button.click();
    expect((await checked).postDataJSON()).toEqual(first);
    await expect(text).toBeEditable();
    await expect(text).toHaveValue('Retain this drawing draft');
    await expect(form.getByAltText(reference)).toBeVisible();
    await expect(png).toBeVisible();
    await expect(png).not.toHaveAttribute('src', originalUrl ?? '');
    await text.fill('Edited after the certified outcome');
    const next = page.waitForResponse(createEndpoint);
    await button.click();
    const response = await next;
    expect(response.ok(), await response.text()).toBe(true);
    const { submissionId, observed, drawingLayerRenders } = response.request().postDataJSON();
    expect(submissionId).not.toBe(first.submissionId);
    expect(observed.renderId).not.toBe(first.observed.renderId);
    expect(drawingLayerRenders).toEqual([{ artboardId: desktopBoard, renderId: observed.renderId }]);
    const saved = threadSchema.parse((await response.json()).data);
    expect(saved.messages[0]?.body).toBe('Edited after the certified outcome');
    expect(saved.messages[0]?.attachments?.map(item => item.fileName)).toEqual(['drawing.png', reference]);
    expect(saved.drawingAttachmentId).not.toBe(first.drawingAttachmentId);
    await expect(form).toHaveCount(0);
    const { threads } = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
    expect(threads.map(item => item.thread.id)).toEqual([saved.id]);
  });
}
