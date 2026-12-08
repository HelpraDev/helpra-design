import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Locator, Page, Request, TestInfo } from '@playwright/test';
import sharp from 'sharp';
import { uploadReviewImageSchema } from '../../src/contracts/review-image.js';
import { replyThreadInputSchema, submittedReplyId } from '../../src/contracts/review.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { canvasUrl, chooseT3, desktopBoard, openComment, openPencilComposer, requireT3, saveComment, selectCommentDelivery } from './agent-delivery-steps.js';
import { threadSchema } from './comments.js';
import { expect, test } from './fixture.js';
import { fakeOrca } from '../fixtures/orca.js';
import { alpha, beta } from '../fixtures/t3code.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';

const orca = fakeOrca();
const upload = '**/api/operations/design_upload_review_attachment';
const create = '**/api/operations/design_create_comment';
const replyEndpoint = '**/api/operations/design_reply_comment';
const confirmationError = /Сервис не подтвердил загрузку вложений|The service did not confirm the attachment upload/;

test.use({
  userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(orca.run); },
  t3Enabled: true,
});

test.beforeEach(({ design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, sent: [] });
});

function gate() {
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

async function pick(form: Locator, name: string, bytes: Buffer) {
  const chooser = form.page().waitForEvent('filechooser');
  await form.getByTestId('review-attach-button').click();
  await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: bytes });
}

async function paste(form: Locator, name: string, bytes: Buffer) {
  await form.getByRole('textbox').evaluate((textbox, image) => {
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([Uint8Array.from(image.bytes)], image.name, { type: 'image/png' }));
    textbox.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }));
  }, { name, bytes: [...bytes] });
}

