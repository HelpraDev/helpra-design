import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import type { WorkspaceEvent } from '../../src/contracts/project.types.js';
import { canvasUrl, desktopBoard, openPencilComposer } from './agent-delivery-steps.js';
import { commentsSchema, createComment, threadSchema } from './comments.js';
import { expect, fileChange, test, type DesignScenario } from './fixture.js';
import { test as raceTest } from './comment-browser-test.js';
import { controlReviewEvents } from './review-events.js';
import { applySchema } from './schemas.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { commentTargetPoint } from '../ui/comment-target.js';
import { wheelDeltaForZoom } from '../ui/wheel-zoom.js';

const commentTool = (page: Page) => page.getByRole('button', { name: 'Оставить комментарий', exact: true });
const draft = (page: Page) => page.getByRole('region', { name: 'Новый комментарий' });
const card = (page: Page) => page.getByRole('region', { name: 'Обсуждение комментария' });
const createEndpoint = '**/api/operations/design_create_comment';
const replyEndpoint = '**/api/operations/design_reply_comment';
const commentsEndpoint = '**/api/operations/design_list_comments';
const saving = (page: Page) => page.locator('.comment-pin.pending');
const pixelImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64');

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Missing visible element bounds');
  return box;
}

async function zoomTo(page: Page, zoom: number) {
  const canvas = page.locator('.canvas-space');
  const workspace = page.locator('.workspace');
  const previous = await canvas.evaluate(el => new DOMMatrixReadOnly(el.style.transform).a);
  const { x, y, width, height } = await bounds(workspace);
  await workspace.dispatchEvent('wheel', {
    ctrlKey: true, deltaY: wheelDeltaForZoom(previous, zoom), clientX: x + width / 2, clientY: y + height / 2,
  });
  const artboard = page.locator(`article[data-artboard-id="${desktopBoard}"]`);
  await expect.poll(() => artboard.evaluate(el => Number(getComputedStyle(el).getPropertyValue('--artboard-render-zoom'))))
    .toBeCloseTo(zoom, 4);
}

async function pointInside(locator: Locator, xFraction: number, yFraction: number) {
  const { x, y, width, height } = await bounds(locator);
  return { x: x + width * xFraction, y: y + height * yFraction };
}

test('header comment mode takes over pending artboard placement and remains usable after outside click, Escape and close', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const board = page.locator(`article[data-artboard-id="${desktopBoard}"]`);
  const preview = board.locator('[data-preview-layer="current"]:not([data-preview-entering]) iframe');
  await expect(preview.contentFrame().locator('[data-design-id="hero-title"]')).toBeVisible();
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  await zoomTo(page, 0.73);
  await board.getByTestId('artboard-clone-btn').click();
  const catcher = page.getByTestId('ghost-placement-catcher');
  await expect(catcher).toBeVisible();
  await commentTool(page).click();
  await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(catcher).toHaveCount(0);

  const first = await pointInside(preview, 0.72, 0.36);
  await page.mouse.click(first.x, first.y);
  const form = draft(page);
  const textbox = form.getByRole('textbox');
  await expect(textbox).toBeFocused();
  const message = 'Request from the live artboard';
  await textbox.fill(message);
  await expect(form.getByRole('button', { name: 'Добавить комментарий' })).toBeEnabled();
  const saved = page.waitForResponse(createEndpoint);
  await textbox.press('Enter');
  const response = await saved;
  expect(response.ok()).toBe(true);
  const thread = threadSchema.parse((await response.json()).data);

  const popup = card(page);
  await expect(form).toHaveCount(0);
  await expect(popup).toHaveAttribute('data-thread-id', thread.id);
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(thread.id);
  await expect(popup.getByText(message)).toBeVisible();
  await expect(popup).toHaveCSS('scrollbar-gutter', 'stable');
  const replyFooter = popup.locator('footer');
  await expect(replyFooter.getByRole('button', { name: 'Сохранить', exact: true })).toBeVisible();
  await expect(replyFooter.getByRole('button', { name: 'Способ отправки', exact: true })).toHaveCount(0);
  const pin = page.locator(`.comment-pin[data-thread-id="${thread.id}"]`);
  const pinBox = await bounds(pin);
  const popupBox = await bounds(popup);
  expect(Math.min(Math.abs(pinBox.x - popupBox.x - popupBox.width), Math.abs(popupBox.x - pinBox.x))).toBeLessThan(36);
  expect(popupBox.x).toBeGreaterThanOrEqual(16);
  expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(1424);
  const reply = popup.getByRole('textbox', { name: 'Ответ в обсуждении' });
  await expect(reply).toBeFocused();
  await reply.fill('Follow-up without reopening');
  await reply.press('Enter');
  await expect(popup.getByText('Follow-up without reopening')).toBeVisible();
  await expect(reply).toHaveValue('');
  await expect(reply).toBeFocused();
  const replyDraft = 'Unsent reply to resume later';
  await page.keyboard.insertText(replyDraft);
  await expect(reply).toHaveValue(replyDraft);

  const second = await pointInside(preview, 0.25, 0.48);
  const workspace = await bounds(page.locator('.workspace'));
  await page.mouse.click(workspace.x + 12, workspace.y + workspace.height * 0.5);
  await expect(popup).toHaveCount(0);
  await pin.click();
  await expect(reply).toHaveValue(replyDraft);
  await page.mouse.click(second.x, second.y);
  await expect(popup).toHaveCount(0);
  await expect(form).toHaveCount(0);
  await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.click(second.x, second.y);
  await expect(textbox).toBeFocused();
  await form.getByRole('button', { name: 'Закрыть комментарий', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'true');

  await pin.click();
  await expect(reply).toHaveValue(replyDraft);
  await popup.getByRole('textbox').press('Escape');
  await expect(popup).toHaveCount(0);
  await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'false');
  await commentTool(page).click();
  await pin.click();
  await expect(reply).toHaveValue(replyDraft);
  await popup.getByRole('button', { name: 'Закрыть комментарий', exact: true }).click();
  await expect(popup).toHaveCount(0);
  await page.mouse.click(second.x, second.y);
  await expect(textbox).toBeFocused();
});

