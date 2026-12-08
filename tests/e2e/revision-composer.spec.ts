import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import sharp from 'sharp';
import { z } from 'zod';
import { approvalCommentResultSchema } from '../../src/contracts/approval-comment.js';
import { alpha } from '../fixtures/t3code.js';
import { requireT3, t3Target } from './agent-delivery-steps.js';
import { test, expect } from './fixture.js';
import { boardDiscussions, chooseMode, chooseRevisionAgent, openReview, options, otherBoard, png, savedRevision } from './revision-steps.js';

const captures = process.env.HELPRA_REVISION_CAPTURE_DIR;
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
async function capture(panel: Locator, name: string, popup = panel) {
  if (!captures) return;
  await mkdir(captures, { recursive: true });
  const [panelBox, popupBox] = await Promise.all([panel.boundingBox(), popup.boundingBox()]);
  if (!panelBox || !popupBox) throw new Error('Missing revision capture bounds');
  const page = panel.page();
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing revision capture viewport');
  const x = Math.max(0, Math.floor(Math.min(panelBox.x, popupBox.x)) - 28);
  const y = Math.max(0, Math.floor(Math.min(panelBox.y, popupBox.y)) - 16);
  const right = Math.min(viewport.width, Math.ceil(Math.max(panelBox.x + panelBox.width, popupBox.x + popupBox.width)) + 14);
  const bottom = Math.min(viewport.height, Math.ceil(Math.max(panelBox.y + panelBox.height, popupBox.y + popupBox.height)) + 20);
  await page.screenshot({
    path: join(captures, `item-1818-revision-${name}.png`),
    clip: { x, y, width: right - x, height: bottom - y }, animations: 'disabled',
  });
}

async function expectPopup(popup: Locator, panel: Locator, theme: 'dark' | 'light') {
  await expect(popup).toBeVisible();
  await expect(popup).toHaveCSS('position', 'fixed');
  await expect(popup).toHaveCSS('border-top-width', '0px');
  await expect(popup).toHaveAttribute('data-theme', theme);
  await expect(panel.locator(popup)).toHaveCount(0);
  const box = await popup.boundingBox();
  const viewport = popup.page().viewportSize();
  if (!box || !viewport) throw new Error('Missing popup bounds');
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
}

async function scrollReviewTo(panel: Locator, fraction: number) {
  await panel.locator('.approvals-scroll').evaluate((element, part) => {
    element.scrollTop = (element.scrollHeight - element.clientHeight) * part;
  }, fraction);
}

async function expectReviewFade(panel: Locator, top: boolean, bottom: boolean) {
  await expect.poll(() => panel.evaluate(element => {
    const scroll = element.querySelector('.approvals-scroll');
    const header = element.querySelector('.approvals-header');
    if (!scroll || !header) throw new Error('Missing Review scroll surfaces');
    const mask = getComputedStyle(scroll);
    const lastLayer = mask.maskImage.lastIndexOf('linear-gradient');
    return {
      top: scroll.hasAttribute('data-content-above'),
      bottom: scroll.hasAttribute('data-content-below'),
      divider: getComputedStyle(header, '::after').opacity,
      topDepth: mask.getPropertyValue('--helpra-fade-start-depth').trim(),
      bottomDepth: mask.getPropertyValue('--helpra-fade-end-depth').trim(),
      gutterPreserved: lastLayer > 0 && !mask.maskImage.slice(lastLayer).includes('transparent') &&
        mask.maskMode === 'alpha, alpha' && mask.maskPosition.endsWith('100% 50%'),
    };
  })).toEqual({ top, bottom, divider: top ? '1' : '0', topDepth: '18px', bottomDepth: '28px', gutterPreserved: top || bottom });
}