async function pasteFromClipboard(form: Locator, bytes: Buffer) {
  await form.page().evaluate(async bytes => {
    const png = new Blob([Uint8Array.from(bytes)], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  }, [...bytes]);
  await form.getByRole('textbox').press('ControlOrMeta+v');
}

async function selectRegion(page: Page) {
  const tool = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  if (await tool.getAttribute('aria-pressed') !== 'true') await tool.click();
  const hero = page.frameLocator('article.artboard.active iframe').locator('h1');
  const rect = await hero.boundingBox();
  if (!rect) throw new Error('Artboard title is unavailable');
  await page.mouse.move(rect.x + 10, rect.y + 10);
  await page.mouse.down();
  await page.mouse.move(rect.x + 180, rect.y + 60, { steps: 5 });
  await page.mouse.up();
  return page.locator('.canvas-comment-composer');
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function expectSavedImage(page: Page, origin: string, result: Awaited<ReturnType<Page['waitForResponse']>>,
  expected: string[], originals: ReadonlyMap<string, Buffer>) {
  expect(result.ok(), await result.text()).toBe(true);
  const thread = threadSchema.parse((await result.json()).data);
  const images = thread.messages[0]?.attachments ?? [];
  expect(images.map(image => image.fileName)).toEqual(expected);
  for (const image of images) {
    const response = await page.request.get(new URL(image.url, origin).href);
    expect(response.ok()).toBe(true);
    const original = originals.get(image.fileName);
    expect(original).toBeDefined();
    expect(sha256(await response.body())).toBe(sha256(original!));
    expect(image.sha256).toBe(sha256(original!));
    expect(image.attachmentId).toBe('att_' + image.sha256);
  }
  await expect(page.getByTestId('review-attachment-gallery').locator('img')).toHaveCount(expected.length);
  await expect(page.getByText(confirmationError)).toHaveCount(0);
  await page.locator('.canvas-thread-popup').getByRole('button', { name: 'Закрыть комментарий' }).click();
  return thread.id;
}

test('waits for picked, pasted and captured bytes before sending four successive comments', async ({ design, page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: design.controlOrigin });
  await page.goto(canvasUrl(design));
  const ids: string[] = [];
  const requests: Request[] = [];
  page.on('request', request => { if (request.url().endsWith('/design_create_comment')) requests.push(request); });

  const comments = [
    { mode: 'Отправить', target: 'Start your workspace', photos: [] },
    { mode: 'В пул', target: 'Explore the product', photos: ['photo-1.png'] },
    { mode: 'Сохранить', target: 'Sign in', photos: ['picked-2.png', 'pasted-2.png'] },
    { mode: 'Отправить', photos: ['region.png'] },
  ];
  for (const [index, { mode, target, photos }] of comments.entries()) {
    const outgoing = gate();
    const uploadStarted = gate();
    const sentBodies: Array<string | null> = [];
    const originals = new Map<string, Buffer>();
    await page.route(upload, async route => {
      sentBodies.push(route.request().postData());
      uploadStarted.release();
      await outgoing.pending;
      if (index === 1 && sentBodies.length === 1) {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
      } else await route.continue();
    });
    try {
      const form = target ? await openComment(page, target) : await selectRegion(page);
      await selectCommentDelivery(page, form, mode);
      const text = form.getByRole('textbox');
      if (index !== 1) await text.fill(`Photo comment ${index}`);
      const primary = form.getByRole('button', { name: mode, exact: true });
      const image = await sharp({ create: { width: 9 + index, height: 8, channels: 3, background: '#296b7a' } }).png().toBuffer();
      if (index === 0) await pasteFromClipboard(form, image);
      if (index === 1 || index === 2) {
        originals.set(photos[0]!, image);
        await pick(form, photos[0]!, image);
      }
      if (index === 2) {
        const extra = await sharp(image).resize(20, 10).png().toBuffer();
        originals.set(photos[1]!, extra);
        await paste(form, photos[1]!, extra);
      }
      await uploadStarted.pending;
      if (index === 0) {
        const pasted = uploadReviewImageSchema.parse(JSON.parse(sentBodies[0] ?? 'null'));
        expect(pasted.fileName).toMatch(/^(image|pasted-image-1)\.png$/);
        photos.push(pasted.fileName);
      }
      // Native clipboard encoding and region capture create their own PNG bytes before staging.
      if (index === 0 || index === 3) {
        const staged = uploadReviewImageSchema.parse(JSON.parse(sentBodies[0] ?? 'null'));
        originals.set(staged.fileName, Buffer.from(staged.base64, 'base64'));
      }
      await expect(primary).toBeEnabled();
      if (index === 0 || index === 2) await text.press('Enter');
      else await primary.click();
      await expect(form.locator('form')).toHaveAttribute('aria-busy', 'true');
      await expect(primary).toBeDisabled();
      expect(requests).toHaveLength(index);
      const saved = page.waitForResponse(create);
      outgoing.release();
      ids.push(await expectSavedImage(page, design.controlOrigin, await saved, photos, originals));
      if (index === 1) expect(sentBodies).toEqual([sentBodies[0], sentBodies[0]]);
    } finally {
      outgoing.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  }
  expect(new Set(ids).size).toBe(4);
  expect(requests).toHaveLength(4);
});

test('keeps a failed photo in the draft so it can be retried without selecting it again', async ({ design, page }, info) => {
  await page.addInitScript(() => localStorage.setItem('helpra-design-ui-theme', 'dark'));
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  await selectCommentDelivery(page, form, 'Отправить');
  const primary = form.getByRole('button', { name: 'Отправить', exact: true });
  await form.getByRole('textbox').fill('Keep the selected photo');
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#568067' } }).png().toBuffer();
  const rejected = gate();
  await page.route(upload, async route => {
    await rejected.pending;
    await route.fulfill({ status: 400, json: { ok: false, error: { code: 'invalid_input',
      message: 'Сервис не подтвердил загрузку вложений. Повторите попытку.' } } });
  }, { times: 1 });
  try {
    const request = page.waitForRequest(upload);
    await pick(form, 'retry.png', image);
    await request;
    await primary.click();
    rejected.release();
    await expect(form.getByRole('alert')).toContainText(confirmationError);
    await expect(form.getByRole('textbox')).toHaveValue('Keep the selected photo');
    await expect(primary).toBeDisabled();
    await expect(form.locator('.comment-composer-footer').getByRole('alert')).toHaveCount(0);
    await expectSingleLabel(primary, 'Отправить');
    await expect(page.locator('.canvas-thread-popup')).toHaveCount(0);
    await screenshot(form, info, 'upload-error');
    const saved = page.waitForResponse(create);
    await form.getByRole('button', { name: 'Повторить', exact: true }).click();
    await expectSavedImage(page, design.controlOrigin, await saved, ['retry.png'], new Map([['retry.png', image]]));
  } finally { rejected.release(); }
});

for (const removed of [false, true]) test(removed ? 'keeps the draft editable if the queued recipient disappears'
  : 'locks the recipient and delivers to the original T3 thread after target selection refreshes', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  await selectCommentDelivery(page, form, 'Отправить');
  await chooseT3(page, form, alpha);
  const recipient = form.locator('.agent-delivery-picker > button');
  await expect(recipient).toHaveAttribute('aria-description', 'T3 Code · Design review');
  const staging = gate();
  const requested = page.waitForRequest(upload);
  await page.route(upload, async route => { await staging.pending; await route.continue(); }, { times: 1 });
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#7d5d41' } }).png().toBuffer();
  try {
    await form.getByRole('textbox').fill('Photo for the original recipient');
    await pick(form, 'destination.png', image);
    await requested;
    await form.getByRole('textbox').press('Enter');
    await expect(recipient).toBeDisabled();
    await recipient.evaluate(button => { if (button instanceof HTMLButtonElement) button.click(); });
    await expect(page.locator('.agent-delivery-popover:visible')).toHaveCount(0);
    const discovery = /\/api\/working-copies\/[^/]+\/agent-targets(?:\?|$)/;
    const discovered = page.waitForResponse(discovery);
    await page.route(discovery, async route => {
      const response = await route.fetch();
      const { data } = await response.json();
      const replacement = data.targets.find((item: { targetRef: string }) => item.targetRef === `t3code:thread:${beta}`);
      const { providerId, instanceId, targetRef, label } = replacement;
      const targets = removed ? data.targets.filter((item: { targetRef: string }) => item.targetRef !== `t3code:thread:${alpha}`) : data.targets;
      await route.fulfill({ response, json: { ok: true, data: { ...data, selectedTarget: { providerId, instanceId, targetRef },
        targets, selectedLabel: label, selectionVersion: data.selectionVersion + 1, selectionState: 'selected' } } });
    });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect((await (await discovered).json()).data.selectedTarget.targetRef).toBe(`t3code:thread:${beta}`);
    await expect(recipient).toHaveAttribute('aria-description', 'T3 Code · Design review');
    if (removed) {
      const posts: Request[] = [];
      page.on('request', request => { if (request.url().endsWith('/design_create_comment')) posts.push(request); });
      staging.release();
      await expect(form.getByRole('alert')).toContainText('Выбранный способ отправки больше недоступен.');
      await expect(form.getByRole('textbox')).toBeEditable();
      await expect(form.getByAltText('destination.png')).toBeVisible();
      await expect(recipient).toBeEnabled();
      expect(posts).toHaveLength(0);
      return;
    }
    const saved = page.waitForResponse(create);
    staging.release();
    await expectSavedImage(page, design.controlOrigin, await saved, ['destination.png'], new Map([['destination.png', image]]));
    await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([alpha]);
  } finally { staging.release(); }
});

test('cancelling the drawing invalidates its queued Enter before the drawing is reopened', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const form = await openPencilComposer(page);
  await selectCommentDelivery(page, form, 'Сохранить');
  const staging = gate();
  const requested = page.waitForRequest(upload);
  await page.route(upload, async route => { await staging.pending; await route.abort('aborted').catch(() => undefined); }, { times: 1 });
  const posts: Request[] = [];
  page.on('request', request => { if (request.url().endsWith('/design_create_comment')) posts.push(request); });
  try {
    const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#7d5d41' } }).png().toBuffer();
    const text = form.getByRole('textbox');
    await text.fill('Unsent drawing');
    await pick(form, 'drawing-draft.png', image);
    await requested;
    await text.press('Enter');
    await expect(form.locator('form')).toHaveAttribute('aria-busy', 'true');
    await form.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(form).toBeHidden();
    await page.getByTestId('pencil-confirm').click();
    staging.release();
    await expect(form.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
    await expect(text).toHaveValue('Unsent drawing');
    await expect(form.getByAltText('drawing-draft.png')).toHaveCount(0);
    expect(posts).toHaveLength(0);
  } finally { staging.release(); }
});

test('pauses a seven-photo draft until the author agrees to leave the extra photo out', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  await selectCommentDelivery(page, form, 'Сохранить');
  const staging = gate();
  const started = page.waitForRequest(upload);
  await page.route(upload, async route => { await staging.pending; await route.continue(); }, { times: 1 });
  const files = await Promise.all(Array.from({ length: 7 }, async (_, index) => ({ name: `photo-${index}.png`, mimeType: 'image/png',
    buffer: await sharp({ create: { width: 8 + index, height: 10, channels: 3, background: '#75657b' } }).png().toBuffer() })));
  const requests: Request[] = [];
  page.on('request', request => { if (request.url().endsWith('/design_create_comment')) requests.push(request); });
  try {
    await form.locator('input[type=file]').setInputFiles([files[0]!, { ...files[0]!, name: 'duplicate.png' }, ...files.slice(1)]);
    await started;
    await expect(form.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
    await form.getByRole('textbox').press('Enter');
    await expect(form.locator('form')).toHaveAttribute('aria-busy', 'true');
    staging.release();
    await expect(form.getByRole('alert')).toContainText('photo-6.png');
    await expect(form.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(6);
    await form.getByRole('button', { name: 'Повторить', exact: true }).click();
    await expect(form.getByRole('alert')).toContainText('photo-6.png');
    expect(requests).toHaveLength(0);
    const saved = page.waitForResponse(create);
    await form.getByRole('button', { name: 'Продолжить без этих фото', exact: true }).click();
    await expectSavedImage(page, design.controlOrigin, await saved, files.slice(0, 6).map(file => file.name),
      new Map(files.map(file => [file.name, file.buffer])));
    expect(requests).toHaveLength(1);
  } finally { staging.release(); }
});

const discussion = (page: Page) => page.locator('.canvas-thread-popup');
const replyText = (page: Page) => discussion(page).getByRole('textbox', { name: /^(Ответ в обсуждении|Reply to discussion)$/ });
const closeDiscussion = (page: Page) => discussion(page).getByRole('button', { name: /^(Закрыть комментарий|Close comment)$/ }).click();
const reopenDiscussion = (page: Page, id: string) => page.locator(`.comment-pin[data-thread-id="${id}"]`).click();

test('keeps rejected reply photos and resumes a photo-only reply only in its own discussion', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const first = await saveComment(page, await openComment(page), 'First photo discussion');
  await closeDiscussion(page);
  const second = await saveComment(page, await openComment(page, 'Explore the product'), 'Second text discussion');
  await closeDiscussion(page);
  await reopenDiscussion(page, first);
  const image = await sharp({ create: { width: 12, height: 10, channels: 3, background: '#595d78' } }).png().toBuffer();
  const extra = await sharp(image).resize(20, 12).png().toBuffer();
  const staging = gate();
  const requested = page.waitForRequest(upload);
  await page.route(upload, async route => {
    await staging.pending;
    await route.fulfill({ status: 400, json: { ok: false, error: { code: 'invalid_input', message: 'Photo rejected' } } });
  }, { times: 1 });
  const posts: Request[] = [];
  page.on('request', request => { if (request.url().endsWith('/design_reply_comment')) posts.push(request); });
  try {
    await paste(discussion(page).locator('form[data-review-composer]'), 'failed.png', image);
    await requested;
    await replyText(page).press('Enter');
    await expect(discussion(page).locator('form[data-review-composer]')).toHaveAttribute('aria-busy', 'true');
    await closeDiscussion(page);
    await reopenDiscussion(page, second);
    await replyText(page).fill('Independent text reply');
    const textPost = page.waitForResponse(replyEndpoint);
    await replyText(page).press('Enter');
    expect((await textPost).ok()).toBe(true);
    await expect(discussion(page).locator('.thread-replies').getByText('Independent text reply', { exact: true })).toBeVisible();
    staging.release();
    await closeDiscussion(page);
    await reopenDiscussion(page, first);
    await expect(discussion(page).getByRole('alert')).toContainText('failed.png');
    const successfulUpload = page.waitForResponse(upload);
    await paste(discussion(page).locator('form[data-review-composer]'), 'later.png', extra);
    expect((await successfulUpload).ok()).toBe(true);
    await expect(discussion(page).getByRole('alert')).toContainText('failed.png');
    expect(posts.map(request => replyThreadInputSchema.parse(request.postDataJSON()).threadId)).toEqual([second]);
    const photoPost = page.waitForResponse(replyEndpoint);
    await discussion(page).getByRole('button', { name: 'Повторить', exact: true }).click();
    const saved = await photoPost;
    expect(saved.ok()).toBe(true);
    const input = replyThreadInputSchema.parse(saved.request().postDataJSON());
    expect(input).toMatchObject({ threadId: first, body: '' });
    const thread = threadSchema.parse((await saved.json()).data);
    const reply = thread.messages.find(item => item.id === submittedReplyId(input.replySubmissionId!));
    expect(reply?.attachments?.map(item => item.sha256)).toEqual([sha256(extra), sha256(image)]);
    await expect(discussion(page).getByTestId('review-attachment-drafts')).toHaveCount(0);
  } finally { staging.release(); }
});

for (const failure of ['lost response', 'wrong receipt'] as const) {
  test(`retries a reply with ${failure} under the same submission ID`, async ({ design, page }) => {
    await page.goto(canvasUrl(design));
    await saveComment(page, await openComment(page), 'Confirm the reply and exact attachment');
    await selectCommentDelivery(page, discussion(page), 'Отправить');
    await discussion(page).getByRole('button', { name: 'Контекст и проверка' }).click();
    await chooseT3(page, discussion(page), alpha);
    const photo = await sharp({ create: { width: 14, height: 10, channels: 3, background: '#546b79' } }).png().toBuffer();
    await paste(discussion(page).locator('form[data-review-composer]'), 'receipt.png', photo);
    const draft = discussion(page).getByTestId('review-attachment-drafts').getByAltText('receipt.png');
    await expect(draft).toBeVisible();
    const body = 'Reply with a durable submission key';
    await replyText(page).fill(body);
    await page.route(replyEndpoint, async route => {
      const upstream = await route.fetch();
      expect(upstream.ok()).toBe(true);
      if (failure === 'lost response') await route.abort('failed');
      else {
        const data = threadSchema.parse((await upstream.json()).data);
        data.messages.at(-1)!.attachments = [];
        await route.fulfill({ response: upstream, json: { ok: true, data } });
      }
    }, { times: 1 });
    const failed = page.waitForRequest(replyEndpoint);
    await replyText(page).press('Enter');
    const original = replyThreadInputSchema.parse((await failed).postDataJSON());
    await expect(discussion(page).getByRole('alert')).toBeVisible();
    await expect(replyText(page)).toHaveValue(body);
    await expect(draft).toBeVisible();
    expect(await requireT3(design).sends()).toEqual([]);
    const confirmed = page.waitForResponse(replyEndpoint);
    await replyText(page).press('Enter');
    const accepted = await confirmed;
    expect(accepted.ok()).toBe(true);
    expect(replyThreadInputSchema.parse(accepted.request().postDataJSON())).toEqual(original);
    const saved = threadSchema.parse((await accepted.json()).data);
    const replies = saved.messages.slice(1);
    expect(replies.map(reply => reply.id)).toEqual([submittedReplyId(original.replySubmissionId!)]);
    const asset = replies[0]?.attachments?.[0];
    expect(asset?.sha256).toBe(sha256(photo));
    expect(sha256(await (await page.request.get(new URL(asset!.url, design.controlOrigin).href)).body())).toBe(sha256(photo));
    await expect(replyText(page)).toHaveValue('');
    await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([alpha]);
  });
}

test('an external reply renews its expired staging grant with the original bytes and one stable submission ID', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
    const { workingCopyId } = fixture.a;
    const params = new URLSearchParams({ workingCopyId, canvasId: 'canvas-landing', artboardId: desktopBoard });
    await page.goto(`${fixture.controlOrigin}/?${params}`);
    await page.getByLabel('Email', { exact: true }).fill(fixtureEmail('designer'));
    await page.getByLabel(/^(Password|Пароль)$/).fill(admin.password);
    await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click();
    const id = await saveComment(page, await openComment(page), 'An external discussion');
    const bytes = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#5a8e74' } }).png().toBuffer();
    const original = page.waitForResponse(upload);
    await paste(discussion(page).locator('form[data-review-composer]'), 'expired-reply.png', bytes);
    expect((await original).ok()).toBe(true);
    await expect(discussion(page).getByTestId('review-attachment-drafts').getByAltText('expired-reply.png')).toBeVisible();
    const database = new DatabaseSync(join(fixture.stateDir, externalStateFiles.database));
    try {
      database.exec('PRAGMA busy_timeout = 5000');
      expect(database.prepare("UPDATE resource_grants SET expires_at = ? WHERE access_kind = 'staged-attachment' AND wc_id = ?")
        .run(Date.now() - 1000, workingCopyId).changes).toBe(1);
    } finally { database.close(); }
    const first = page.waitForResponse(response => response.url().endsWith('/design_reply_comment') && response.status() === 404);
    const renewed = page.waitForResponse(upload);
    const saved = page.waitForResponse(response => response.url().endsWith('/design_reply_comment') && response.ok());
    await replyText(page).press('Enter');
    const denied = await first;
    expect(await denied.json()).toMatchObject({ ok: false, error: { code: 'missing_reference' } });
    const replacement = await renewed;
    expect(replacement.ok()).toBe(true);
    expect(Buffer.from(uploadReviewImageSchema.parse(replacement.request().postDataJSON()).base64, 'base64')).toEqual(bytes);
    const accepted = await saved;
    const request = replyThreadInputSchema.parse(accepted.request().postDataJSON());
    expect(request).toEqual(replyThreadInputSchema.parse(denied.request().postDataJSON()));
    const { headers } = await fixture.session('designer');
    const { threads } = await fixture.success('design_list_comments', { workingCopyId, threadId: id }, headers);
    expect(threads[0]?.thread.messages.slice(1)).toMatchObject([{ id: submittedReplyId(request.replySubmissionId!), body: '',
      attachments: [{ fileName: 'expired-reply.png', sha256: sha256(bytes) }] }]);
    await expect(discussion(page).getByTestId('review-attachment-drafts')).toHaveCount(0);
  } finally { await browser.close(); await fixture.close(); }
});