test('switching to Hand and back preserves the comment draft and its uploaded image', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"] iframe`);
  const button = preview.contentFrame().getByRole('button', { name: 'Start your workspace' });
  await expect(button).toBeVisible();
  await commentTool(page).click();
  const point = await commentTargetPoint(button);
  await page.mouse.click(point.x, point.y);
  const form = draft(page);
  const text = form.getByRole('textbox');
  await text.fill('Keep this body and the attachment');
  await form.locator('input[type=file]').setInputFiles({
    name: 'draft.png', mimeType: 'image/png',
    buffer: pixelImage,
  });
  await expect(form.getByAltText('draft.png')).toBeVisible();
  const hand = page.getByRole('toolbar', { name: 'Инструменты редактора' }).getByRole('button', { name: 'Перемещение', exact: true });
  await hand.click();
  await expect(hand).toHaveAttribute('aria-pressed', 'true');
  await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'false');
  await hand.click();
  await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(text).toHaveValue('Keep this body and the attachment');
  await expect(form.getByAltText('draft.png')).toBeVisible();
  const submit = form.getByRole('button', { name: 'Добавить комментарий' });
  await expect(submit).toBeEnabled();
  const saved = page.waitForResponse(createEndpoint);
  await submit.click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  await expect(card(page).getByAltText('draft.png')).toBeVisible();
});

for (const interruption of ['none', 'document reload', 'Hand toggle'] as const) {
  test(`a missing iframe pick response leaves a usable point draft${interruption === 'none' ? '' : ` after a ${interruption}`}`, async ({ page, design }) => {
    await page.addInitScript(() => {
      window.addEventListener('message', event => {
        if (event.data?.type === 'selection' && event.data.payload?.pickId) event.stopImmediatePropagation();
      }, true);
    });
    await page.goto(canvasUrl(design));
    const preview = page.locator('article.artboard.active [data-preview-layer="current"] iframe');
    const target = preview.contentFrame().getByRole('button', { name: 'Start your workspace' });
    await expect(target).toBeVisible();
    await commentTool(page).click();
    const { x, y } = await pointInside(target, 0.5, 0.5);
    await page.mouse.click(x, y);
    const form = draft(page);
    await form.getByRole('textbox').fill('Use the verified click position');
    const submit = form.getByRole('button', { name: 'Добавить комментарий' });
    if (interruption === 'document reload') {
      await Promise.all([
        page.waitForEvent('framenavigated', frame => frame.url().startsWith(design.previewOrigin)),
        target.evaluate(() => window.setTimeout(() => location.reload(), 0)),
      ]);
    }
    if (interruption === 'Hand toggle') {
      const hand = page.getByRole('button', { name: 'Перемещение', exact: true });
      await hand.click();
      await expect(hand).toHaveAttribute('aria-pressed', 'true');
      await hand.click();
      await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'true');
      await expect(submit).toBeDisabled();
      await expect(form.getByRole('textbox')).toHaveValue('Use the verified click position');
    }
    await expect(submit).toBeEnabled({ timeout: 5000 });
    const saved = page.waitForResponse(createEndpoint);
    await submit.click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect(threadSchema.parse((await response.json()).data).target).toMatchObject({
      artboardId: desktopBoard, kind: 'region', rect: { width: 1, height: 1 },
    });
    await expect(card(page)).toContainText('Use the verified click position');
  });
}

test('a live node with different layout metrics saves a pin at the original hit point', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"]:not([data-preview-entering]) iframe`);
  const target = preview.contentFrame().getByRole('button', { name: 'Start your workspace' });
  await expect(target).toBeVisible();
  await zoomTo(page, 0.73);
  const liveWidth = await target.evaluate(element => {
    if (!(element instanceof HTMLElement)) throw new Error('Missing live button');
    element.style.setProperty('inline-size', '240px');
    return element.getBoundingClientRect().width;
  });
  await commentTool(page).click();
  const point = await commentTargetPoint(target, 0.7, 0.5);
  await page.mouse.click(point.x, point.y);
  const form = draft(page);
  await form.getByRole('textbox').fill('Preserve the click inside the verified node');
  const saved = page.waitForResponse(createEndpoint);
  await form.getByRole('button', { name: 'Добавить комментарий' }).click();
  const response = await saved;
  expect(response.ok(), await response.text()).toBe(true);
  const thread = threadSchema.parse((await response.json()).data);
  expect(thread.target).toMatchObject({ kind: 'node', nodeId: 'hero-primary-control' });
  const rect = thread.target.rect;
  const projected = thread.target.hints?.relativePoint;
  if (!rect || !projected) throw new Error('Missing verified pin geometry');
  expect(rect.width).toBeLessThan(liveWidth - 20);
  expect((projected.x - rect.x) / rect.width).toBeCloseTo(0.7, 2);
  const pin = page.locator(`.comment-pin[data-thread-id="${thread.id}"]`);
  await expect.poll(async () => Math.abs((await bounds(pin)).x + 6 - point.x)).toBeLessThanOrEqual(2);
  await expect(card(page)).toHaveAttribute('data-thread-id', thread.id);
});

