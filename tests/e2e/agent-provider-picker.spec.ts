import type { Locator } from '@playwright/test';
import { z } from 'zod';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { test as base, expect } from './fixture.js';
import { fakeOrca } from '../fixtures/orca.js';
import { alpha, beta } from '../fixtures/t3code.js';
import { canvasUrl, chooseT3, desktopBoard, openComment, openPencilComposer, requireT3, saveComment, selectCommentDelivery, t3Target } from './agent-delivery-steps.js';

type BrowserErrors = { consoleErrors: string[]; pageErrors: string[] };

const test = base.extend<{ browserErrors: BrowserErrors }>({
  browserErrors: [async ({ context }, use) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    context.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    context.on('weberror', error => pageErrors.push(error.error().message));
    await use({ consoleErrors, pageErrors });
  }, { auto: true }],
});

test.use({ t3Enabled: true });
test.afterEach(async ({ context, browserErrors }) => {
  await context.close();
  expect(browserErrors).toEqual({ consoleErrors: [], pageErrors: [] });
});

test.describe('flat agent choices', () => {
  const orca = fakeOrca();
  test.use({
    userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0',
    orcaCommand: async ({}, use) => { await use(orca.run); },
  });

  test('browses Orca and T3 Code in the same list without selecting a recipient', async ({ design, page }) => {
    orca.state.origin = design.controlOrigin;
    orca.state.workingCopyId = design.workingCopyId;
    await page.goto(canvasUrl(design));
    const composer = await openComment(page);
    await composer.getByRole('button', { name: 'Выбрать тред' }).click();
    const menu = page.getByTestId('agent-target-picker');
    const group = menu.getByRole('radiogroup', { name: 'Агенты' });
    const orcaOption = group.getByRole('radio', { name: /^Orca · / });
    const t3 = t3Target(group, alpha);
    await expect(orcaOption).toBeVisible();
    await expect(t3).toBeVisible();
    await orcaOption.focus();
    await orcaOption.press('ArrowDown');
    await expect(t3).toBeFocused();
    await expect(t3).toHaveCSS('outline-width', '1px');
    await expect(t3).toHaveCSS('border-top-width', '0px');
    await expect(t3).toHaveAttribute('aria-checked', 'false');
    expect(orca.state.sent).toEqual([]);
    expect(await requireT3(design).sends()).toEqual([]);
  });
});

test('links a T3 project in English light theme and remembers its selection for this project only', async ({ design, page, context }, testInfo) => {
  const t3 = requireT3(design);
  await t3.configure({ unbound: true });
  await page.addInitScript(() => {
    if (window === window.top && location.pathname === '/') {
      localStorage.setItem('helpra.ui.language', 'en');
      localStorage.setItem('helpra-design-ui-theme', 'light');
    }
  });
  await page.goto(canvasUrl(design));
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const comment = await openComment(page);
  await comment.getByRole('button', { name: 'Choose thread' }).click();
  const menu = page.getByTestId('agent-target-picker');
  await expect(menu.getByText('Link this project to a T3 Code thread')).toBeVisible();
  const input = menu.getByRole('textbox', { name: 'T3 Code thread ID' });
  await expect(input).toHaveCSS('font-weight', '450');
  await input.fill(alpha);
  await expect(menu.getByRole('button', { name: 'Link project' })).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(menu.locator('select, [title]:not([title=""])')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('t3-link-light-en.png') });
  await input.press('Enter');
  await expect(menu).toBeHidden();
  expect(await t3.sends()).toEqual([]);
  await expect(comment.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', 'T3 Code · Design review');
  const other = await context.newPage();
  await other.goto(canvasUrl(design));
  const separate = await openComment(other);
  await expect(separate.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', 'Not connected');
  await expect(separate.getByRole('checkbox', { name: 'Send to agent' })).toHaveCount(0);
  await other.close();
  await expect(comment.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  const threadId = await saveComment(page, comment, 'Save without notifying the selected agent');
  await page.goto(canvasUrl(design) + '&threadId=' + threadId);
  await expect(page.locator('.canvas-thread-popup')).toContainText('Save without notifying the selected agent');
  expect(await t3.sends()).toEqual([]);
});

test('fits a scrollable dark picker at 320px with keyboard navigation and a long thread title', async ({ design, page }, testInfo) => {
  const t3 = requireT3(design);
  const longName = 'Обсуждение длинного заголовка ' + 'прототипа '.repeat(22);
  await t3.configure({ listOverrides: { [beta]: { title: longName } }, showOverrides: { [beta]: { title: longName } } });
  await page.goto(canvasUrl(design));
  const comment = await openComment(page);
  await expect(comment.getByRole('button', { name: 'Выбрать тред' })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 660 });
  const trigger = comment.getByRole('button', { name: 'Выбрать тред' });
  await trigger.click();
  const menu = page.getByTestId('agent-target-picker');
  await expect(t3Target(menu, beta)).toContainText(longName);
  await expect(menu.locator('select, [title]:not([title=""])')).toHaveCount(0);
  await expect.poll(async () => {
    const bounds = await menu.boundingBox();
    return Boolean(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.y >= 0 && bounds.y + bounds.height <= 660);
  }).toBe(true);
  const camera = await page.locator('.canvas-space').getAttribute('style');
  const first = t3Target(menu, alpha);
  const second = t3Target(menu, beta);
  await first.focus();
  await first.press('End');
  await expect(second).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('t3-picker-dark-ru-320.png') });
  await second.press('Enter');
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page.locator('.canvas-space')).toHaveAttribute('style', camera ?? '');
  expect(await t3.sends()).toEqual([]);
});