async function expectSingleLabel(button: Locator, label: string) {
  await expect(button).toHaveAccessibleName(label);
  const layout = await button.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const labels = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || !node.textContent?.trim() || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0);
      const line = rects[0];
      if (line) labels.push({ text: node.textContent.trim(), contained: rects.every(rect =>
        rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom &&
        rect.top < line.bottom && rect.bottom > line.top) });
    }
    return { labels, before: getComputedStyle(element, '::before').content, after: getComputedStyle(element, '::after').content };
  });
  expect(layout).toEqual({ labels: [{ text: label, contained: true }], before: 'none', after: 'none' });
  await expect(button).toHaveCSS('border-top-width', '0px');
}

function screenshot(form: Locator, info: TestInfo, name: string) {
  const output = process.env.DESIGN_COMMENT_PHOTO_ARTIFACTS;
  return form.screenshot({ animations: 'disabled', path: output ? join(output, `${name}.png`) : info.outputPath(`${name}.png`) });
}

const variants = [
  { language: 'ru', theme: 'dark', mode: 'Отправить' },
  { language: 'ru', theme: 'light', mode: 'В пул' },
  { language: 'en', theme: 'dark', mode: 'Queue' },
  { language: 'en', theme: 'light', mode: 'Save' },
] as const;

