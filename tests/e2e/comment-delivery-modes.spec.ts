import type { Locator, Page, TestInfo } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { fakeOrca } from '../fixtures/orca.js';
import { beta } from '../fixtures/t3code.js';
import { pickCommentTarget } from '../ui/comment-target.js';
import { canvasUrl, chooseT3, desktopBoard, openComment, openPencilComposer, requireT3, selectCommentDelivery } from './agent-delivery-steps.js';
import { moveCommentPopupLeft } from './comment-popup-drag-steps.js';
import { threadSchema } from './comments.js';
import { expect } from './fixture.js';
import { test } from './comment-browser-test.js';
import { applySchema } from './schemas.js';

const orca = fakeOrca();
test.use({
  userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(orca.run); },
  t3Enabled: true,
  viewport: { width: 1440, height: 810 },
  deviceScaleFactor: 2,
});
test.beforeEach(({ design }) => {
  Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: design.controlOrigin, active: true, agentOpen: true, targetRef: 'term_fixture', fail: false, sent: [] });
});

const copy = {
  ru: { options: 'Способ отправки', modes: ['Отправить', 'В очередь', 'В пул', 'Сохранить'], photo: 'Фото',
    drawing: 'Комментарий к рисунку', strokes: '1 штрих', cancelDrawing: 'Отмена',
    all: 'Все комментарии', remove: 'Убрать из пула', badge: 'В пуле', sent: 'Отправлено', saved: 'Сохранён', add: 'Добавить в пул', close: 'Закрыть комментарий', resolve: 'Решить', reopen: 'Открыть снова', delete: 'Удалить', queuedAtAgent: 'В очереди агента' },
  en: { options: 'Delivery options', modes: ['Send', 'Queue', 'Add to pool', 'Save'], photo: 'Photo',
    drawing: 'Comment on drawing', strokes: '1 stroke', cancelDrawing: 'Cancel',
    all: 'All comments', remove: 'Remove from pool', badge: 'Queued', sent: 'Sent', saved: 'Saved', add: 'Add to pool', close: 'Close comment', resolve: 'Resolve', reopen: 'Reopen', delete: 'Delete', queuedAtAgent: 'Queued for agent' },
} as const;

async function box(locator: Locator) {
  const result = await locator.boundingBox();
  if (!result) throw new Error('Expected visible element bounds');
  return result;
}

async function expectThreadActions(page: Page, thread: Locator, labels: typeof copy.ru | typeof copy.en) {
  const close = thread.locator('.thread-detail-heading > button').filter({ has: page.locator('svg') });
  await expect(close.locator('svg')).toHaveCount(1);
  await expect(close).toHaveAccessibleName(labels.close);
  const footer = thread.locator('footer');
  const actions = footer.locator('.thread-status-actions .discussion-icon-btn');
  const poolStatus = thread.locator('.thread-primary-message').getByText(labels.badge, { exact: true });
  await expect(poolStatus).toBeVisible();
  await expect(poolStatus).toHaveCSS('align-items', 'center');
  await expect(actions).toHaveCount(3);
  await expect(footer.getByRole('button')).toHaveCount(7);
  const submit = footer.locator('button[type=submit]');
  await expect(submit).toBeDisabled();
  await expect(poolStatus).toHaveCSS('border-top-width', '0px');
  for (const [index, label] of [labels.remove, labels.resolve, labels.delete].entries()) {
    const action = actions.nth(index);
    await expect(action).toHaveAccessibleName(label);
    await expect(action).toHaveText('');
    await expect(action.locator('svg')).toHaveCount(1);
    await expect(action).not.toHaveAttribute('title', /.+/);
    await action.hover();
    await expect(page.getByRole('tooltip')).toHaveText(label);
  }
  const trash = actions.last();
  await expect(trash.locator('svg.lucide-trash > path')).toHaveCount(3);
  await expect(trash.locator('svg.lucide-trash-2')).toHaveCount(0);
  await expect(trash).toHaveCSS('color', await thread.evaluate(element => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--text-error)';
    element.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }));
  const [left, right, replyAction, bounds] = await Promise.all([box(footer.getByTestId('review-attach-button')), box(actions.last()), box(submit), box(footer)]);
  expect(left.x).toBeCloseTo(bounds.x);
  expect(right.x + right.width).toBeLessThan(replyAction.x);
  await page.mouse.move(0, 0);
  await expect(page.getByRole('tooltip')).toBeHidden();
}