raceTest('a save that finishes after a page switch leaves the destination page ready for the next comment', async ({ page, design }) => {
  await design.client.operation('design_mutate_topology', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
    kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Second review page', order: 1 },
  }, applySchema);
  await page.goto(canvasUrl(design));
  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"] iframe`);
  const button = preview.contentFrame().getByRole('button', { name: 'Start your workspace' });
  await expect(button).toBeVisible();
  await commentTool(page).click();
  const first = await pointInside(button, 0.5, 0.5);
  await page.mouse.click(first.x, first.y);
  const form = draft(page);
  await form.getByRole('textbox').fill('A slow save from the first page');
  const request = page.waitForRequest(createEndpoint);
  const saved = page.waitForResponse(createEndpoint);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(createEndpoint, async route => { await held; await route.continue(); }, { times: 1 });
  try {
    await form.getByRole('button', { name: 'Добавить комментарий' }).click();
    await request;
    const navigation = page.getByRole('button', { name: 'Холст и страница', exact: true });
    await navigation.click();
    await page.getByTestId('canvas-nav-panel').getByRole('button', { name: 'Second review page', exact: true }).click();
    await expect(preview).toHaveCount(0);
    release();
    expect((await saved).ok()).toBe(true);
    await expect(saving(page)).toHaveCount(0);
    await expect(navigation).toContainText('Second review page');
    await expect(card(page)).toHaveCount(0);
    expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);
    if (await navigation.getAttribute('aria-expanded') !== 'true') await navigation.click();
    await page.getByTestId('canvas-nav-panel').getByRole('button', { name: 'Overview', exact: true }).click();
    await expect(button).toBeVisible();
    if (await navigation.getAttribute('aria-expanded') === 'true') await navigation.click();
    const next = await pointInside(preview, 0.36, 0.63);
    await page.mouse.click(next.x, next.y);
    await expect(form.getByRole('textbox')).toBeFocused();
  } finally {
    release();
  }
});

for (const newer of ['nothing', 'a draft', 'a drawing'] as const) {
  raceTest(`a save from a previous visit cannot steal focus after returning to the page with ${newer}`, async ({ page, design }) => {
    await design.client.operation('design_mutate_topology', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
      kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Second review page', order: 1 },
    }, applySchema);
    await page.goto(canvasUrl(design));
    const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"]:not([data-preview-entering]) iframe`);
    const target = preview.contentFrame().getByRole('button', { name: 'Start your workspace' });
    await expect(target).toBeVisible();
    let composer = draft(page);
    let submitLabel = 'Добавить комментарий';
    if (newer === 'a drawing') {
      composer = await openPencilComposer(page);
      submitLabel = 'Сохранить';
      await expect(composer.getByAltText('drawing.png')).toBeVisible();
    } else {
      await commentTool(page).click();
      const point = await pointInside(preview, 0.62, 0.39);
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(point.x + 50, point.y + 30, { steps: 4 });
      await page.mouse.up();
    }
    await composer.getByRole('textbox').fill('A comment from the first visit');
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(createEndpoint, async route => { await held; await route.continue(); }, { times: 1 });
    const saved = page.waitForResponse(createEndpoint);
    try {
      await composer.getByRole('button', { name: submitLabel, exact: true }).click();
      await expect(saving(page)).toBeVisible();
      const navigation = page.getByRole('button', { name: 'Холст и страница', exact: true });
      for (const name of ['Second review page', 'Overview']) {
        if (await navigation.getAttribute('aria-expanded') !== 'true') await navigation.click();
        await page.getByTestId('canvas-nav-panel').getByRole('button', { name, exact: true }).click();
        await expect(navigation).toContainText(name);
      }
      await expect(target).toBeVisible();
      if (await navigation.getAttribute('aria-expanded') === 'true') await navigation.click();
      let focus = navigation;
      const body = 'Unsent work from the second visit';
      if (newer === 'a drawing') {
        composer = await openPencilComposer(page);
        focus = composer.getByRole('textbox');
        await focus.fill(body);
      } else if (newer === 'a draft') {
        const point = await pointInside(preview, 0.72, 0.36);
        await page.mouse.click(point.x, point.y);
        focus = draft(page).getByRole('textbox');
        await focus.fill(body);
      } else {
        await focus.focus();
      }
      release();
      const response = await saved;
      expect(response.ok()).toBe(true);
      const thread = threadSchema.parse((await response.json()).data);
      await expect(saving(page)).toHaveCount(0);
      if (newer !== 'a drawing')
        await expect(page.locator(`.comment-pin[data-thread-id="${thread.id}"]`)).toBeVisible();
      await expect(card(page)).toHaveCount(0);
      expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);
      await expect(focus).toBeFocused();
      if (newer !== 'nothing') await expect(focus).toHaveValue(body);
    } finally {
      release();
    }
  });
}

