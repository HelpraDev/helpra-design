import { join } from 'node:path';
import sharp from 'sharp';
import type { Locator } from '@playwright/test';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { agentDeliveryReceiptSchema } from '../../src/contracts/agent-delivery.js';
import { canvasUrl, openComment, saveComment } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { commentsSchema, threadSchema } from './comments.js';
import { expect, test as base } from './fixture.js';
import { captureErrors } from './startup-splash-helpers.js';

const test = base.extend<{ browserErrors: void }>({
  browserErrors: [async ({ page }, use) => {
    const errors = captureErrors(page);
    await use();
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  }, { auto: true }],
});

async function expectStatusGap(content: Locator, status: Locator) {
  await expect(status).toBeVisible();
  const [contentBox, statusBox] = await Promise.all([content.boundingBox(), status.boundingBox()]);
  if (!contentBox || !statusBox) throw new Error('Missing comment content or delivery status');
  expect(statusBox.y - contentBox.y - contentBox.height).toBeCloseTo(8, 0);
}

for (const [theme, language] of [['dark', 'ru'], ['light', 'en']] as const) {
  test(`thread delivery has 8px above statuses after text and attachments in ${theme} ${language}`, async ({ design, page }, info) => {
    await installHost(page, theme, language, async () => ({ delivered: true }));
    await page.goto(canvasUrl(design));
    await saveComment(page, await openComment(page), 'Message with a delivery status', 'send');
    const card = page.locator('.canvas-thread-popup');
    const root = card.locator('.thread-primary-message');
    const delivered = '[data-delivery-status="accepted"], [data-delivery-status="delivered"]';
    await expectStatusGap(root.locator('.message > p'), root.locator(delivered));

    await card.getByRole('button', { name: language === 'ru' ? 'Контекст и проверка' : 'Context and validation' }).click();
    const image = await sharp({ create: { width: 124, height: 58, channels: 3, background: '#76665e' } }).png().toBuffer();
    await card.locator('input[type=file]').setInputFiles({ name: 'preview.png', mimeType: 'image/png', buffer: image });
    const submit = card.locator('footer button[type=submit]');
    await expect(submit).toBeEnabled();
    // The expanded popup can animate its height after the attachment is ready.
    // Finish that layout change before scrolling the footer into the pointer's reach.
    await card.evaluate(async popup => {
      await Promise.allSettled(popup.getAnimations().map(animation => animation.finished));
    });
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeInViewport({ ratio: 1 });
    await submit.click();
    const reply = card.locator('.thread-replies .message');
    await expectStatusGap(reply.getByTestId('review-attachment-gallery'), reply.locator(delivered));
    await card.getByRole('button', { name: language === 'ru' ? 'Контекст и проверка' : 'Context and validation' }).click();
    const file = `thread-delivery-gap-${theme}-${language}.png`;
    const dir = process.env.HELPRA_HOME_CAPTURE_DIR;
    await card.screenshot({ path: dir ? join(dir, file) : info.outputPath(file), animations: 'disabled' });
  });
}