async function expectCommentTypography(textarea: Locator) {
  await expect(textarea).toHaveCSS('font-size', '13px');
  await expect(textarea).toHaveCSS('line-height', '18.85px');
  const placeholder = await textarea.evaluate(element => {
    const { fontSize, lineHeight } = getComputedStyle(element, '::placeholder');
    return { fontSize, lineHeight };
  });
  expect(placeholder).toEqual({ fontSize: '13px', lineHeight: '18.85px' });
}

async function expectActionRow(form: Locator) {
  const [attach, agent, split, bounds] = await Promise.all([box(form.getByTestId('review-attach-button')),
    box(form.locator('.agent-delivery-picker > button')), box(form.locator('.comment-pool-split')), box(form)]);
  expect(attach.x + attach.width).toBeLessThan(agent.x);
  expect(split.x - (agent.x + agent.width)).toBeCloseTo(8);
  for (const item of [attach, agent]) expect(item.y + item.height / 2).toBeCloseTo(split.y + split.height / 2);
  expect(attach.x - bounds.x).toBeCloseTo(16);
  expect(bounds.x + bounds.width - split.x - split.width).toBeCloseTo(16);
}

async function expectComposerLayout(page: Page, form: Locator, labels: typeof copy.ru | typeof copy.en, info: TestInfo, stem: string) {
  const textarea = form.getByRole('textbox');
  await expect(form).toHaveCSS('width', '368px');
  await expectCommentTypography(textarea);
  await expect(textarea).toHaveCSS('height', '72px');
  const heading = await box(form.locator('header'));
  const strip = form.getByTestId('review-attachment-drafts');
  const firstField = await strip.count() ? strip : textarea;
  expect((await box(firstField)).y - heading.y - heading.height).toBeCloseTo(10);
  await expect(form.getByTestId('review-attach-button')).toHaveText(labels.photo);
  await expect(form.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', /^Orca · /);
  const picker = form.locator('.agent-delivery-picker > button');
  await page.mouse.move(0, 0);
  await expect(picker).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(picker).toHaveCSS('border-top-width', '0px');
  await picker.hover();
  await expect(picker).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await picker.click();
  await expect(picker).toHaveAttribute('aria-expanded', 'true');
  await page.mouse.move(0, 0);
  await expect(picker).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await picker.blur();
  await expect(page.getByRole('tooltip')).toBeHidden();
  await form.screenshot({ path: info.outputPath(`${stem}-empty.png`), animations: 'disabled' });

  await textarea.fill('A line of comment text\n'.repeat(7));
  await expect.poll(async () => (await box(textarea)).height).toBeGreaterThan(72);
  await textarea.clear();
  await expect(textarea).toHaveCSS('height', '72px');
  await textarea.blur();

  await form.locator('input[type=file]').setInputFiles({
    name: 'reference.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64'),
  });
  const photo = form.getByAltText('reference.png');
  await expect(photo).toBeVisible();
  const thumb = await box(photo);
  expect(thumb.y + thumb.height).toBeLessThan((await box(textarea)).y);
  await expectActionRow(form);
  await form.screenshot({ path: info.outputPath(`${stem}-composer.png`), animations: 'disabled' });

  const options = form.getByRole('button', { name: labels.options });
  await options.click();
  const menu = page.getByRole('menu', { name: labels.options });
  await expect(menu.getByRole('menuitemradio')).toHaveText([...labels.modes]);
  await expect(menu.getByRole('separator')).toHaveCount(1);
  await expect(menu.getByRole('menuitemradio', { name: labels.modes[1] })).toBeDisabled();
  await expect.poll(async () => {
    const [menuBox, popoverBox, anchor] = await Promise.all([box(menu), box(form), box(options)]);
    return Math.abs(menuBox.x + menuBox.width - anchor.x - anchor.width) < 0.5
      && menuBox.x < anchor.x && menuBox.x + menuBox.width <= popoverBox.x + popoverBox.width
      && (menuBox.y >= anchor.y + anchor.height || menuBox.y + menuBox.height <= anchor.y);
  }).toBe(true);
  const separator = menu.getByRole('separator');
  await expect(separator).toHaveCSS('height', '1px');
  const divider = await box(separator);
  const pool = await box(menu.getByRole('menuitemradio', { name: labels.modes[2] }));
  const save = await box(menu.getByRole('menuitemradio', { name: labels.modes[3] }));
  expect(divider.y).toBeGreaterThanOrEqual(pool.y + pool.height);
  expect(divider.y + divider.height).toBeLessThanOrEqual(save.y);
  await page.screenshot({ path: info.outputPath(`${stem}-menu.png`), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(options).toBeFocused();
}

async function create(page: Page, form: Locator, text: string, action: () => Promise<void>) {
  await form.getByRole('textbox').fill(text);
  const saved = page.waitForResponse(response => response.url().endsWith('/design_create_comment'));
  await action();
  const response = await saved;
  expect(response.ok(), await response.text()).toBe(true);
  const thread = threadSchema.parse((await response.json()).data);
  await expect(form).toBeHidden();
  await expect(page.locator('.canvas-thread-popup')).toHaveAttribute('data-thread-id', thread.id);
  return thread;
}

async function expectDrawingFile(body: string, sha256: string) {
  const files = body.split('\n').find(line => line.startsWith('Files:'));
  const png = /`([^`]+-drawing\.png)`/.exec(files ?? '')?.[1];
  if (!png) throw new Error('The Orca or T3 file list has no drawing PNG');
  expect(files?.match(/-drawing\.png/g)).toHaveLength(1);
  const bytes = await readFile(png);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(sha256);
  const image = sharp(bytes);
  expect((await image.metadata()).format).toBe('png');
  const { data, info: { width, height, channels } } = await image.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(width).toBeGreaterThan(100);
  expect(height).toBeGreaterThan(100);
  const centerX = Math.floor(width / 2), centerY = Math.floor(height / 2);
  const copper = Array.from({ length: 9 }, (_, dy) => (width * (centerY - 4 + dy) + centerX) * channels).some(offset => {
    const [red = 0, green = 0, blue = 0] = data.subarray(offset, offset + 3);
    return red - green > 24 && green - blue > 10;
  });
  expect(copper, 'The composited PNG contains the drawn copper stroke at its center').toBe(true);
}

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`CQ01 and CQ02 in ${theme} ${language}`, async ({ design, page }, info) => {
      const labels = copy[language];
      const [send, queue, pool, save] = labels.modes;
      const boardName = 'H01 · Начальная страница · Гибрид';
      await design.client.operation('design_set_artboard_appearance', {
        workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
        artboardId: desktopBoard, name: boardName, theme: 'light',
      }, applySchema);
      await page.addInitScript(({ theme, language }) => {
        if (window !== window.top) return;
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, { theme, language });
      await page.goto(canvasUrl(design));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const discussions = page.getByRole('button', { name: labels.all, exact: true });
      await discussions.click();
      const form = await openComment(page);
      await expectComposerLayout(page, form, labels, info, 'cq01');

      const sendMenu = form.getByRole('button', { name: labels.options, exact: true });
      await sendMenu.click();
      await expect(page.getByRole('menu', { name: labels.options })).toHaveCSS('position', 'fixed');
      const sendOffset = await moveCommentPopupLeft(form);
      expect(sendOffset).toBeLessThan(-20);
      await expect(page.getByRole('menu', { name: labels.options })).toHaveCount(0);
      const { id: first } = await create(page, form, 'Send with Enter', async () => {
        await expect(form.getByRole('button', { name: send, exact: true })).toBeEnabled();
        await form.getByRole('textbox').press('Enter');
      });
      await expect(page.locator('.canvas-thread-popup')).not.toHaveCSS('translate', 'none');
      await expect.poll(() => orca.state.sent).toHaveLength(1);
      expect(orca.state.sent[0]).toContain('threadId=' + first);
      const row = (id: string) => page.getByTestId('discussions-panel').locator('[data-thread-id="' + id + '"]');
      const sent = row(first).getByRole('button', { name: labels.add, exact: true });
      await expect(sent.getByText(labels.sent, { exact: true })).toHaveCSS('opacity', '1');
      await sent.hover();
      await expect(sent.getByText(pool, { exact: true })).toHaveCSS('opacity', '1');
      await expect(sent.getByText(labels.sent, { exact: true })).toHaveCSS('opacity', '0');
      await page.screenshot({ path: info.outputPath('cq02-sent-hover.png'), animations: 'disabled' });

      const second = await openComment(page, 'Explore the product');
      await create(page, second, 'Send with primary action', () => second.getByRole('button', { name: send, exact: true }).click());
      await expect.poll(() => orca.state.sent).toHaveLength(2);

      await discussions.click();
      const local = await openComment(page, 'Sign in');
      await selectCommentDelivery(page, local, save);
      await expectActionRow(local);
      await expect(local.getByRole('button', { name: save, exact: true })).toBeVisible();
      const { id: localId } = await create(page, local, 'Saved without an agent', async () => {
        await expect(local.getByRole('button', { name: save, exact: true })).toBeEnabled();
        await local.getByRole('textbox').press('Enter');
      });
      expect(orca.state.sent).toHaveLength(2);

      const frame = page.frameLocator('article.artboard.active iframe');
      await pickCommentTarget(page, frame.locator('[data-design-id="hero-title"]'));
      const pooled = page.locator('.canvas-comment-composer');
      await selectCommentDelivery(page, pooled, pool);
      await expectActionRow(pooled);
      const picker = pooled.locator('.agent-delivery-picker > button');
      await picker.click();
      await expect(page.getByTestId('agent-target-picker')).toBeVisible();
      expect(await moveCommentPopupLeft(pooled)).toBeLessThan(-20);
      await expect(page.getByTestId('agent-target-picker')).toHaveCount(0);
      const { id: poolId } = await create(page, pooled, 'Send in a batch', () => pooled.getByRole('button', { name: pool, exact: true }).click());
      await expect(page.locator('.canvas-thread-popup')).not.toHaveCSS('translate', 'none');
      const plane = page.locator('.comment-pool-segment > button');
      await expect(plane).toHaveText('1');
      expect(orca.state.sent).toHaveLength(2);
      await discussions.click();
      await row(poolId).locator('.discussion-row-body').click();
      const thread = page.locator('.canvas-thread-popup');
      await expectThreadActions(page, thread, labels);
      await thread.getByRole('textbox').blur();
      await thread.screenshot({ path: info.outputPath('cq02-thread.png'), animations: 'disabled' });
      const byline = thread.locator('.thread-detail-byline .truncate');
      await expect(byline).toHaveAttribute('data-tooltip', boardName);
      await expect(byline).toHaveText(language === 'ru'
        ? /^\d{2}:\d{2} · H01 · Гибрид$/
        : /^\d{2}:\d{2} · H01 · Hybrid$/);
      const footer = thread.locator('footer');

      // Keep the draft and thread in the pool when adding a local reply.
      const reply = thread.getByRole('textbox');
      await expectCommentTypography(reply);
      const short = await box(reply);
      await reply.fill('Reply line one');
      await reply.press('Shift+Enter');
      await reply.press('End');
      await reply.press('x');
      await expect.poll(async () => (await box(reply)).height).toBeGreaterThan(short.height);
      await selectCommentDelivery(page, footer, save);
      await footer.getByRole('button', { name: save, exact: true }).click();
      await expect(thread.locator('.thread-replies')).toContainText('Reply line one');
      await expect(thread.locator('.thread-replies')).toHaveCSS('border-inline-start-width', '1px');
      await reply.focus();
      await expect(reply).toHaveCSS('outline-style', 'none');
      await expect(reply).toHaveCSS('box-shadow', /0px 0px 0px 1px inset/);
      await plane.click();
      await expect.poll(() => orca.state.sent).toHaveLength(3);
      await expect(plane).toBeHidden();
      await expect(row(poolId).getByRole('button', { name: labels.add, exact: true })).toBeVisible();
      await expect(thread.locator('.thread-primary-message').getByText(labels.sent + ' · Orca', { exact: true })).toBeVisible();
      await expect(footer.getByText(labels.sent + ' · Orca', { exact: true })).toHaveCount(0);
      await expect(footer.getByRole('button', { name: labels.add, exact: true })).toBeVisible();

      await row(localId).locator('.discussion-row-body').click();
      await expect(footer.locator('button[type=submit]')).toBeDisabled();
      await expect(footer.getByRole('button', { name: labels.add, exact: true })).toBeVisible();
      await footer.getByRole('button', { name: labels.resolve, exact: true }).click();
      await expect(footer.locator('.thread-status-actions .discussion-icon-btn')).toHaveCount(2);
      await expect(footer.getByRole('button', { name: labels.add, exact: true })).toHaveCount(0);
      await footer.getByRole('button', { name: labels.reopen, exact: true }).click();
      await expect(footer.getByRole('button', { name: labels.add, exact: true })).toBeVisible();
      await footer.getByRole('button', { name: labels.delete, exact: true }).click();
      await expect(thread).toBeHidden();

      await page.goto(canvasUrl(design));
      await page.getByRole('button', { name: /^(Оставить комментарий|Leave comment)$/ }).click();
      await pickCommentTarget(page, frame.locator('.eyebrow').first());
      const queued = page.locator('.canvas-comment-composer');
      await selectCommentDelivery(page, queued, send);
      await chooseT3(page, queued, beta);
      await selectCommentDelivery(page, queued, queue);
      await expectActionRow(queued);
      const { id: queuedId } = await create(page, queued, 'Queue on busy T3 Code', () => queued.getByRole('button', { name: queue, exact: true }).click());
      await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([beta]);
      await page.goto(canvasUrl(design) + '&threadId=' + queuedId);
      await expect(thread.locator('[data-delivery-status="queued"]')).toBeVisible();
      await expect(footer.getByText(labels.queuedAtAgent, { exact: true })).toHaveCount(0);
      expect(orca.state.sent).toHaveLength(3);
    });

    test(`drawing composer in ${theme} ${language}`, async ({ design, page }, info) => {
      const labels = copy[language];
      const [send, queue, pool, save] = labels.modes;
      await page.addInitScript(({ theme, language }) => {
        if (window !== window.top) return;
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, { theme, language });
      await page.goto(canvasUrl(design));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

      const form = await openPencilComposer(page);
      await expect(form.getByRole('heading', { name: labels.drawing })).toBeVisible();
      await expect(form.locator('header').getByText(labels.strokes, { exact: true })).toBeVisible();
      await expect(form.getByRole('button', { name: labels.cancelDrawing })).toBeVisible();
      const snapshot = form.getByTestId('review-attachment-drafts').getByAltText('drawing.png');
      await expect(snapshot).toBeVisible();
      await expect.poll(() => snapshot.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(100);
      await expect(form.getByRole('button', { name: send, exact: true })).toBeEnabled();
      const snapshotUrl = await snapshot.getAttribute('src');
      await expectComposerLayout(page, form, labels, info, 'drawing');
      await form.getByRole('button', { name: labels.cancelDrawing }).click();
      await expect(form).toHaveCount(0);
      await page.getByTestId('pencil-confirm').click();
      await expect(form.getByAltText('reference.png')).toBeVisible();
      await expect(snapshot).toHaveAttribute('src', snapshotUrl ?? '');

      const canvas = page.locator('.canvas-space');
      const transform = await canvas.evaluate(element => getComputedStyle(element).transform);
      const plane = page.locator('.comment-pool-segment > button');
      for (const [index, mode] of [send, pool, save, queue].entries()) {
        const composer = index === 0 ? form : await openPencilComposer(page);
        await expect(composer.getByAltText('drawing.png')).toBeVisible();
        if (mode === queue) {
          await selectCommentDelivery(page, composer, send);
          await chooseT3(page, composer, beta);
        }
        await selectCommentDelivery(page, composer, mode);
        await expectActionRow(composer);
        const submit = composer.getByRole('button', { name: mode, exact: true });
        const body = `Check the sketch: ${mode}`;
        const thread = await create(page, composer, body, () => submit.click());
        expect(thread.drawingGeometry?.layers[0]?.strokes).toHaveLength(1);
        const attachments = thread.messages[0]?.attachments;
        expect(attachments?.map(image => image.fileName)).toEqual(index === 0 ? ['drawing.png', 'reference.png'] : ['drawing.png']);
        const automatic = attachments?.[0];
        if (!automatic) throw new Error('The saved discussion has no drawing attachment');
        expect(automatic).toMatchObject({ attachmentId: thread.drawingAttachmentId, mimeType: 'image/png' });
        await expect(page.locator(`.comment-pin[data-thread-id="${thread.id}"]`)).toBeVisible({ timeout: 2000 });
        await expect(page.locator(`[data-drawing-thread-id="${thread.id}"] path`)).toHaveCount(1);
        await expect(canvas).toHaveCSS('transform', transform);
        if (mode === send) {
          await expect.poll(() => orca.state.sent).toHaveLength(1);
          await expectDrawingFile(orca.state.sent[0] ?? '', automatic.sha256);
          expect(orca.state.sent[0]).toContain('-reference.png');
        }
        if (mode === pool) {
          await expect(plane).toHaveText('1');
          await expect.poll(() => orca.state.sent).toHaveLength(1);
          await plane.click();
          await expect.poll(() => orca.state.sent).toHaveLength(2);
          expect(orca.state.sent[1]).toContain(body);
          await expectDrawingFile(orca.state.sent[1] ?? '', automatic.sha256);
          await expect(plane).toBeHidden();
        }
        if (mode === queue) {
          await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([beta]);
          const [queued] = await requireT3(design).sends();
          await expectDrawingFile(queued?.body ?? '', automatic.sha256);
        }
      }
      expect(orca.state.sent).toHaveLength(2);
      await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([beta]);
    });
  }
}

test('retrying a failed local save in the same draft keeps the selected mode', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  await expect(form.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', /^Orca · /);
  await page.setViewportSize({ width: 320, height: 660 });
  await expectCommentTypography(form.getByRole('textbox'));
  await form.getByRole('button', { name: 'Способ отправки' }).click();
  const menu = page.getByRole('menu', { name: 'Способ отправки' });
  await expect(menu).toBeVisible();
  const [menuBox, formBox] = await Promise.all([box(menu), box(form)]);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(formBox.x + formBox.width);
  await menu.getByRole('menuitemradio', { name: 'Сохранить' }).click();
  const body = 'Keep this recovered draft local';
  await form.getByRole('textbox').fill(body);
  await page.route('**/api/operations/design_create_comment', route => route.fulfill({
    json: { ok: false, error: { code: 'invalid_input', message: 'Fixture rejected the first save' } },
  }), { times: 1 });
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText('Fixture rejected the first save');
  await expect(form.getByRole('textbox')).toHaveValue(body);
  await expect(form.locator('.agent-delivery-picker > button')).toBeVisible();
  let dispatches = 0;
  page.on('request', request => { if (request.url().endsWith('/dispatch-agent')) dispatches++; });
  const { id } = await create(page, form, body, () => form.getByRole('button', { name: 'Сохранить', exact: true }).click());
  await expect(page.locator('.comment-pin')).toHaveCount(1);
  expect(dispatches).toBe(0);
  expect(orca.state.sent).toEqual([]);
  await page.goto(canvasUrl(design) + '&threadId=' + id);
  await expectCommentTypography(page.locator('.canvas-thread-popup').getByRole('textbox'));
});

test('saves the drawing PNG when staging uploads are unavailable', async ({ design, page }) => {
  await page.route('**/api/identity', async route => {
    const response = await route.fetch();
    const identity = await response.json();
    identity.data.operations = identity.data.operations.filter((name: string) => name !== 'design_upload_review_attachment');
    await route.fulfill({ response, json: identity });
  });
  await page.goto(canvasUrl(design));
  const composer = await openPencilComposer(page);
  await expect(composer.getByAltText('drawing.png')).toHaveAttribute('src', /^data:image\/png;base64,/);
  await expect(composer.getByTestId('review-attach-button')).toHaveCount(0);
  await selectCommentDelivery(page, composer, 'Сохранить');
  const thread = await create(page, composer, 'Save without staging', () => composer.getByRole('button', { name: 'Сохранить', exact: true }).click());
  expect(thread.messages[0]?.attachments).toMatchObject([{ id: thread.drawingAttachmentId, fileName: 'drawing.png', mimeType: 'image/png' }]);
  await expect(page.locator('.canvas-thread-popup').getByAltText('drawing.png')).toBeVisible();
  expect(orca.state.sent).toEqual([]);
});