async function expectSeparatedFooter(form: Locator) {
  const selectors = ['[data-testid="review-attach-button"]', '.agent-delivery-picker > button', '.comment-pool-split'];
  await expect.poll(() => form.locator('.comment-composer-footer').evaluate((footer, selectors) => {
    const footerBox = footer.getBoundingClientRect();
    const boxes = selectors.map(selector => footer.querySelector(selector)?.getBoundingClientRect());
    const center = boxes[0] && boxes[0].top + boxes[0].height / 2;
    return center !== undefined && boxes.every((box, index) => box && box.width > 0 && box.height > 0 &&
      Math.abs(box.top + box.height / 2 - center) < 0.5 &&
      box.left >= footerBox.left - 1 && box.right <= footerBox.right + 1 &&
      boxes.slice(index + 1).every(other => other && other.left - box.right >= 3));
  }, selectors)).toBe(true);
}

for (const { language, theme } of variants) {
  test(`separates Photo, recipient and split action at 320, 360 and 1440 in ${language} ${theme}`, async ({ design, page }, info) => {
    await page.addInitScript(({ language, theme }) => {
      localStorage.setItem('helpra.ui.language', language);
      localStorage.setItem('helpra-design-ui-theme', theme);
    }, { language, theme });
    await page.goto(canvasUrl(design));
    const form = await openComment(page);
    const text = form.getByRole('textbox');
    const send = language === 'ru' ? 'Отправить' : 'Send';
    const queue = language === 'ru' ? 'В очередь' : 'Queue';
    await selectCommentDelivery(page, form, send);
    await text.fill(language === 'ru' ? 'Текст комментария' : 'Review note');
    const primary = form.locator('.comment-pool-split > button[type=submit]');
    const photo = await sharp({ create: { width: 12, height: 10, channels: 3, background: '#645687' } }).png().toBuffer();
    const observe = async (suffix: string, label: string) => {
      for (const width of [320, 360, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        await expectSeparatedFooter(form);
        await expectSingleLabel(primary, label);
        if (width !== 360) await screenshot(form, info, `${language}-${theme}-${width}-${suffix}`);
      }
    };
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    for (const withPhoto of [false, true]) {
      const suffix = withPhoto ? 'photo' : 'text';
      const stage = gate();
      const reject = gate();
      const started = page.waitForRequest(create);
      await page.route(create, async route => {
        await reject.pending;
        await route.fulfill({ status: 400, json: { ok: false, error: { code: 'invalid_input', message: 'Review rejected' } } });
      }, { times: 1 });
      try {
        if (!withPhoto) {
          await observe(`idle-${suffix}`, send);
          await chooseT3(page, form, beta);
          await selectCommentDelivery(page, form, queue);
          await observe(`queued-${suffix}`, queue);
          await selectCommentDelivery(page, form, send);
          await primary.click();
        } else {
          const staging = page.waitForRequest(upload);
          await page.route(upload, async route => { await stage.pending; await route.continue(); }, { times: 1 });
          await pick(form, 'footer.png', photo);
          await staging;
          await primary.click();
          await expect(form.locator('form')).toHaveAttribute('aria-busy', 'true');
          await observe(`queued-${suffix}`, send);
          stage.release();
        }
        await started;
        await expect(primary).toBeDisabled();
        await observe(`submitting-${suffix}`, send);
        reject.release();
        await expect(form.getByRole('alert')).toContainText('Review rejected');
        await observe(`error-${suffix}`, send);
        if (withPhoto) {
          await text.fill('Edit the draft');
          await expect(primary).toBeEnabled();
          await observe(`idle-${suffix}`, send);
          await selectCommentDelivery(page, form, queue);
          await observe('queue-mode-photo', queue);
        }
      } finally { stage.release(); reject.release(); }
    }
  });
}

for (const variant of variants) {
  test(`shows one split-button label through idle, submitting and errors in ${variant.language} ${variant.theme}`, async ({ design, page }, info) => {
    const { language, theme, mode } = variant;
    const name = `${language}-${theme}`;
    await page.addInitScript(({ language, theme }) => {
      localStorage.setItem('helpra.ui.language', language);
      localStorage.setItem('helpra-design-ui-theme', theme);
    }, variant);
    await page.goto(canvasUrl(design));
    const form = await openComment(page);
    if (mode === 'Queue') {
      await selectCommentDelivery(page, form, 'Send');
      await chooseT3(page, form, beta);
    }
    await selectCommentDelivery(page, form, mode);
    const primary = form.locator('.comment-pool-split > button[type=submit]');
    await form.getByRole('textbox').fill(language === 'ru' ? 'Текст комментария' : 'Review note');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(primary).toBeEnabled();
    await expectSingleLabel(primary, mode);
    await screenshot(form, info, `${name}-idle`);

    const reject = gate();
    const started = page.waitForRequest(create);
    await page.route(create, async route => {
      await reject.pending;
      await route.fulfill({ status: 400, json: { ok: false, error: { code: 'invalid_input', message: language === 'ru'
        ? 'Сервис временно отклонил комментарий. Попробуйте отправить его снова.' : 'The service temporarily rejected the comment. Try submitting it again.' } } });
    }, { times: 1 });
    try {
      await primary.click();
      await started;
      await expect(primary).toBeDisabled();
      await expect(form.locator('form')).toHaveAttribute('aria-busy', 'true');
      await expectSingleLabel(primary, mode);
      const status = form.locator('[data-delivery-status="sending"]');
      await expect(status).toBeVisible();
      const [buttonBox, statusBox] = await Promise.all([primary.boundingBox(), status.boundingBox()]);
      expect(buttonBox && statusBox && buttonBox.y + buttonBox.height <= statusBox.y).toBe(true);
      await screenshot(form, info, `${name}-submitting`);
    } finally { reject.release(); }
    await expect(form.getByRole('alert')).toContainText(/отклонил|rejected/);
    await expect(primary).toBeEnabled();
    await expectSingleLabel(primary, mode);
    await screenshot(form, info, `${name}-error`);
    const poolMode = language === 'ru' ? 'В пул' : 'Add to pool';
    const queuedMode = mode === 'Queue' ? mode : poolMode;
    if (mode !== queuedMode) await selectCommentDelivery(page, form, queuedMode);
    await primary.click();
    const queued = page.locator('.canvas-thread-popup');
    await expect(queuedMode === 'Queue' ? queued.locator('[data-delivery-status="queued"]') :
      queued.getByText(language === 'ru' ? 'В пуле' : 'Queued', { exact: true })).toBeVisible();
    await expectSingleLabel(queued.locator('.comment-pool-split > button[type=submit]'), queuedMode);
    await screenshot(queued, info, `${name}-queued`);
  });
}