for (const [theme, language, delivered] of [['dark', 'ru', true], ['light', 'en', false]] as const) {
  test(`the open thread retains ${delivered ? 'confirmed delivery' : 'delivery failure'} in ${theme} ${language}`, async ({ design, page }, info) => {
    let finish = () => {};
    const delivery = new Promise<void>(resolve => { finish = resolve; });
    await installHost(page, theme, language, async () => {
      await delivery;
      return { delivered };
    });
    // An initial empty receipt list can race with creation of the delivery record.
    const statuses = '**/api/working-copies/*/comments/*/dispatches';
    const stubStaleStatuses = () => page.route(statuses, route => route.fulfill({ json: { ok: true, data: [] } }));
    await stubStaleStatuses();
    const ru = language === 'ru';
    const sending = ru ? 'Отправляется…' : 'Sending…';
    const settled = delivered ? 'Отправлено · Desktop' : 'Delivery failed';

    try {
      await page.goto(canvasUrl(design));
      const id = await saveComment(page, await openComment(page), 'Check immediate delivery', 'send');
      const card = page.locator('.canvas-thread-popup');
      const footer = card.locator('footer');
      const rootMessage = card.locator('.thread-primary-message');
      const submit = footer.locator('button[type=submit]');
      await expect(card).toHaveAttribute('data-thread-id', id);
      await expect(rootMessage.getByText(sending, { exact: true })).toBeVisible();
      await expect(footer.getByRole('status')).toHaveCount(0);
      await expect(submit).toBeDisabled();

      const { workingCopyId, client } = design;
      const comments = await client.operation('design_list_comments', { workingCopyId, threadId: id, waitForOriginals: false }, commentsSchema);
      const original = comments.threads[0]?.thread;
      if (!original) throw new Error('Missing saved thread');
      const addReply = (version: number, body: string) => client.operation('design_reply_comment', {
        workingCopyId, threadId: id, expectedThreadVersion: version, body,
      }, threadSchema);
      const updated = await addReply(original.threadVersion, 'Reply received while sending');
      await expect(card.getByText('Reply received while sending')).toBeVisible();
      await expect(rootMessage.getByText(sending, { exact: true })).toBeVisible();

      finish();
      await expect(rootMessage.getByText(settled, { exact: true })).toBeVisible();
      const acknowledged = await addReply(updated.threadVersion, 'Reply received after acknowledgement');
      await expect(card.getByText('Reply received after acknowledgement')).toBeVisible();
      await expect(rootMessage.getByText(settled, { exact: true })).toBeVisible();
      await expect(footer.getByRole('status')).toHaveCount(0);
      await expect(submit).toBeDisabled();
      const captureDir = process.env.HELPRA_HOME_CAPTURE_DIR;
      const capture = async (state: string) => {
        const filename = ['thread-reply', theme, language, state].join('-') + '.png';
        await card.screenshot({ path: captureDir ? join(captureDir, filename) : info.outputPath(filename), animations: 'disabled' });
      };
      await capture('empty');
      const before = await submit.boundingBox();
      await card.getByRole('textbox').fill('Reply ready to send');
      await expect(submit).toBeEnabled();
      expect(await submit.boundingBox()).toEqual(before);
      await capture('ready');
      await card.getByRole('textbox').clear();
      await expect(submit).toBeDisabled();

      await page.unroute(statuses);
      // The card must also read the persisted result on a fresh page.
      await page.goto(canvasUrl(design) + '&threadId=' + id);
      await expect(rootMessage.getByText(settled, { exact: true })).toBeVisible();

      await stubStaleStatuses();
      const staleRead = page.waitForResponse(statuses);
      await addReply(acknowledged.threadVersion, 'Refresh of a reopened thread');
      expect(await (await staleRead).json()).toEqual({ ok: true, data: [] });
      await expect(card.getByText('Refresh of a reopened thread')).toBeVisible();
      await expect(rootMessage.getByText(settled, { exact: true })).toBeVisible();
    } finally { finish(); }
  });
}

test('reply actions remain visible and let users select delivery while the reply is empty', async ({ design, page }) => {
  await installHost(page, 'light', 'en', async () => ({ delivered: true }));
  await page.goto(canvasUrl(design));
  await saveComment(page, await openComment(page), 'Saved thread with an empty reply');
  const card = page.locator('.canvas-thread-popup');
  const footer = card.locator('footer');
  const actions = footer.locator('.comment-delivery-actions');
  const icons = footer.locator('.thread-status-actions');
  const input = card.getByRole('textbox');
  const submit = actions.locator('button[type=submit]');
  const options = actions.getByRole('button', { name: 'Delivery options', exact: true });

  await expectCompactPopup(card, 'light', 'lift');
  await expect(footer.getByRole('status')).toHaveCount(0);
  await expect(icons.getByRole('button')).toHaveCount(4);
  await expect(icons.getByTestId('review-attach-button')).toBeVisible();
  await expect(submit).toBeDisabled();
  await options.click();
  await page.getByRole('menuitemradio', { name: 'Add to pool', exact: true }).click();
  await expect(submit).toHaveText('Add to pool');
  await expect(submit).toBeDisabled();
  await options.click();
  await page.getByRole('menuitemradio', { name: 'Save', exact: true }).click();
  await expect(submit).toHaveText('Save');
  await expect(submit).toBeDisabled();
  await input.fill('Reply draft');
  await expect(submit).toBeEnabled();
  await input.clear();
  await expect(submit).toBeDisabled();
  let release = () => {};
  const upload = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/operations/design_upload_review_attachment', async route => {
    await upload;
    await route.continue();
  }, { times: 1 });
  try {
    await card.locator('input[type=file]').setInputFiles({
      name: 'attachment.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64'),
    });
    await expect(input).toHaveValue('');
    await expect(submit).toBeEnabled();
    release();
    await expect(submit).toBeEnabled();
    const preview = card.getByTestId('review-attachment-drafts').getByAltText('attachment.png');
    await expect(preview).toHaveJSProperty('naturalWidth', 1);
  } finally { release(); }
});