raceTest('a create response cannot reopen a thread deleted through SSE before acknowledgement', async ({ page, design }) => {
  const stream = page.waitForResponse(response => response.url().startsWith(`${design.controlOrigin}/api/events?`) && response.ok());
  await page.goto(canvasUrl(design));
  await stream;
  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"] iframe`);
  const button = preview.contentFrame().getByRole('button', { name: 'Start your workspace' });
  await expect(button).toBeVisible();
  await commentTool(page).click();
  const point = await commentTargetPoint(button);
  await page.mouse.click(point.x, point.y);
  const form = draft(page);
  await form.getByRole('textbox').fill('Delete this while its response is held');
  let release = () => {};
  let persisted: (thread: z.infer<typeof threadSchema>) => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const created = new Promise<z.infer<typeof threadSchema>>(resolve => { persisted = resolve; });
  await page.route(createEndpoint, async route => {
    const response = await route.fetch();
    persisted(threadSchema.parse((await response.json()).data));
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  let responseReceived = false;
  const acknowledged = page.waitForResponse(createEndpoint).then(response => {
    responseReceived = true;
    return response;
  });
  try {
    await form.getByRole('button', { name: 'Добавить комментарий' }).click();
    const thread = await created;
    const pin = page.locator(`.comment-pin[data-thread-id="${thread.id}"]`);
    await expect(pin).toBeVisible();
    await design.client.operation('design_delete_comment', {
      workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion,
    }, z.object({ deleted: z.literal(true) }));
    await expect(pin).toHaveCount(0);
    expect(responseReceived).toBe(false);
    release();
    const response = await acknowledged;
    expect(response.ok()).toBe(true);
    await response.finished();
    await expect(saving(page)).toHaveCount(0);
    await expect(pin).toHaveCount(0);
    await expect(card(page)).toHaveCount(0);
    expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);
    await page.mouse.click(point.x, point.y);
    await expect(form.getByRole('textbox')).toBeFocused();
  } finally {
    release();
  }
});

for (const accepted of [true, false]) {
  raceTest(`reopening a reply while it is saving keeps it locked and ${accepted ? 'acknowledges it exactly once' : 'retains it for retry after failure'}`, async ({ page, design, expectHttpResourceError }) => {
    const thread = await createComment(design, desktopBoard, 'hero-primary-control');
    const stream = page.waitForResponse(response => response.url().startsWith(`${design.controlOrigin}/api/events?`) && response.ok());
    await page.goto(canvasUrl(design));
    await stream;
    await commentTool(page).click();
    const pin = page.locator(`.comment-pin[data-thread-id="${thread.id}"]`);
    await pin.click();
    const discussion = card(page);
    const text = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
    const done = discussion.getByRole('button', { name: 'Закрыть комментарий', exact: true });
    const submit = discussion.getByRole('button', { name: 'Сохранить', exact: true });
    const body = 'Leave this reply with its uploaded proof';
    const file = 'reply-proof.png';
    const thumbnail = discussion.getByTestId('review-attachment-drafts').getByAltText(file);
    await text.fill(body);
    await discussion.getByRole('button', { name: 'Контекст и проверка' }).click();
    await discussion.locator('input[type=file]').setInputFiles({ name: file, mimeType: 'image/png', buffer: pixelImage });
    await expect(thumbnail).toBeVisible();
    await done.click();
    await pin.click();
    await expect(text).toHaveValue(body);
    await expect(thumbnail).toBeVisible();

    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(replyEndpoint, async route => {
      if (accepted) {
        const response = await route.fetch();
        await held;
        await route.fulfill({ response });
      } else {
        await held;
        await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Reply temporarily unavailable' } } });
      }
    }, { times: 1 });
    let requests = 0;
    page.on('request', request => {
      if (request.url().endsWith('/design_reply_comment') && request.method() === 'POST') requests += 1;
    });
    const started = page.waitForRequest(replyEndpoint);
    const response = page.waitForResponse(replyEndpoint);
    const published = discussion.locator('.thread-replies').getByText(body, { exact: true });
    try {
      await submit.click();
      await started;
      if (accepted) await expect(published).toBeVisible();
      await done.click();
      await expect(discussion).toHaveCount(0);
      await pin.click();
      await expect(text).toHaveAttribute('readonly', '');
      await expect(text).toHaveValue(body);
      await expect(thumbnail).toBeVisible();
      await expect(submit).toBeDisabled();
      await discussion.locator('form[data-review-composer]').evaluate(form => {
        if (form instanceof HTMLFormElement) form.requestSubmit();
      });
      if (accepted) await done.focus();
      release();
      const result = await response;
      expect(result.status()).toBe(accepted ? 200 : 503);
      if (!accepted) expectHttpResourceError(result);
      expect(await result.json()).toMatchObject({ ok: accepted });
      await expect(text).toBeEditable();
      if (accepted) {
        await expect(text).toHaveValue('');
        await expect(thumbnail).toHaveCount(0);
        await expect(published).toHaveCount(1);
        await expect(discussion.getByTestId('review-attachment-gallery').getByAltText(file)).toBeVisible();
        await expect(done).toBeFocused();
        expect(requests).toBe(1);
      } else {
        await expect(text).toHaveValue(body);
        await expect(thumbnail).toBeVisible();
        await expect(submit).toBeEnabled();
        expect(requests).toBe(1);
        await submit.click();
        await expect(published).toHaveCount(1);
        await expect(text).toHaveValue('');
        await expect(text).toBeFocused();
        expect(requests).toBe(2);
      }
    } finally {
      release();
    }
  });
}

test('after SSE deletes the open discussion the first click on the artboard starts a new draft', async ({ page, design }) => {
  const thread = await createComment(design, desktopBoard, 'hero-primary-control');
  const stream = page.waitForResponse(response => response.url().startsWith(`${design.controlOrigin}/api/events?`) && response.ok());
  await page.goto(canvasUrl(design));
  await stream;
  const tool = commentTool(page);
  await tool.click();
  const pin = page.locator(`.comment-pin[data-thread-id="${thread.id}"]`);
  await pin.click();
  const discussion = card(page);
  const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
  await reply.fill('Unsent reply to a discussion about to be removed');
  await discussion.getByRole('button', { name: 'Контекст и проверка' }).click();
  await discussion.locator('input[type=file]').setInputFiles({ name: 'deleted-draft.png', mimeType: 'image/png', buffer: pixelImage });
  await expect(discussion.getByAltText('deleted-draft.png')).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(thread.id);
  await design.client.operation('design_delete_comment', {
    workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion,
  }, z.object({ deleted: z.literal(true) }));
  await expect(pin).toHaveCount(0);
  await expect(discussion).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);
  const button = page.frameLocator('article.artboard.active [data-preview-layer="current"] iframe')
    .getByRole('button', { name: 'Start your workspace' });
  const point = await commentTargetPoint(button);
  await page.mouse.click(point.x, point.y);
  await expect(draft(page).getByRole('textbox')).toBeFocused();
});