test('keeps a vanished explicit thread stale and allows a plain comment', async ({ design, page }) => {
  const t3 = requireT3(design);
  await page.goto(canvasUrl(design));
  const comment = await openComment(page);
  await chooseT3(page, comment, alpha);
  const stale = page.waitForResponse(async response => response.url().endsWith('/agent-targets') &&
    response.request().method() === 'GET' && response.ok() &&
    z.object({ data: scopedAgentTargetsSchema }).parse(await response.json()).data.selectionState === 'stale');
  await t3.configure({ omit: [alpha] });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await stale;
  await comment.getByRole('textbox').fill('A plain comment while the selected thread is unavailable');
  await comment.getByRole('button', { name: 'Способ отправки' }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Отправить' })).toBeDisabled();
  await page.keyboard.press('Escape');
  const trigger = comment.locator('.agent-delivery-picker > button');
  await expect(trigger).toHaveAttribute('data-tooltip', 'Выбрать тред');
  await trigger.click();
  await expect(page.getByTestId('agent-target-picker').getByText('Design review · Адресат недоступен')).toBeVisible();
  await page.keyboard.press('Escape');
  await saveComment(page, comment, 'A plain comment while the selected thread is unavailable');
  expect(await t3.sends()).toEqual([]);
});

test('explains an unsupported CLI while keeping comment save available', async ({ design, page }) => {
  const t3 = requireT3(design);
  await t3.configure({ unsupported: true });
  await page.goto(canvasUrl(design));
  const comment = await openComment(page);
  await expect(comment.getByRole('checkbox', { name: 'Отправить агенту' })).toHaveCount(0);
  await comment.getByRole('button', { name: 'Выбрать тред' }).click();
  const menu = page.getByTestId('agent-target-picker');
  await expect(menu.getByText('Версия T3 Code CLI не поддерживается')).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Настройка T3 CLI' })).toBeVisible();
  await page.keyboard.press('Escape');
  await saveComment(page, comment, 'A plain comment with an unsupported CLI');
  expect(await t3.sends()).toEqual([]);
});

test('keeps a stopped T3 server distinct from a missing CLI and reloads discovery', async ({ design, page }) => {
  const t3 = requireT3(design);
  await t3.configure({ readFailure: true });
  await page.goto(canvasUrl(design));
  const comment = await openComment(page);
  const trigger = comment.getByRole('button', { name: 'Выбрать тред' });
  await trigger.click();
  const menu = page.getByTestId('agent-target-picker');
  await expect(menu.getByText('T3 Code недоступен')).toBeVisible();
  await expect(menu).not.toContainText('fixture directory');
  await expect(comment.getByRole('checkbox', { name: 'Отправить агенту' })).toHaveCount(0);
  await t3.configure();
  await expect(t3Target(menu, alpha)).toBeVisible({ timeout: 18_000 });
  await expect(menu.getByText('T3 Code недоступен')).toHaveCount(0);
  expect(await t3.sends()).toEqual([]);
});

const locales = {
  ru: { picker: 'Выбрать тред', checkbox: 'Отправить агенту', search: 'Найти тред', ready: 'Готов',
    busy: 'Занят', review: 'На одобрение', context: 'Контекст и проверка', inline: 'Статус одобрения макета', rework: 'На переделку' },
  en: { picker: 'Choose thread', checkbox: 'Send to agent', search: 'Find a thread', ready: 'Ready',
    busy: 'Busy', review: 'Review', context: 'Context and validation', inline: 'Artboard approval status', rework: 'Needs rework' },
} as const;

for (const language of ['ru', 'en'] as const) {
  for (const theme of ['dark', 'light'] as const) {
    test('uses the same compact picker on every compose surface in ' + language + ' ' + theme, async ({ design, page }, testInfo) => {
      const t3 = requireT3(design);
      const copy = locales[language];
      const longTitle = 'Prototype review '.repeat(15).trim();
      await t3.configure({ listOverrides: { [beta]: { title: longTitle } }, showOverrides: { [beta]: { title: longTitle } } });
      await page.addInitScript(({ language, theme }) => {
        if (window !== window.top || location.pathname !== '/') return;
        localStorage.setItem('helpra.ui.language', language);
        localStorage.setItem('helpra-design-ui-theme', theme);
      }, { language, theme });
      const url = canvasUrl(design);
      await page.goto(url);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      async function inspect(form: Locator, surface: string) {
        const trigger = form.getByRole('button', { name: copy.picker });
        if (surface === 'pencil' || surface === 'comment') {
          await expect(form.getByRole('button', { name: /Способ отправки|Delivery options/ })).toBeVisible();
        } else if (surface !== 'reply') {
          await expect(form.getByRole('checkbox', { name: copy.checkbox })).toBeChecked();
        }
        await trigger.click();
        const menu = page.getByTestId('agent-target-picker');
        await expect(menu.getByRole('searchbox', { name: copy.search })).toHaveCSS('font-weight', '450');
        const ready = t3Target(menu, alpha);
        const busy = t3Target(menu, beta);
        await expect(busy).toHaveAccessibleName(new RegExp(longTitle));
        if (['pencil', 'comment', 'reply'].includes(surface)) {
          await expect(ready).toHaveAttribute('aria-description', copy.ready);
          await expect(busy).toHaveAttribute('aria-description', new RegExp(copy.busy));
          await expect(busy.locator('.connection-picker-name')).toHaveCSS('font-weight', '500');
        } else {
          await expect(ready).toContainText(copy.ready);
          await expect(busy).toContainText(copy.busy);
          await expect(busy.locator('strong')).toHaveCSS('font-weight', '500');
        }
        await expect(menu.locator('select, [title]:not([title=""])')).toHaveCount(0);
        await menu.screenshot({ path: testInfo.outputPath('picker-' + surface + '.png') });
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
        await expect(trigger).toBeFocused();
      }
      const comment = await openComment(page);
      await inspect(comment, 'comment');
      const threadId = await saveComment(page, comment, 'Saved without a selected target');
      await page.goto(url + '&threadId=' + threadId);
      const thread = page.locator('.canvas-thread-popup');
      await thread.getByRole('button', { name: copy.context, exact: true }).click();
      await expect(thread.locator('footer').getByRole('button', { name: /Способ отправки|Delivery options/ })).toBeVisible();
      await inspect(thread.locator('footer'), 'reply');
      await chooseT3(page, thread, alpha);
      await page.goto(url);
      const pencil = await openPencilComposer(page);
      await selectCommentDelivery(page, pencil, /^(Отправить|Send)$/);
      await inspect(pencil, 'pencil');
      await page.goto(url);
      await page.getByRole('button', { name: copy.review, exact: true }).click();
      await page.getByTestId('approval-quick-rework-' + desktopBoard).click();
      await inspect(page.getByTestId('approval-quick-rework-popover'), 'quick-rework');
      await page.goto(url);
      await page.locator('article.artboard.active .artboard-approval-chip').click();
      const inline = page.getByRole('dialog', { name: copy.inline });
      await inline.getByRole('button', { name: copy.rework, exact: true }).click();
      await inspect(inline, 'inline-approval');
      expect(await t3.sends()).toEqual([]);
    });
  }
}