for (const [theme, language] of [['dark', 'ru'], ['light', 'en']] as const) {
  test(`a pooled comment shows queued, sending and delivered under the message in ${theme} ${language}`, async ({ design, page }, info) => {
    let finish = () => {};
    const delivery = new Promise<void>(resolve => { finish = resolve; });
    const ru = language === 'ru';
    const queued = ru ? 'В пуле' : 'Queued';
    const sending = ru ? 'Отправляется…' : 'Sending…';
    await installHost(page, theme, language, async () => {
      await delivery;
      return { delivered: true };
    });
    try {
      await page.goto(canvasUrl(design));
      const id = await saveComment(page, await openComment(page), 'Pooled delivery in an open thread');
      const card = page.locator('.canvas-thread-popup');
      const footer = card.locator('footer');
      await expect(card).toHaveAttribute('data-thread-id', id);
      await footer.getByRole('button', { name: ru ? 'Добавить в пул' : 'Add to pool', exact: true }).click();
      const message = card.locator('.thread-primary-message');
      await expectStatusGap(message.locator('.message > p'), message.locator('.comment-pool-message').filter({ hasText: queued }));
      await page.getByRole('button', { name: ru ? 'Отправить пул агенту (1)' : 'Send queued comments (1)' }).click();
      const progress = message.locator('[data-delivery-status="sending"]');
      await expect(progress.getByRole('status')).toHaveText(sending);
      await expect(message.getByText(queued, { exact: true })).toHaveCount(0);
      await expectStatusGap(message.locator('.message > p'), progress);
      const file = `thread-pool-sending-${theme}-${language}.png`;
      const directory = process.env.HELPRA_HOME_CAPTURE_DIR;
      await card.screenshot({ path: directory ? join(directory, file) : info.outputPath(file), animations: 'disabled' });
      await expect(footer.getByRole('status')).toHaveCount(0);
      const statuses = '**/api/working-copies/*/comments/' + id + '/dispatches';
      await page.route(statuses, route => route.fulfill({ json: { ok: true, data: [] } }), { times: 1 });
      const firstRead = page.waitForResponse(statuses);
      finish();
      expect(await (await firstRead).json()).toEqual({ ok: true, data: [] });
      await expect(message.getByText(ru ? 'Отправлено · Desktop' : 'Sent · Desktop', { exact: true })).toBeVisible();
      await expect(card).toHaveAttribute('data-thread-id', id);
    } finally { finish(); }
  });
}