test.describe('revision with available agents', () => {
  test.use({ t3Enabled: true });

  for (const theme of ['dark', 'light'] as const) {
    test(`keeps one footer row and dismisses portaled menus before the revision in ${theme}`, async ({ design, page }) => {
      await page.setViewportSize({ width: 1440, height: 720 });
      const { form, panel, open } = await openReview(page, design, theme);
      await open();
      await expect(form.getByRole('heading', { name: 'На переделку' })).toBeVisible();
      await expect(panel.locator('.approvals-action-row')).toHaveCount(0);
      await expect(form.locator('select, input[type=checkbox]')).toHaveCount(0);
      const note = form.getByRole('textbox', { name: 'Что изменить?' });
      await expect(note).toBeFocused();
      const ring = theme === 'light' ? 'rgba(147, 108, 88, 0.38)' : 'rgba(208, 167, 143, 0.38)';
      await expect(note).toHaveCSS('box-shadow', `${ring} 0px 0px 0px 1px inset`);
      const agent = form.getByRole('button', { name: 'Выбрать тред' });
      const picker = page.getByTestId('agent-target-picker');
      await agent.click();
      await expectPopup(picker, panel, theme);
      const search = picker.getByRole('searchbox', { name: 'Найти тред' });
      await search.fill(alpha);
      const results = picker.getByRole('radio');
      await expect(results).toHaveCount(2);
      await expect(results.first()).toHaveAccessibleName(/^Текущий(?: · |$)/);
      await expect(t3Target(picker, alpha)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(picker).toBeHidden();
      await expect(agent).toBeFocused();
      await expect(form).toBeVisible();
      await agent.click();
      await t3Target(picker, alpha).click();
      const submit = form.getByRole('button', { name: 'Отправить', exact: true });
      await expect(submit).toBeDisabled();
      await expect(note).toHaveCSS('border-top-width', '0px');
      await expect(note).toHaveCSS('box-shadow', 'none');
      const rows = await form.locator('.comment-composer-footer button').evaluateAll(buttons =>
        buttons.map(button => Math.round(button.getBoundingClientRect().y + button.getBoundingClientRect().height / 2)));
      expect(rows).toHaveLength(4);
      expect(Math.max(...rows) - Math.min(...rows)).toBeLessThanOrEqual(1);
      await scrollReviewTo(panel, 0.5);
      await expectReviewFade(panel, true, true);
      await page.mouse.move(2, 2);
      await capture(panel, theme);

      await options(form).click();
      const menu = page.getByRole('menu', { name: 'Способ отправки' });
      await expectPopup(menu, panel, theme);
      await expect(menu.getByRole('menuitemradio')).toHaveText(['Отправить агенту', 'Сохранить в пул', 'Только на переделку']);
      await page.mouse.move(2, 2);
      if (theme === 'dark') await capture(panel, 'menu-dark', menu);
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(options(form)).toBeFocused();
      await agent.click();
      await expectPopup(picker, panel, theme);
      await search.click();
      await page.mouse.move(2, 2);
      if (theme === 'dark') await capture(panel, 'agents-dark', picker);
      await page.keyboard.press('Escape');
      await expect(form).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(form).toBeHidden();
      await expect(panel.getByRole('button', { name: 'На переделку', exact: true })).toBeFocused();
      await open();
      await form.getByRole('button', { name: 'Закрыть форму переделки' }).click();
      await expect(form).toBeHidden();
      await expect(panel.locator('.approvals-action-row')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(panel).toBeHidden();
    });
  }

  test('queues the persisted discussion and sends a different revision to the chosen agent', async ({ design, page }) => {
    const t3 = requireT3(design);
    const { form, panel, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    await chooseMode(form, 'Сохранить в пул');
    const note = form.getByRole('textbox');
    await note.fill('Уточнить подпись на главном экране');
    const discussed = page.waitForResponse(response => response.url().endsWith('/approval-comment') && response.ok());
    await form.getByRole('button', { name: 'В пул', exact: true }).click();
    const discussion = z.object({ data: approvalCommentResultSchema }).parse(await (await discussed).json()).data;
    await expect(form).toBeHidden();
    await expect(page.locator('.comment-pool-segment > button')).toHaveText('1');
    await expect.poll(() => page.evaluate(() => Object.entries(localStorage)
      .filter(([key]) => key.startsWith('helpra-design:comment-pool:')).map(([, value]) => value))).toContainEqual(
      expect.stringContaining(discussion.threadId),
    );
    expect(await t3.sends()).toEqual([]);

    await panel.locator(`[data-approval-item="${otherBoard}"] .approval-row-main`).click();
    await open();
    await chooseMode(form, 'Отправить агенту');
    await note.fill('Выровнять действия на мобильном экране');
    await note.press('ControlOrMeta+Enter');
    await expect(form).toBeHidden();
    await expect.poll(async () => (await t3.sends()).map(item => item.id)).toEqual([alpha]);
    expect((await t3.sends())[0]?.body).toContain('Выровнять действия на мобильном экране');
  });

  test('locks the saved mode and recipient until the lost approval response is reconciled', async ({ design, page }) => {
    const { form, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    const note = form.getByRole('textbox');
    const attempts: unknown[] = [];
    page.on('request', request => {
      if (request.url().endsWith('/design_set_artboard_approval')) attempts.push(request.postDataJSON());
    });
    await page.route('**/api/operations/design_set_artboard_approval', async route => {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    }, { times: 1 });
    await note.fill('Destination stays pinned after interruption');
    await note.press('ControlOrMeta+Enter');
    const retry = form.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeEnabled();
    await expect(form.getByRole('alert')).toContainText(alpha);
    await expect(note).toHaveJSProperty('readOnly', true);
    await expect(options(form)).toHaveCount(0);
    await expect(form.getByRole('button', { name: 'Выбрать тред' })).toHaveCount(0);
    await note.press('ControlOrMeta+Enter');
    expect(attempts).toHaveLength(1);
    expect(await requireT3(design).sends()).toHaveLength(0);
    await retry.click();
    await expect(form).toBeHidden();
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([alpha]);
    expect(await boardDiscussions(design)).toHaveLength(1);
  });

  test('resumes a lost pool discussion receipt from Review after a concurrent approval', async ({ design, page }) => {
    const { form, panel, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    await chooseMode(form, 'Сохранить в пул');
    let lost: z.infer<typeof approvalCommentResultSchema> | undefined;
    await page.route('**/approval-comment', async route => {
      const neighbor = await design.agent.request('/api/operations/design_set_artboard_approval', {
        workingCopyId: design.workingCopyId, artboardId: otherBoard, status: 'pending_approval',
        expectedRevision: design.contentRevision,
      });
      expect(neighbor.ok).toBe(true);
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      lost = z.object({ data: approvalCommentResultSchema }).parse(await response.json()).data;
      await route.abort();
    }, { times: 1 });
    await form.getByRole('textbox').fill('One discussion after the neighboring approval');
    await form.getByRole('button', { name: 'В пул', exact: true }).click();
    await expect(form.getByRole('alert')).toContainText('Сохранить в пул');
    expect((await savedRevision(design))?.status).toBe('needs_rework');
    expect(await boardDiscussions(design)).toHaveLength(1);
    await form.getByRole('button', { name: 'Закрыть форму переделки' }).click();
    const same = page.waitForResponse(response => response.url().endsWith('/approval-comment') && response.ok());
    await panel.getByRole('button', { name: 'Повторить', exact: true }).click();
    expect(z.object({ data: approvalCommentResultSchema }).parse(await (await same).json()).data).toEqual(lost);
    await expect(page.locator('.comment-pool-segment > button')).toHaveText('1');
    expect(await boardDiscussions(design)).toHaveLength(1);
    expect(await requireT3(design).sends()).toEqual([]);
  });

  test('resumes the same agent discussion after lost materialization and dispatch replies', async ({ design, page }) => {
    const { form, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    await form.getByRole('textbox').fill('One note and one delivery despite two lost replies');
    const paths: string[] = [];
    page.on('request', request => {
      if (/\/design_set_artboard_approval$|\/approval-comment$|\/dispatch-agent$/.test(request.url())) paths.push(request.url());
    });
    for (const path of ['**/approval-comment', '**/dispatch-agent']) {
      await page.route(path, async route => {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort();
      }, { times: 1 });
    }
    await form.getByRole('button', { name: 'Отправить', exact: true }).click();
    const retry = form.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeEnabled();
    expect(paths.filter(path => path.endsWith('/approval-comment'))).toHaveLength(1);
    const attemptedDispatch = page.waitForRequest(request => request.url().endsWith('/dispatch-agent'));
    await retry.click();
    const dispatch = await attemptedDispatch;
    await expect(retry).toBeEnabled();
    await expect(form.getByRole('alert')).toContainText(alpha);
    await retry.click();
    await expect(form).toBeHidden();
    expect(paths.filter(path => path.endsWith('/design_set_artboard_approval'))).toHaveLength(1);
    expect(paths.filter(path => path.endsWith('/approval-comment'))).toHaveLength(2);
    expect(paths.filter(path => path.endsWith('/dispatch-agent'))).toEqual([dispatch.url(), dispatch.url()]);
    expect(await boardDiscussions(design)).toHaveLength(1);
    await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([alpha]);
  });

  for (const [width, height, theme, locale] of [[320, 568, 'dark', 'ru'], [390, 480, 'light', 'en']] as const) {
    test(`keeps the full revision footer on screen at ${width}×${height} with six images in ${locale}`, async ({ design, page }) => {
      const { form, panel, open } = await openReview(page, design, theme, locale);
      await open();
      await form.getByRole('textbox').fill('Layout change\n'.repeat(85));
      const photos = await Promise.all(Array.from({ length: 6 }, async (_, index) => ({
        name: 'photo-' + index + '.png', mimeType: 'image/png',
        buffer: await sharp({ create: { width: index + 2, height: 3, channels: 3, background: '#a07040' } }).png().toBuffer(),
      })));
      await form.locator('input[type=file]').setInputFiles(photos);
      await expect(form.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(6);
      await page.setViewportSize({ width, height });
      const list = panel.locator('.approvals-scroll');
      const body = form.locator('.approval-revision-body');
      await expect.poll(() => body.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
      expect((await list.boundingBox())?.height).toBeGreaterThanOrEqual(40);
      await expect(form.locator('button[type=submit]')).toBeEnabled();
      const rows = await form.locator('.comment-composer-footer button').evaluateAll(buttons => buttons.map(button => {
        const { top, bottom } = button.getBoundingClientRect();
        return { top, bottom };
      }));
      expect(rows).toHaveLength(4);
      expect(rows.every(row => row.top >= 0 && row.bottom <= height)).toBe(true);
      const centers = rows.map(row => (row.top + row.bottom) / 2);
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
    });
  }
});

test('tracks the Review scroll fades across every edge, sections and composer resizing', async ({ design, page }) => {
  const { panel, form, open } = await openReview(page, design);
  const list = panel.locator('.approvals-scroll');
  await expectReviewFade(panel, false, false);
  const height = await panel.evaluate(element => Math.ceil(element.getBoundingClientRect().height) + 105);
  await page.setViewportSize({ width: 1440, height });
  await open();
  await scrollReviewTo(panel, 0);
  await expectReviewFade(panel, false, true);
  await scrollReviewTo(panel, 0.5);
  await expectReviewFade(panel, true, true);
  await scrollReviewTo(panel, 1);
  await expectReviewFade(panel, true, false);
  await form.getByRole('button', { name: 'Закрыть форму переделки' }).click();
  await expectReviewFade(panel, false, false);

  await page.setViewportSize({ width: 1440, height: 570 });
  await expectReviewFade(panel, false, true);
  await scrollReviewTo(panel, 0.5);
  await expectReviewFade(panel, true, true);
  const section = list.locator('[data-approval-section="in_progress"] .approvals-section-toggle');
  await section.click();
  await expectReviewFade(panel, false, false);
  await section.click();
  await expectReviewFade(panel, false, true);
});

test('saves attachment-only revisions without an agent and discards drafts on navigation', async ({ design, page }) => {
  await page.setViewportSize({ width: 960, height: 624 });
  const { form, panel, open } = await openReview(page, design);
  await open();
  const scroll = panel.locator('.approvals-scroll');
  await expect.poll(() => scroll.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  const [scrollBox, formBox] = await Promise.all([scroll.boundingBox(), form.boundingBox()]);
  if (!scrollBox || !formBox) throw new Error('Missing list or composer bounds');
  expect(scrollBox.y + scrollBox.height).toBeLessThan(formBox.y);
  const note = form.getByRole('textbox');
  const save = form.getByRole('button', { name: 'Сохранить', exact: true });
  await note.fill('   ');
  await expect(save).toBeDisabled();
  await options(form).click();
  await expect(page.getByRole('menuitemradio', { name: 'Отправить агенту' })).toBeDisabled();
  await expect(page.getByRole('menuitemradio', { name: 'Сохранить в пул' })).toBeDisabled();
  await page.getByRole('menuitemradio', { name: 'Только на переделку' }).click();
  let releaseUpload = () => {};
  const uploadHold = new Promise<void>(resolve => { releaseUpload = resolve; });
  await page.route('**/api/operations/design_upload_review_attachment', async route => {
    await uploadHold;
    await route.continue();
  }, { times: 1 });
  try {
    await form.locator('input[type=file]').setInputFiles({ name: 'picked.png', mimeType: 'image/png', buffer: png });
    await expect(form.getByTestId('review-attachment-uploading')).toBeVisible();
    await expect(save).toBeDisabled();
  } finally { releaseUpload(); }
  const previews = form.getByTestId('review-attachment-drafts');
  await expect(previews.locator('img')).toHaveCount(1);
  await expect(save).toBeEnabled();
  await previews.getByRole('button', { name: 'Открыть вложение picked.png' }).click();
  const lightbox = page.getByRole('dialog', { name: 'picked.png' });
  await expect(lightbox).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();
  await expect(form).toBeVisible();
  await previews.getByRole('button', { name: 'Удалить вложение picked.png' }).click();
  await expect(save).toBeDisabled();
  const pasted = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#f08000' } }).png().toBuffer();
  await note.evaluate((textbox, bytes) => {
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([Uint8Array.from(bytes)], 'pasted.png', { type: 'image/png' }));
    textbox.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }));
  }, [...pasted]);
  await expect(previews.locator('img')).toHaveAttribute('alt', 'pasted.png');
  const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
  const saved = page.waitForResponse(response => response.url().endsWith('/design_set_artboard_approval') && response.ok());
  await save.click();
  const response = await saved;
  expect(response.request().postDataJSON()).toMatchObject({ status: 'needs_rework', attachmentIds: [expect.any(String)] });
  await expect(form).toBeHidden();
  expect(writes.some(url => url.endsWith('/approval-comment') || url.endsWith('/dispatch-agent'))).toBe(false);
  const [originalId] = (await savedRevision(design))?.attachmentIds ?? [];
  expect(originalId).toEqual(expect.any(String));
  await open();
  await expect(previews.locator('img')).toHaveAttribute('alt', 'pasted.png');
  await note.fill('A text-only edit keeps the saved image');
  await save.click();
  await expect(form).toBeHidden();
  expect(await savedRevision(design)).toMatchObject({ note: 'A text-only edit keeps the saved image', attachmentIds: [originalId] });
  await open();
  await previews.getByRole('button', { name: 'Удалить вложение pasted.png' }).click();
  await save.click();
  await expect(form).toBeHidden();
  expect((await savedRevision(design))?.attachmentIds ?? []).toEqual([]);
  await open();
  await note.fill('unsaved');
  await panel.locator(`[data-approval-item="${otherBoard}"] .approval-row-main`).click();
  await expect(form).toBeHidden();
  await open();
  await expect(note).toHaveValue('');
  await note.fill('discard on close');
  await panel.getByRole('button', { name: 'Закрыть панель ревью' }).click();
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  await expect(form).toBeHidden();
  await open();
  await expect(note).toHaveValue('');
});

test('lets the top project popover consume Escape before the revision draft', async ({ design, page }) => {
  const { form, open, panel } = await openReview(page, design);
  await open();
  const note = form.getByRole('textbox');
  await note.fill('Keep the draft until its own dismissal');
  await page.locator('.project-menu-toggle').click();
  const projectMenu = page.locator('.project-menu:popover-open');
  await expect(projectMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(projectMenu).toHaveCount(0);
  await expect(note).toHaveValue('Keep the draft until its own dismissal');
  await page.keyboard.press('Escape');
  await expect(form).toBeHidden();
  await expect(panel).toBeVisible();
});

test('scopes revision errors to the open attempt across close, switch and late failure', async ({ design, page }) => {
  const { form, open, panel } = await openReview(page, design);
  await open();
  const note = form.getByRole('textbox');
  const save = form.getByRole('button', { name: 'Сохранить', exact: true });
  const failure = { status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Fixture failure' } } };
  await page.route('**/design_set_artboard_approval', route => route.fulfill(failure), { times: 1 });
  await note.fill('First failed draft');
  await save.click();
  await expect(form.getByRole('alert')).toBeVisible();
  await panel.getByRole('button', { name: 'Закрыть панель ревью' }).click();
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  await open();
  await expect(form.getByRole('alert')).toHaveCount(0);

  let release = () => {};
  const paused = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/design_set_artboard_approval', async route => {
    await paused;
    await route.fulfill(failure);
  }, { times: 1 });
  try {
    await note.fill('Draft with a late failure');
    const request = page.waitForRequest(item => item.url().endsWith('/design_set_artboard_approval'));
    await save.click();
    await request;
    await panel.locator(`[data-approval-item="${otherBoard}"] .approval-row-main`).click();
    await open();
    await note.fill('Draft for the other artboard');
    const response = page.waitForResponse(item => item.url().endsWith('/design_set_artboard_approval') && item.status() === 503);
    release();
    await response;
    await expect(save).toBeEnabled();
    await expect(form.getByRole('alert')).toHaveCount(0);
    await expect(note).toHaveValue('Draft for the other artboard');
  } finally { release(); }
});
