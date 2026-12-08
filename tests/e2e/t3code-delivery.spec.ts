import path from 'node:path';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { z } from 'zod';
import { test, expect } from './fixture.js';
import { alpha, beta } from '../fixtures/t3code.js';
import { canvasUrl, chooseT3, openComment, openPencilComposer, requireT3, saveComment, selectCommentDelivery, sendCommentNow } from './agent-delivery-steps.js';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';

test.use({ t3Enabled: true });

test('two same-title targets, frozen submit, reloaded reply and busy queue use the actual CLI process', async ({ design, page }) => {
  const t3 = requireT3(design);
  const url = canvasUrl(design);
  await page.goto(url);
  const composer = await openComment(page);
  await expect(composer.getByRole('button', { name: 'Выбрать тред' })).toBeVisible();
  await chooseT3(page, composer, alpha);
  const scopePath = '/api/working-copies/' + design.workingCopyId + '/agent-targets';
  const session = await page.evaluate(() => sessionStorage.getItem('helpra-design:ui-session'));
  if (!session) throw new Error('Browser session is missing');
  let intercepted = false;
  await page.route('**/api/operations/design_create_comment', async route => {
    const saved = await route.fetch();
    const headers = { 'x-helpra-ui-session': session };
    const state = z.object({ data: scopedAgentTargetsSchema }).parse(await (await page.request.get(design.controlOrigin + scopePath, { headers })).json()).data;
    const target = state.targets.find(item => item.targetRef.endsWith(beta));
    if (!target) throw new Error('Missing second thread');
    expect((await page.request.post(design.controlOrigin + scopePath + '/select', {
      headers, data: { destination: keyOfTarget(target), expectedSelectionVersion: state.selectionVersion },
    })).ok()).toBe(true);
    intercepted = true;
    await route.fulfill({ response: saved });
  }, { times: 1 });
  const threadId = await saveComment(page, composer, 'Submit in A, change selection to B while saving', 'send');
  expect(intercepted).toBe(true);
  await expect.poll(async () => (await t3.sends()).map(item => item.id)).toEqual([alpha]);
  await page.goto(url + '&threadId=' + encodeURIComponent(threadId));
  const thread = page.locator('.canvas-thread-popup');
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Принято · T3 Code · Design review')).toBeVisible();
  await expect(thread.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', 'T3 Code · Design review');
  await thread.getByRole('textbox', { name: 'Ответ в обсуждении' }).fill('One click after reload uses B');
  await selectCommentDelivery(page, thread, 'Отправить');
  await thread.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect(thread.getByText('В очереди · T3 Code · Design review')).toBeVisible();
  await expect(thread.getByRole('button', { name: 'Повторить', exact: true })).toHaveCount(0);
  await expect.poll(async () => (await t3.sends()).map(item => item.id)).toEqual([alpha, beta]);
});

test('preflight failure is retryable and a lost response to an ambiguous send stays fenced', async ({ design, page }) => {
  const t3 = requireT3(design);
  const url = canvasUrl(design);
  await page.goto(url);
  const comment = await openComment(page);
  await chooseT3(page, comment, alpha);
  await page.route('**/api/comments/*/dispatch-agent', async route => {
    await t3.configure({ readFailure: true });
    await route.continue();
  }, { times: 1 });
  const dispatched = page.waitForResponse('**/api/comments/*/dispatch-agent');
  const threadId = await saveComment(page, comment, 'The only persisted comment before retry', 'send');
  await dispatched;
  await page.goto(url + '&threadId=' + threadId);
  const thread = page.locator('.canvas-thread-popup');
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Не доставлено', { exact: true })).toBeVisible();
  expect(await t3.sends()).toHaveLength(0);
  const retry = thread.getByRole('button', { name: 'Повторить', exact: true });
  await t3.configure();
  await retry.click();
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Принято · T3 Code · Design review')).toBeVisible();
  expect(await t3.sends()).toHaveLength(1);
  await expect(thread.getByRole('listitem').filter({ hasText: 'The only persisted comment before retry' })).toHaveCount(1);
  await page.route('**/api/comments/*/dispatch-agent', async route => {
    await t3.configure({ sendMode: 'exit' });
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  }, { times: 1 });
  await thread.getByRole('button', { name: 'Контекст и проверка', exact: true }).click();
  await expect(thread.locator('.agent-delivery-picker > button')).toBeVisible();
  await thread.getByRole('textbox', { name: 'Ответ в обсуждении' }).fill('Possibly delivered, do not resend');
  await selectCommentDelivery(page, thread, 'Отправить');
  await thread.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Нет подтверждения доставки')).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
  await page.getByTestId('discussions-panel').locator(`[data-thread-id="${threadId}"] .discussion-row-meta`).click();
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Нет подтверждения доставки')).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect(await t3.sends()).toHaveLength(2);
});

test('C02 sends the composited sketch and file, clipboard and dropped images from its saved revision', async ({ design, page }, testInfo) => {
  const t3 = requireT3(design);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: design.controlOrigin });
  await page.goto(canvasUrl(design));
  const composer = await openPencilComposer(page);
  await chooseT3(page, composer, alpha);
  await expect(composer.getByAltText('drawing.png')).toBeVisible();
  const photo = await sharp({ create: { width: 18, height: 12, channels: 3, background: '#406050' } }).jpeg().toBuffer();
  await composer.locator('input[type=file]').setInputFiles({ name: 'photo fixture.jpg', mimeType: 'image/jpeg', buffer: photo });
  const images = composer.getByTestId('review-attachment-drafts').locator('img');
  await expect(images).toHaveCount(2);
  const [clipboard, dropped] = await Promise.all([
    sharp({ create: { width: 13, height: 9, channels: 3, background: '#ec7873' } }).png().toBuffer(),
    sharp({ create: { width: 17, height: 11, channels: 3, background: '#8673ec' } }).png().toBuffer(),
  ]);
  await page.evaluate(async bytes => {
    const image = new Blob([new Uint8Array(bytes)], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ [image.type]: image })]);
  }, [...clipboard]);
  const note = composer.getByRole('textbox', { name: 'Текст комментария к рисунку' });
  await note.fill('Use this pencil stroke');
  await note.press('ControlOrMeta+v');
  await expect(images).toHaveCount(3);
  await note.evaluate((node, bytes) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([new Uint8Array(bytes)], 'drop fixture.png', { type: 'image/png' }));
    node.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  }, [...dropped]);
  await expect(images).toHaveCount(4);
  await composer.screenshot({ path: testInfo.outputPath('t3-c02-compose.png') });
  await sendCommentNow(composer);
  await expect(page.locator('.canvas-thread-popup').getByAltText('drawing.png')).toBeVisible();
  await expect.poll(async () => (await t3.sends()).length).toBe(1);
  const [entry] = await t3.sends();
  expect(entry?.id).toBe(alpha);
  expect(entry?.body).toContain('Use this pencil stroke');
  const files = entry?.body.split('\n').at(-1)?.match(/(?<=\x60)[^\x60]+\.(?:png|jpg)(?=\x60)/g) ?? [];
  expect(files.map(file => path.basename(file))).toEqual(['1-drawing.png', '2-photo fixture.jpg', expect.stringMatching(/^3-.*\.png$/), '4-drop fixture.png']);
  const [sketch, cachedPhoto, cachedPaste, cachedDrop] = files;
  if (!sketch || !cachedPhoto || !cachedPaste || !cachedDrop) throw new Error('Missing image references');
  const stats = await sharp(await readFile(sketch)).stats();
  expect(stats.channels.some(channel => channel.stdev > 4)).toBe(true);
  expect(await readFile(cachedPhoto)).toEqual(photo);
  expect(await sharp(await readFile(cachedPaste)).metadata()).toMatchObject({ format: 'png', width: 13, height: 9 });
  expect(await readFile(cachedDrop)).toEqual(dropped);
});