test('keeps a 220-character T3 title accessible in the thread without widening the footer', async ({ design, page }) => {
  await installHost(page, 'light', 'en', async () => ({ delivered: true }));
  await page.goto(canvasUrl(design));
  const threadId = await saveComment(page, await openComment(page), 'Accepted T3 comment');
  const { workingCopyId, client } = design;
  const comments = await client.operation('design_list_comments', { workingCopyId, threadId, waitForOriginals: false }, commentsSchema);
  const messageId = comments.threads[0]?.thread.messages[0]?.id;
  const title = 'W'.repeat(220);
  const dispatch = agentDeliveryReceiptSchema.parse({
    schemaVersion: 2, dispatchId: 'dsp_' + '1'.repeat(32), messageId, updatedAt: new Date().toISOString(), attempt: 1,
    destination: { providerId: 't3code', instanceId: 't3-local', targetRef: 't3code:thread:fixture' },
    targetLabel: title, delivery: { phase: 'settled', status: 'accepted', retryable: false },
  });
  await page.route('**/api/working-copies/*/comments/' + threadId + '/dispatches',
    route => route.fulfill({ json: { ok: true, data: [{ messageId, dispatch }] } }));
  await page.goto(canvasUrl(design) + '&threadId=' + threadId);
  const card = page.locator('.canvas-thread-popup');
  const footer = card.locator('footer');
  const label = 'Accepted · T3 Code · ' + title;
  const hasRoomForActions = () => footer.evaluate(element => {
    const iconGroup = element.querySelector('.thread-status-actions')?.getBoundingClientRect();
    const summary = element.querySelector('.comment-delivery-actions')?.getBoundingClientRect();
    return Boolean(iconGroup && summary && summary.left >= iconGroup.right &&
      summary.top < iconGroup.bottom && element.scrollWidth === element.clientWidth);
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect(card.locator('.thread-primary-message').getByText(label, { exact: true })).toBeVisible();
    await expect(footer.getByText(label, { exact: true })).toHaveCount(0);
    await expect.poll(hasRoomForActions).toBe(true);
  }
});

test('shows the older failure after a batch reservation ends, then shows the reply in the pool', async ({ design, page }) => {
  await installHost(page, 'dark', 'en', async () => ({ delivered: true }));
  await page.goto(canvasUrl(design));
  const threadId = await saveComment(page, await openComment(page), 'Root for a retried reply');
  const { workingCopyId, client } = design;
  const comments = await client.operation('design_list_comments', { workingCopyId, threadId, waitForOriginals: false }, commentsSchema);
  const threadVersion = comments.threads[0]?.thread.threadVersion;
  if (!threadVersion) throw new Error('Missing stored thread');
  const reply = await client.operation('design_reply_comment', { workingCopyId, threadId,
    expectedThreadVersion: threadVersion, body: 'Reply previously failed' }, threadSchema);
  const messageId = reply.messages.at(-1)?.id;
  const dispatch = {
    schemaVersion: 2, messageId, attempt: 1,
    destination: { providerId: 'host', instanceId: 'desktop-host', targetRef: 'fixture-chat' },
    targetLabel: 'Desktop',
  };
  const pending = agentDeliveryReceiptSchema.parse({ ...dispatch, dispatchId: 'dsp_' + '2'.repeat(32),
    updatedAt: '2026-12-04T12:00:00.000Z', delivery: { phase: 'sending' } });
  const failed = agentDeliveryReceiptSchema.parse({ ...dispatch, dispatchId: 'dsp_' + '3'.repeat(32),
    updatedAt: '2026-12-04T11:59:00.000Z', delivery: { phase: 'settled', status: 'failed', retryable: true } });
  let receipt = pending;
  await page.route('**/api/working-copies/*/comments/' + threadId + '/dispatches',
    route => route.fulfill({ json: { ok: true, data: [{ messageId, dispatch: receipt }] } }));
  await page.goto(canvasUrl(design) + '&threadId=' + threadId);
  const card = page.locator('.canvas-thread-popup');
  const footer = card.locator('footer');
  const message = card.locator('.thread-replies .message').filter({ hasText: 'Reply previously failed' });
  await expect(message.getByText('Sending…', { exact: true })).toBeVisible();
  receipt = failed;
  await expect(footer.getByRole('status')).toHaveCount(0);
  await expect(message.getByRole('alert')).toHaveText('Delivery failed');
  await footer.locator('.thread-status-actions').getByRole('button', { name: 'Add to pool', exact: true }).click();
  await expect(footer.getByRole('button', { name: 'Remove from pool', exact: true })).toBeVisible();
  await expect(message.getByText('Queued', { exact: true })).toBeVisible();
  await expect(message.getByRole('alert')).toHaveText('Delivery failed');
});