for (const action of ['server deletion', 'stale list omission'] as const) {
  test(`a paginated source refresh checks a deep-linked reply draft after a ${action}`, async ({ page, design }) => {
    const first = await createComment(design, desktopBoard, 'hero-primary-control');
    const second = await createComment(design, desktopBoard, 'hero-primary-control');
    const newlyListed = await createComment(design, desktopBoard, 'hero-primary-control');
    const lastPage = await createComment(design, desktopBoard, 'hero-primary-control');
    const linked = await createComment(design, desktopBoard, 'hero-primary-control');
    const prefix = new Set([first.id, second.id]);
    const finalPage = heldCommentResponse();
    await page.route(commentsEndpoint, async route => {
      const { cursor, ...request } = z.object({ threadId: z.string().optional(), cursor: z.string().optional() })
        .passthrough().parse(route.request().postDataJSON());
      if (request.threadId) return route.continue();
      if (cursor) {
        finalPage.capture();
        await finalPage.held;
      }
      const response = await route.fetch({ postData: request });
      const { data } = z.object({ data: commentsSchema }).parse(await response.json());
      if (data.contentRevision !== design.contentRevision) prefix.add(newlyListed.id);
      const threads = data.threads.filter(({ thread }) =>
        prefix.has(thread.id) !== Boolean(cursor) && !(cursor && action === 'stale list omission' && thread.id === linked.id));
      const nextCursor = cursor ? undefined : 'unfetched-discussions';
      await route.fulfill({ response, json: { ok: true, data: { ...data, threads, nextCursor } } });
    });
    try {
      const url = new URL(canvasUrl(design));
      url.searchParams.set('threadId', linked.id);
      await page.goto(url.toString());
      const discussion = card(page);
      const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
      const body = 'Keep my reply to the discussion beyond the loaded pages';
      await expect(discussion).toHaveAttribute('data-thread-id', linked.id);
      await reply.fill(body);
      const pin = (id: string) => page.locator(`.comment-pin[data-thread-id="${id}"]`);
      await expect(pin(newlyListed.id)).toHaveCount(0);

      // The refreshed prefix has as many entries as the client asked to reload, and still excludes the link.
      const change = await fileChange(design.projectRoot, 'src/landing.html', source => source + '\n<!-- Unrelated source edit -->\n');
      await design.client.operation('design_apply_changes', {
        workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
        changeScope: { kind: 'project' }, changes: [change],
      }, applySchema);
      await expect(pin(newlyListed.id)).toBeVisible();
      await expect(discussion).toHaveAttribute('data-thread-id', linked.id);
      await expect(reply).toHaveValue(body);
      expect(new URL(page.url()).searchParams.get('threadId')).toBe(linked.id);

      if (action === 'stale list omission') {
        await finalPage.captured;
        const rechecked = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
          response.request().postDataJSON().threadId === linked.id);
        finalPage.release();
        await expect(pin(lastPage.id)).toBeVisible();
        expect((await rechecked).ok()).toBe(true);
        await expect(discussion).toHaveAttribute('data-thread-id', linked.id);
        await expect(reply).toHaveValue(body);
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(linked.id);
      } else {
        await design.client.operation('design_delete_comment', {
          workingCopyId: design.workingCopyId, threadId: linked.id, expectedThreadVersion: linked.threadVersion,
        }, z.object({ deleted: z.literal(true) }));
        await expect(discussion).toHaveCount(0);
        await expect(pin(linked.id)).toHaveCount(0);
        expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);
      }
    } finally {
      finalPage.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

function heldCommentResponse() {
  let capture = () => {};
  let release = () => {};
  const captured = new Promise<void>(resolve => { capture = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { capture, captured, held, release };
}

async function openPaginatedReply(page: Page, design: DesignScenario, options: {
  holdInitialLookup?: boolean;
  completeFirstPage?: boolean;
} = {}) {
  const first = await createComment(design, desktopBoard, 'hero-primary-control');
  const linked = await createComment(design, desktopBoard, 'hero-primary-control');
  const prefix = new Set([first.id]);
  const staleRead = heldCommentResponse();
  const finalPage = heldCommentResponse();
  const heldReads = new Map<string, ReturnType<typeof heldCommentResponse>>();
  const readCounts = new Map<string, number>();
  let returnMissingAs404 = false;
  let failRevalidation = false;
  let activePass = 0;
  let watchedRefresh: { id: string; cursor?: string } | undefined;
  if (options.holdInitialLookup) heldReads.set(linked.id, staleRead);
  await page.route(commentsEndpoint, async route => {
    const { cursor, ...request } = z.object({ threadId: z.string().optional(), cursor: z.string().optional() })
      .passthrough().parse(route.request().postDataJSON());
    const targetedId = request.threadId;
    const hold = targetedId ? heldReads.get(targetedId) : undefined;
    if (targetedId) {
      heldReads.delete(targetedId);
      readCounts.set(targetedId, (readCounts.get(targetedId) ?? 0) + 1);
    }
    if (cursor) {
      finalPage.capture();
      await finalPage.held;
    }
    const response = await route.fetch({ postData: request });
    if (targetedId) {
      if (hold) {
        hold.capture();
        await hold.held;
      }
      if (targetedId === linked.id && failRevalidation) {
        failRevalidation = false;
        await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Temporary failure' } } });
        return;
      }
      if (targetedId === linked.id && returnMissingAs404 && response.ok()) {
        const { data } = z.object({ data: commentsSchema }).parse(await response.json());
        if (!data.threads.length) {
          await route.fulfill({ status: 404, json: { ok: false, error: { code: 'not_found', message: 'Missing comment' } } });
          return;
        }
      }
      await route.fulfill({ response });
      return;
    }
    const { data } = z.object({ data: commentsSchema }).parse(await response.json());
    const threads = cursor ? [] : data.threads.filter(({ thread }) => prefix.has(thread.id));
    const nextCursor = cursor || options.completeFirstPage ? undefined : `active-pass-${++activePass}`;
    if (nextCursor && watchedRefresh && threads.some(({ thread }) => thread.id === watchedRefresh?.id))
      watchedRefresh.cursor = nextCursor;
    await route.fulfill({ response, json: { ok: true, data: { ...data, threads, nextCursor } } });
  });
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const url = new URL(canvasUrl(design));
  const useDeepLink = options.holdInitialLookup || options.completeFirstPage;
  if (useDeepLink) url.searchParams.set('threadId', linked.id);
  await page.goto(url.toString());
  await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
  const discussion = card(page);
  const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
  const draftBody = 'Unsent reply during pagination';
  const pin = (id: string) => page.locator(`.comment-pin[data-thread-id="${id}"]`);
  if (options.holdInitialLookup) {
    await staleRead.captured;
  } else {
    if (!useDeepLink) {
      await finalPage.captured;
      await commentTool(page).click();
      await emit({ action: 'created', threadId: linked.id });
      await pin(linked.id).click();
    }
    await expect(discussion).toHaveAttribute('data-thread-id', linked.id);
    await reply.fill(draftBody);
  }
  const waitForThreadRead = async (id: string) => {
    const response = await page.waitForResponse(candidate =>
      candidate.url().endsWith('/design_list_comments') && candidate.request().postDataJSON()?.threadId === id);
    expect(await response.finished()).toBeNull();
    return response;
  };
  return {
    linked, discussion, reply, draftBody, emit, pin, staleRead, finalPage,
    async finishActivePages() {
      const finished = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
        Boolean(response.request().postDataJSON()?.cursor) && response.ok());
      finalPage.release();
      expect(await (await finished).finished()).toBeNull();
    },
    async refreshWithThread(id: string) {
      const watch: NonNullable<typeof watchedRefresh> = { id };
      watchedRefresh = watch;
      const finished = page.waitForResponse(response => response.ok() && response.url().endsWith('/design_list_comments') &&
        Boolean(watch.cursor) && response.request().postDataJSON()?.cursor === watch.cursor);
      await emit({ action: 'updated' });
      expect(await (await finished).finished()).toBeNull();
      watchedRefresh = undefined;
    },
    waitForThreadRead,
    readCount(id: string) { return readCounts.get(id) ?? 0; },
    includeInActivePages(id: string) { prefix.add(id); },
    holdThreadRead(id: string) {
      const hold = heldCommentResponse();
      heldReads.set(id, hold);
      return hold;
    },
    reportMissingAs404() { returnMissingAs404 = true; },
    failNextRevalidation() { failRevalidation = true; },
    async startTargetedRead() {
      heldReads.set(linked.id, staleRead);
      await emit({ action: 'updated', threadId: linked.id });
      await staleRead.captured;
    },
    async refreshPrefix() {
      const nextPrefixThread = await createComment(design, desktopBoard, 'hero-primary-control');
      prefix.add(nextPrefixThread.id);
      await emit({ action: 'updated' });
      await expect(pin(nextPrefixThread.id)).toBeVisible();
    },
    async releaseTargetedRead() {
      const response = waitForThreadRead(linked.id);
      staleRead.release();
      await response;
    },
  };
}

for (const readDuringFinalPage of [false, true]) {
  test(`a late targeted read started ${readDuringFinalPage ? 'during' : 'before'} the final page cannot restore a deleted thread`, async ({ page, design }) => {
    const fixture = await openPaginatedReply(page, design);
    const { linked, discussion, reply, pin, emit, staleRead, finalPage } = fixture;
    try {
      if (readDuringFinalPage) await finalPage.captured;
      await fixture.startTargetedRead();
      if (!readDuringFinalPage) await fixture.refreshPrefix();
      // The test stream deliberately omits the real deletion event.
      await design.client.operation('design_delete_comment', {
        workingCopyId: design.workingCopyId, threadId: linked.id, expectedThreadVersion: linked.threadVersion,
      }, z.object({ deleted: z.literal(true) }));
      await expect(reply).toHaveValue(fixture.draftBody);
      await fixture.finishActivePages();
      await expect(discussion).toHaveCount(0);
      await expect(pin(linked.id)).toHaveCount(0);
      expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);

      await fixture.releaseTargetedRead();
      const fresh = await createComment(design, desktopBoard, 'hero-primary-control');
      fixture.includeInActivePages(fresh.id);
      await emit({ action: 'updated', threadId: fresh.id });
      await expect(pin(fresh.id)).toBeVisible();
      await fixture.refreshWithThread(fresh.id);
      await expect(pin(linked.id)).toHaveCount(0);
      await expect(discussion).toHaveCount(0);
      expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);

      await page.locator('.comment-list-toggle').click();
      await page.getByTestId('discussions-panel').locator(`.discussion-row[data-thread-id="${fresh.id}"] .discussion-row-body`).click();
      await expect(discussion).toHaveAttribute('data-thread-id', fresh.id);
      await expect(reply).toHaveValue('');
    } finally {
      staleRead.release();
      finalPage.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const confirmBetweenPages of [false, true]) {
  test(`SSE confirmation ${confirmBetweenPages ? 'between pages' : 'during the final page'} survives a late targeted read and cursor exhaustion`, async ({ page, design }) => {
    const fixture = await openPaginatedReply(page, design);
    const { linked, discussion, reply, pin, emit, staleRead, finalPage } = fixture;
    try {
      await fixture.startTargetedRead();
      if (confirmBetweenPages) await fixture.refreshPrefix();
      await finalPage.captured;

      const body = 'New reply from the live event stream';
      const updated = await design.client.operation('design_reply_comment', {
        workingCopyId: design.workingCopyId, threadId: linked.id, expectedThreadVersion: linked.threadVersion, body,
      }, threadSchema);
      await emit({ action: 'replied', threadId: updated.id, thread: updated });
      await expect(discussion.getByText(body)).toBeVisible();
      await fixture.releaseTargetedRead();

      const fresh = await createComment(design, desktopBoard, 'hero-primary-control');
      await emit({ action: 'created', threadId: fresh.id, thread: fresh });
      await expect(pin(fresh.id)).toBeVisible();
      const revalidated = Promise.all([fixture.waitForThreadRead(linked.id), fixture.waitForThreadRead(fresh.id)]);
      await fixture.finishActivePages();
      await revalidated;
      await expect(pin(fresh.id)).toBeVisible();
      await expect(discussion.getByText(body)).toBeVisible();
      await expect(reply).toHaveValue(fixture.draftBody);
      expect(new URL(page.url()).searchParams.get('threadId')).toBe(linked.id);
    } finally {
      staleRead.release();
      finalPage.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('a deep-link lookup started before exhaustion cannot revive a thread deleted on the server', async ({ page, design }) => {
  const fixture = await openPaginatedReply(page, design, { holdInitialLookup: true });
  const { linked, discussion, pin, emit, staleRead, finalPage } = fixture;
  try {
    await design.client.operation('design_delete_comment', {
      workingCopyId: design.workingCopyId, threadId: linked.id, expectedThreadVersion: linked.threadVersion,
    }, z.object({ deleted: z.literal(true) }));
    await finalPage.captured;
    await fixture.finishActivePages();
    await fixture.releaseTargetedRead();

    const fresh = await createComment(design, desktopBoard, 'hero-primary-control');
    fixture.includeInActivePages(fresh.id);
    await emit({ action: 'created', threadId: fresh.id, thread: fresh });
    if (await commentTool(page).getAttribute('aria-pressed') === 'false') await commentTool(page).click();
    await expect(pin(fresh.id)).toBeVisible();
    await expect(pin(linked.id)).toHaveCount(0);
    await expect(discussion).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]threadId=/);
    expect(fixture.readCount(linked.id)).toBe(2);
  } finally {
    staleRead.release();
    finalPage.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a fresh deep-link lookup can open a thread absent from the completed list', async ({ page, design }) => {
  const fixture = await openPaginatedReply(page, design, { completeFirstPage: true });
  await expect(fixture.discussion).toHaveAttribute('data-thread-id', fixture.linked.id);
  expect(fixture.readCount(fixture.linked.id)).toBe(1);
});

async function createOversizedThread(design: DesignScenario, linked: z.infer<typeof threadSchema>) {
  let receive: (event: Extract<WorkspaceEvent, { type: 'review_changed' }>) => void = () => {};
  const notification = new Promise<Extract<WorkspaceEvent, { type: 'review_changed' }>>(resolve => { receive = resolve; });
  const unsubscribe = design.workspace.onChange(event => {
    if (event.type === 'review_changed' && event.action === 'created' && event.workingCopyId === design.workingCopyId)
      receive(event);
  });
  try {
    const thread = await design.client.operation('design_create_comment', {
      workingCopyId: design.workingCopyId, target: linked.target, changeScope: linked.changeScope,
      observed: linked.observed, body: 'Oversized live comment ' + 'x'.repeat(66 * 1024),
    }, threadSchema);
    const event = await notification;
    expect(event.threadId).toBe(thread.id);
    expect(event.thread).toBeUndefined();
    return thread.id;
  } finally {
    unsubscribe();
  }
}

for (const readAfterExhaustion of [false, true]) {
  test(`an oversized ID-only SSE creation survives when its read resolves ${readAfterExhaustion ? 'after' : 'before'} exhaustion`, async ({ page, design }) => {
    const fixture = await openPaginatedReply(page, design);
    const id = await createOversizedThread(design, fixture.linked);
    const firstRead = fixture.holdThreadRead(id);
    let recheck: ReturnType<typeof fixture.holdThreadRead> | undefined;
    try {
      await fixture.emit({ action: 'created', threadId: id });
      await firstRead.captured;
      recheck = fixture.holdThreadRead(id);
      if (!readAfterExhaustion) {
        const response = fixture.waitForThreadRead(id);
        firstRead.release();
        await response;
        await expect(fixture.pin(id)).toBeVisible();
      }

      await fixture.finalPage.captured;
      await fixture.finishActivePages();
          if (readAfterExhaustion) {
        await expect(fixture.pin(id)).toHaveCount(0);
        const response = fixture.waitForThreadRead(id);
        firstRead.release();
        await response;
      }
      await expect.poll(() => fixture.readCount(id)).toBe(2);
      await recheck.captured;
      const response = fixture.waitForThreadRead(id);
      recheck.release();
      await response;
      await expect(fixture.pin(id)).toBeVisible();
      expect(fixture.readCount(id)).toBe(2);
    } finally {
      firstRead.release();
      recheck?.release();
      fixture.finalPage.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const status of [404, 200, 503] as const) {
  test(`an unfetched live reply is revalidated after exhaustion with HTTP ${status}`, async ({ page, design }) => {
    const fixture = await openPaginatedReply(page, design);
    const { linked, discussion, reply, pin, emit, finalPage } = fixture;
    const body = 'Live reply before the last page request';
    const updated = await design.client.operation('design_reply_comment', {
      workingCopyId: design.workingCopyId, threadId: linked.id, expectedThreadVersion: linked.threadVersion, body,
    }, threadSchema);
    await emit({ action: 'replied', threadId: updated.id, thread: updated });
    await expect(discussion.getByText(body)).toBeVisible();
    if (status === 404) {
      await design.client.operation('design_delete_comment', {
        workingCopyId: design.workingCopyId, threadId: updated.id, expectedThreadVersion: updated.threadVersion,
      }, z.object({ deleted: z.literal(true) }));
      fixture.reportMissingAs404();
    } else if (status === 503) {
      fixture.failNextRevalidation();
    }

    const recheck = fixture.holdThreadRead(linked.id);
    try {
      await finalPage.captured;
      await fixture.finishActivePages();
      await recheck.captured;
      await expect(reply).toHaveValue(fixture.draftBody);
      await expect(pin(linked.id)).toBeVisible();
      await reply.focus();
      const response = fixture.waitForThreadRead(linked.id);
      recheck.release();
      const checked = await response;
      expect(checked.status()).toBe(status);
      if (status === 404) {
        await expect(discussion).toHaveCount(0);
        await expect(pin(linked.id)).toHaveCount(0);
        await expect(reply).toHaveCount(0);
        expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);
      } else {
        await expect(discussion.getByText(body)).toBeVisible();
        await expect(reply).toHaveValue(fixture.draftBody);
        await expect(reply).toBeFocused();
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(linked.id);
      }
      expect(fixture.readCount(linked.id)).toBe(2);
    } finally {
      recheck.release();
      finalPage.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const missingStatus of [404, 200] as const) {
  test(`a buffered reply triggers one follow-up after revalidation finds the thread missing with HTTP ${missingStatus}`, async ({ page, design }) => {
    const fixture = await openPaginatedReply(page, design);
    const { linked, discussion, reply, pin, emit, finalPage } = fixture;
    const body = 'Reply buffered before the thread was deleted';
    const updated = await design.client.operation('design_reply_comment', {
      workingCopyId: design.workingCopyId, threadId: linked.id, expectedThreadVersion: linked.threadVersion, body,
    }, threadSchema);
    // The browser sees the creation while the reply and deletion stay off its event stream.
    await emit({ action: 'created', threadId: linked.id, thread: linked });
    await design.client.operation('design_delete_comment', {
      workingCopyId: design.workingCopyId, threadId: updated.id, expectedThreadVersion: updated.threadVersion,
    }, z.object({ deleted: z.literal(true) }));
    if (missingStatus === 404) fixture.reportMissingAs404();

    const recheck = fixture.holdThreadRead(linked.id);
    let followUp: ReturnType<typeof fixture.holdThreadRead> | undefined;
    try {
      await finalPage.captured;
      await fixture.finishActivePages();
      await recheck.captured;
      followUp = fixture.holdThreadRead(linked.id);
      await emit({ action: 'replied', threadId: updated.id, thread: updated });
      await expect(discussion.getByText(body)).toBeVisible();
      await expect(reply).toHaveValue(fixture.draftBody);
      const initial = fixture.waitForThreadRead(linked.id);
      recheck.release();
      expect((await initial).status()).toBe(missingStatus);

      await expect.poll(() => fixture.readCount(linked.id)).toBe(3);
      await followUp.captured;
      await expect(pin(linked.id)).toBeVisible();
      const confirmed = fixture.waitForThreadRead(linked.id);
      followUp.release();
      expect((await confirmed).status()).toBe(missingStatus);
      await expect(discussion).toHaveCount(0);
      await expect(pin(linked.id)).toHaveCount(0);
      expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);
      expect(fixture.readCount(linked.id)).toBe(3);
    } finally {
      recheck.release();
      followUp?.release();
      finalPage.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`point and area gestures track live iframe zoom in ${theme} theme`, async ({ page, design }, info) => {
    await page.addInitScript(value => localStorage.setItem('helpra-design-ui-theme', value), theme);
    await page.goto(canvasUrl(design));
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const board = page.locator(`article[data-artboard-id="${desktopBoard}"]`);
    const host = board.locator('[data-preview-layer="current"]:not([data-preview-entering])');
    await expect(host.locator('iframe').contentFrame().locator('[data-design-id="hero-title"]')).toBeVisible();
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    const form = draft(page);
    const tool = commentTool(page);
    for (const zoom of [0.5, 0.73, 1, 1.5]) {
      await zoomTo(page, zoom);
      await tool.click();
      const workspace = await bounds(page.locator('.workspace'));
      const frame = await bounds(host);
      const x = Math.min(frame.x + frame.width * 0.8, workspace.x + workspace.width - 29);
      const y = Math.min(frame.y + frame.height * 0.78, workspace.y + workspace.height - 84);
      await expect.poll(() => page.evaluate(({ x, y }) =>
        document.elementFromPoint(x, y)?.matches('[data-comment-pick]'), { x, y })).toBe(true);
      await page.mouse.click(x, y);
      await form.getByRole('textbox').fill(`Point at ${zoom * 100}%`);
      await expect(form.getByRole('button', { name: 'Добавить комментарий' })).toBeEnabled();
      await form.getByRole('textbox').press('Escape');
      await expect(tool).toHaveAttribute('aria-pressed', 'false');
    }

    const area = page.getByRole('toolbar', { name: 'Инструменты редактора' }).getByRole('button', { name: 'Область' });
    await area.click();
    await expect(area).toHaveAttribute('aria-pressed', 'true');
    const frame = await bounds(host);
    const workspace = await bounds(page.locator('.workspace'));
    const x = Math.min(frame.x + frame.width * 0.8, workspace.x + workspace.width - 28);
    const y = Math.min(frame.y + frame.height * 0.75, workspace.y + workspace.height - 84);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 85, y - 54, { steps: 4 });
    await expect(host.locator('.region-rect')).toBeVisible();
    await page.mouse.up();
    await expect(page.locator('.comment-area-outline')).toBeVisible();
    await form.getByRole('textbox').fill(`Area at 150% in ${theme}`);
    const sidebar = page.locator('.comment-list-toggle');
    await sidebar.click();
    await expect(form.getByRole('textbox')).toHaveValue(`Area at 150% in ${theme}`);
    await sidebar.click();
    const submit = form.getByRole('button', { name: 'Добавить комментарий' });
    await expect(submit).toBeEnabled();
    const saved = page.waitForResponse(createEndpoint);
    await submit.click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    const thread = threadSchema.parse((await response.json()).data);
    expect(thread.target).toMatchObject({ artboardId: desktopBoard, kind: 'region' });
    expect(thread.target.rect?.width).toBeCloseTo(85 / 1.5, 0);
    expect(thread.target.rect?.height).toBeCloseTo(54 / 1.5, 0);
    expect(thread.messages[0]?.attachments).toHaveLength(1);
    const popup = card(page);
    await expect(popup).toHaveAttribute('data-thread-id', thread.id);
    await expect(popup).toBeInViewport({ ratio: 1 });
    await expectCompactPopup(popup, theme, 'lift');
    const close = popup.getByRole('button', { name: 'Закрыть комментарий', exact: true });
    await expect(close).toHaveClass(/\bbutton ghost\b/);
    await expect(close).toHaveAttribute('data-tooltip', 'Закрыть комментарий');
    expect(await close.getAttribute('title')).toBeNull();
    const popupBox = await bounds(popup);
    expect(popupBox.x + popupBox.width).toBeLessThan(x);
    await popup.screenshot({ path: info.outputPath(`saved-area-${theme}.png`), animations: 'disabled' });
  });
}
