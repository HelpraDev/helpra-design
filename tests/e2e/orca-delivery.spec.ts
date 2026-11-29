import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { test, expect } from './fixture.js';
import { fakeOrca } from '../fixtures/orca.js';
import { pickCommentTarget } from '../ui/comment-target.js';
import type { Locator, Page, TestInfo } from '@playwright/test';

const orca = fakeOrca();
test.use({
  userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(orca.run); },
});

test.beforeEach(({ design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, active: true, agentOpen: true, targetRef: 'term_fixture', fail: false, sent: [] });
});

async function expectInlineComposerActions(page: Page, composer: Locator, submitName: string, testInfo: TestInfo) {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing test viewport');
  const delivery = composer.locator('.agent-delivery-controls');
  const submit = composer.getByRole('button', { name: submitName, exact: true });
  try {
    for (const width of [viewport.width, 320]) {
      await page.setViewportSize({ ...viewport, width });
      await expect(delivery.getByRole('button', { name: 'Выбрать IDE' })).toBeVisible();
      await expect(composer.locator('.comment-avatar')).toHaveCount(0);
      await expect.poll(async () => {
        const [left, right] = await Promise.all([delivery.boundingBox(), submit.boundingBox()]);
        return left !== null && right !== null && left.x + left.width <= right.x
          && Math.abs(left.y + left.height / 2 - right.y - right.height / 2) < 1
          && right.x + right.width <= width;
      }).toBe(true);
      await composer.screenshot({ path: testInfo.outputPath(`${submitName}-${width}.png`) });
      if (width === 320) {
        const trigger = delivery.getByRole('button', { name: 'Выбрать IDE' });
        await trigger.click();
        const popup = page.locator('.agent-delivery-popover');
        const option = popup.getByRole('radio', { name: 'Orca Demo agent' });
        await expect(option).toBeVisible();
        await expect.poll(async () => {
          const box = await popup.boundingBox();
          return box !== null && box.x >= 0 && box.x + box.width <= width
            && box.y >= 0 && box.y + box.height <= viewport.height;
        }).toBe(true);
        await page.screenshot({ path: testInfo.outputPath('composer-picker-320.png') });
        await option.click();
        await expect(popup).toBeHidden();
      }
    }
  } finally {
    await page.setViewportSize(viewport);
  }
}

test('active Orca agent, disabled checkbox, selection, failed delivery, and retry use real UI endpoints', async ({ design, page }, testInfo) => {
  orca.state.agentOpen = false;
  await page.goto(design.controlOrigin);
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(indicator).toHaveAttribute('data-ide-status', 'none');
  await expect(indicator).toHaveAttribute('data-tooltip', 'IDE не обнаружены');
  orca.state.agentOpen = true;
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  await indicator.click();
  const picker = page.getByTestId('ide-picker-popover');
  await expect(picker.getByRole('radio', { name: 'Orca Demo agent' })).toHaveAttribute('aria-checked', 'true');
  await picker.getByRole('radio', { name: 'Orca Demo agent' }).click();
  await expect(picker).toBeHidden();
  const artboardUrl = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`;
  await page.goto(artboardUrl);
  const frame = page.frameLocator('article.artboard.active iframe');
  const button = frame.getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(button).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const clickCommentTarget = async () => {
    const bounds = await button.boundingBox();
    if (!bounds) throw new Error('Missing comment target');
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  };
  await clickCommentTarget();
  const composer = page.locator('.canvas-comment-composer');
  const send = composer.getByRole('checkbox', { name: 'Отправить агенту' });
  await expect(send).toBeChecked();
  await expectInlineComposerActions(page, composer, 'Добавить комментарий', testInfo);
  await composer.getByRole('button', { name: 'Выбрать IDE' }).click();
  await expect(page.getByRole('radio', { name: 'Orca Demo agent' })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('radio', { name: 'Orca Demo agent' }).click();
  await send.uncheck();
  await composer.getByRole('textbox', { name: 'Текст комментария' }).fill('Keep this note on the canvas');
  await composer.getByRole('button', { name: 'Добавить комментарий' }).click();
  await expect(composer).toHaveCount(0);
  await expect(page.locator('.comment-pin')).toHaveCount(1);
  expect(orca.state.sent).toHaveLength(0);

  orca.state.fail = true;
  const secondary = frame.getByRole('button', { name: 'Explore the product', exact: true });
  const bounds = await secondary.boundingBox();
  if (!bounds) throw new Error('Missing secondary anchor');
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await expect(send).toBeChecked();
  await composer.getByRole('textbox', { name: 'Текст комментария' }).fill('Review the secondary button');
  const created = page.waitForResponse('**/api/operations/design_create_comment');
  await composer.getByRole('button', { name: 'Добавить комментарий' }).click();
  const response = await (await created).json();
  await expect(composer).toHaveCount(0);
  await expect(page.locator('.comment-pin')).toHaveCount(2);
  await expect.poll(() => orca.state.sent.length).toBe(1);
  await page.goto(artboardUrl + '&threadId=' + encodeURIComponent(response.data.id));
  const thread = page.locator('.canvas-thread-popup');
  await expect(thread).toContainText('Review the secondary button');
  await expect(thread.getByText('Не доставлено', { exact: true })).toBeVisible();
  orca.state.fail = false;
  await thread.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(thread.getByText('Отправлено · Orca', { exact: true })).toBeVisible();
  expect(orca.state.sent).toHaveLength(2);
  expect(orca.state.sent[1]).toContain('Review the secondary button');
  await page.screenshot({ path: testInfo.outputPath('orca-comment-delivered.png') });
  await expectInlineComposerActions(page, thread.locator('form[data-review-composer]'), 'Отправить ответ', testInfo);

  orca.state.agentOpen = false;
  const replyDelivery = thread.getByRole('checkbox', { name: 'Отправить агенту' });
  await expect(replyDelivery).toBeDisabled();
  await expect(replyDelivery).not.toBeChecked();
});

test('a failed dispatch request leaves one saved comment with a delivery retry after reload', async ({ design, page }) => {
  const artboardUrl = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`;
  await page.goto(artboardUrl);
  const button = page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(button).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const bounds = await button.boundingBox();
  if (!bounds) throw new Error('Missing comment target');
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);

  const composer = page.locator('.canvas-comment-composer');
  await expect(composer.getByRole('checkbox', { name: 'Отправить агенту' })).toBeChecked();
  await page.route('**/api/comments/*/dispatch-agent', route => route.abort(), { times: 1 });
  const created = page.waitForResponse('**/api/operations/design_create_comment');
  let commentRequests = 0;
  page.on('request', request => {
    if (request.url().endsWith('/api/operations/design_create_comment')) commentRequests++;
  });
  await composer.getByRole('textbox', { name: 'Текст комментария' }).fill('Keep this saved during a connection failure');
  await composer.getByRole('button', { name: 'Добавить комментарий' }).click();
  const response = await created;
  expect(response.status()).toBe(200);
  const { data } = await response.json();
  const pin = page.locator('.comment-pin[data-thread-id="' + data.id + '"]');
  await pin.click();
  const thread = page.locator('.canvas-thread-popup');
  await expect(thread.getByText('Не удалось запросить отправку', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Вернуть в черновик' })).toHaveCount(0);
  expect(orca.state.sent).toHaveLength(0);

  await page.goto(artboardUrl + '&threadId=' + encodeURIComponent(data.id));
  await expect(thread).toContainText('Keep this saved during a connection failure');
  await thread.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(thread.getByText('Отправлено · Orca', { exact: true })).toBeVisible();
  await expect(page.locator('.comment-pin')).toHaveCount(1);
  expect(commentRequests).toBe(1);
  expect(orca.state.sent).toHaveLength(1);
  expect(orca.state.sent[0]).toContain(data.id);
});

test('C02 sends readable paths to its composited PNG and attachment through Orca', async ({ design, page }, testInfo) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const board = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  await expect(board.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
  await page.getByTestId('tool-pencil').click();
  const box = await board.locator('.artboard-paper').boundingBox();
  if (!box) throw new Error('Missing sketch bounds');
  const x = box.x + box.width * 0.42, y = box.y + box.height * 0.45;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 52, y + 28, { steps: 5 });
  await page.mouse.up();
  await page.getByTestId('pencil-confirm').click();
  const composer = page.getByTestId('drawing-composer');
  await expect(composer.getByRole('checkbox', { name: 'Отправить агенту' })).toBeChecked();
  await expectInlineComposerActions(page, composer, 'Добавить', testInfo);
  await composer.getByRole('textbox', { name: 'Текст комментария к рисунку' }).fill('Use this sketch as a guide');
  await composer.locator('input[type="file"]').setInputFiles({
    name: 'sketch-reference.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64'),
  });
  await expect(composer.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(1);
  await composer.getByRole('button', { name: 'Добавить', exact: true }).click();
  await expect.poll(() => orca.state.sent.length).toBe(1);
  const body = orca.state.sent[0] ?? '';
  expect(body).not.toMatch(/data:image\/|base64,|"schemaVersion"/);
  const files = body.split('\n').at(-1)?.match(/(?<=`)[^`]+\.png(?=`)/g) ?? [];
  expect(files).toHaveLength(2);
  expect(files.map(file => file.split(/[\\/]/).at(-1))).toEqual(['C02-screenshot.png', '1-sketch-reference.png']);
  for (const file of files) {
    const image = await sharp(await readFile(file)).metadata();
    expect(image.format).toBe('png');
  }
});

test('pastes two clipboard screenshots into a comment without pasting the copied artboard', async ({ design, page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: design.controlOrigin });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const board = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  const target = board.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(target).toBeVisible();
  await page.keyboard.press('Control+c');
  const clipboard = await page.evaluate(() => sessionStorage.getItem('helpra.design.artboardClipboard.v1'));
  expect(clipboard).not.toBeNull();

  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await pickCommentTarget(page, target);
  const composer = page.locator('.canvas-comment-composer');
  const draft = composer.getByRole('textbox', { name: 'Текст комментария' });
  await draft.fill('Compare these screenshots');
  const thumbs = composer.getByTestId('review-attachment-drafts').locator('img');
  await draft.evaluate(element => {
    element.addEventListener('paste', event => {
      if (event instanceof ClipboardEvent && Array.from(event.clipboardData?.items ?? []).some(item => item.type === 'image/png')) {
        element.setAttribute('data-clipboard-image-count', String(Number(element.getAttribute('data-clipboard-image-count')) + 1));
      }
    });
  });
  for (const [index, background] of ['red', 'blue'].entries()) {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();
    await page.evaluate(async bytes => {
      const image = new Blob([new Uint8Array(bytes)], { type: 'image/png' });
      await navigator.clipboard.write([new ClipboardItem({ [image.type]: image })]);
    }, [...png]);
    await draft.press('Control+v');
    await expect(thumbs).toHaveCount(index + 1);
  }
  await expect(draft).toHaveAttribute('data-clipboard-image-count', '2');
  const addAttachment = composer.getByTestId('review-attach-button');
  await expect(addAttachment).toBeEnabled();
  await page.evaluate(() => navigator.clipboard.writeText('Clipboard text for the focused attachment button'));
  await addAttachment.press('Control+v');
  expect(await page.evaluate(() => sessionStorage.getItem('helpra.design.artboardClipboard.v1'))).toBe(clipboard);
  await expect(composer.getByRole('button', { name: 'Добавить комментарий' })).toBeEnabled();
  const saved = page.waitForResponse('**/api/operations/design_create_comment');
  await draft.press('Enter');
  expect(await (await saved).json()).toMatchObject({ data: { messages: [{ attachments: [expect.any(Object), expect.any(Object)] }] } });
  await page.locator('.comment-pin').click();
  await expect(page.getByTestId('review-attachment-gallery').locator('img')).toHaveCount(2);
});

test('reports unsupported attachment formats from the file picker, clipboard and drop', async ({ design, page }) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const board = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  const target = board.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(target).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await pickCommentTarget(page, target);
  const composer = page.locator('.canvas-comment-composer');
  const draft = composer.getByRole('textbox', { name: 'Текст комментария' });
  const input = composer.locator('input[type="file"]');
  const attachmentError = composer.getByRole('alert');
  await expect(input).toHaveAttribute('accept', 'image/png,image/jpeg,image/webp');
  await expect(input).toHaveAttribute('multiple', '');

  for (const method of ['picker', 'paste', 'drop'] as const) {
    if (method === 'picker') {
      await input.setInputFiles({ name: 'unsupported.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') });
    } else {
      await draft.evaluate((element, method) => {
        const data = new DataTransfer();
        data.items.add(new File(['GIF89a'], 'unsupported.gif', { type: 'image/gif' }));
        const event = method === 'paste'
          ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
          : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
        element.dispatchEvent(event);
      }, method);
    }
    await expect(attachmentError).toHaveText('Поддерживаются только изображения PNG, JPG и WebP.');
    await expect(composer.getByTestId('review-attachment-drafts')).toHaveCount(0);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'purple' } }).png().toBuffer();
    await input.setInputFiles({ name: 'supported.png', mimeType: 'image/png', buffer: png });
    await expect(attachmentError).toHaveCount(0);
    await composer.getByRole('button', { name: /Удалить вложение/ }).click();
    await expect(composer.getByTestId('review-attachment-drafts')).toHaveCount(0);
  }
});
