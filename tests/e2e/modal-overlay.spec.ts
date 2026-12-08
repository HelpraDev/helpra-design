import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';

let fixture: ExternalEditorFixture;
let browser: Browser;
test.beforeAll(async () => {
  fixture = await externalEditorFixture({ tls: true });
  browser = await fixture.launchBrowser();
});
test.afterAll(async () => {
  try { await browser?.close(); } finally { await fixture?.close(); }
});

async function withCanvas(theme: 'dark' | 'light', run: (page: Page) => Promise<void>) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  try {
    await page.addInitScript(value => {
      localStorage.setItem('helpra-design-ui-theme', value);
      localStorage.setItem('helpra.ui.language', 'en');
    }, theme);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'en');
    await page.goto(`${fixture.controlOrigin}/?workingCopyId=${fixture.a.workingCopyId}&artboardId=artboard-landing-desktop`);

    await run(page);
  } finally { await page.close(); }
}

async function openStatusSettings(page: Page) {
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByRole('button', { name: 'Review actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Project statuses', exact: true }).click();
  return page.getByRole('dialog', { name: 'Project statuses', exact: true });
}

async function addStatus(settings: Locator) {
  await settings.getByRole('button', { name: /^Add status ·/ }).first().click();
  const page = settings.page();
  return page.getByRole('dialog', { name: 'Add status', exact: true });
}

async function openStatusDialog(page: Page) {
  return addStatus(await openStatusSettings(page));
}

async function withStatusDialog(theme: 'dark' | 'light', run: (page: Page, dialog: Locator) => Promise<void>) {
  await withCanvas(theme, async page => run(page, await openStatusDialog(page)));
}

async function bounds(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error('Expected visible geometry');
  return rect;
}

for (const theme of ['dark', 'light'] as const) {
  test(`browser history releases the retained canvas modal and its listbox in ${theme}`, async ({}, info) => {
    await withCanvas(theme, async page => {
      const canvas = page.locator('.external-canvas-surface .app-shell');
      await expect(canvas).toBeVisible();
      await canvas.evaluate(element => { element.setAttribute('data-retained-canvas', ''); });
      await page.locator('.project-menu-toggle').click();
      await page.locator('.project-menu').getByRole('button', { name: /settings/i }).click();

      const account = page.locator('.account-shell');
      await expect(account).toBeVisible();
      await page.goBack();
      await expect(canvas).toHaveAttribute('data-retained-canvas', '');
      const dialog = await openStatusDialog(page);
      const category = dialog.getByRole('combobox', { name: 'Category', exact: true });
      await category.click();
      await expect(page.getByRole('listbox', { name: 'Category', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden');

      await page.goForward();
      await expect(account.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible();
      await expect(canvas).toHaveAttribute('data-retained-canvas', '');
      await expect(page.locator('[data-modal-id], [data-modal-portal]')).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('');
      const home = account.getByRole('link', { name: 'Home', exact: true });
      await home.focus();
      await page.keyboard.press('Tab');
      await expect(account.getByRole('link', { name: 'Profile', exact: true })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(account).toBeVisible();
      await page.screenshot({ path: info.outputPath('settings-after-forward.png') });
    });
  });

  test(`clicking Category from a text context menu preserves field focus in ${theme}`, async () => {
    await withStatusDialog(theme, async (page, dialog) => {
      await dialog.getByRole('textbox', { name: 'Name', exact: true }).click({ button: 'right', position: { x: 10, y: 14 } });
      const context = page.getByRole('menu', { name: 'Text', exact: true });
      await expect(context).toBeVisible();
      const category = dialog.getByRole('combobox', { name: 'Category', exact: true });
      await category.click({ position: { x: Math.floor((await bounds(category)).width) - 14, y: 14 } });
      await expect(context).toBeHidden();
      await expect(page.getByRole('listbox', { name: 'Category', exact: true })).toBeVisible();
      await expect(category).toBeFocused();
    });
  });

  test(`status dropdown escapes a short modal and keeps focus in ${theme}`, async () => {
    await withCanvas(theme, async page => {
      const settings = await openStatusSettings(page);
      await settings.getByRole('button', { name: /^Edit status ·/ }).first().hover();
      const tooltip = page.getByRole('tooltip');
      await expect(tooltip).toHaveText('Edit status');
      await expectCompactPopup(tooltip, theme, 'tight');

      const dialog = await addStatus(settings);
      await dialog.evaluate(element => { element.style.maxHeight = '180px'; });
      const scroller = dialog.locator('.helpra-modal__body');
      const field = dialog.getByRole('combobox', { name: 'Color', exact: true });
      await field.scrollIntoViewIfNeeded();
      const scrollSize = () => scroller.evaluate(element => ({ width: element.scrollWidth, height: element.scrollHeight }));
      const initial = await scrollSize();
      await field.press('ArrowDown');

      const menu = page.getByRole('listbox', { name: 'Color', exact: true });
      await expect(menu).toHaveCSS('position', 'fixed');
      await expect(menu).toHaveAttribute('data-theme', theme);
      await expect(menu).toHaveAttribute('data-modal-portal', (await dialog.getAttribute('data-modal-id')) ?? 'missing');
      await expect(menu).not.toHaveAttribute('data-canvas-overlay');
      await expectCompactPopup(menu, theme);
      await expect.poll(scrollSize).toEqual(initial);

      const menuBox = await bounds(menu);
      const modal = await bounds(dialog);
      expect(menuBox.y + menuBox.height).toBeGreaterThan(modal.y + modal.height);

      const y = async () => (await menu.boundingBox())?.y ?? 0;
      const menuY = await y();
      const delta = await scroller.evaluate(element => {
        const before = element.scrollTop;
        element.scrollTop = before > 0 ? Math.max(0, before - 8) : 8;
        return element.scrollTop - before;
      });
      expect(delta).not.toBe(0);
      await expect.poll(y).toBeCloseTo(menuY - delta, 0);

      const otherTheme = theme === 'dark' ? 'light' : 'dark';
      await dialog.evaluate((element, value) => { element.dataset.theme = value; }, otherTheme);
      await expect(menu).toHaveAttribute('data-theme', otherTheme);
      await expectCompactPopup(menu, otherTheme);

      await field.press('Escape');
      await expect(menu).toBeHidden();
      await expect(dialog).toBeVisible();
      await expect(field).toBeFocused();
      await field.press('ArrowDown');
      await menu.getByRole('option', { name: 'Custom color', exact: true }).click();
      await expect(dialog.getByRole('textbox', { name: 'HEX color' })).toBeVisible();
      await expect(field).toHaveText('Custom color');
      await expect(field).toBeFocused();
      await field.press('ArrowDown');
      await field.press('Tab');
      await expect(menu).toBeHidden();
      const hex = dialog.getByRole('textbox', { name: 'HEX color' });
      await expect(hex).toBeFocused();

      await hex.click({ button: 'right' });
      const context = page.getByTestId('helpra-context-menu');
      await expect(context).toHaveAttribute('data-modal-portal', (await dialog.getAttribute('data-modal-id')) ?? 'missing');
      await expectCompactPopup(context, otherTheme, 'lift');
      await page.keyboard.press('Escape');
      await expect(context).toBeHidden();
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    });
  });

  test(`backdrop dismisses the popup before discarding the unsaved status in ${theme}`, async () => {
    await withStatusDialog(theme, async (page, dialog) => {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const name = dialog.getByRole('textbox', { name: 'Name', exact: true });
      const field = dialog.getByRole('combobox', { name: 'Color', exact: true });
      const listbox = page.getByRole('listbox', { name: 'Color', exact: true });
      await name.fill('Unsaved status');

      await name.click({ button: 'right' });
      const context = page.getByRole('menu', { name: 'Text', exact: true });
      await expect(context).toBeVisible();
      await page.mouse.click(16, 16);
      await expect(context).toBeHidden();
      await expect(name).toBeFocused();
      await expect(name).toHaveValue('Unsaved status');

      await field.click();
      await expect(listbox).toBeVisible();
      await page.mouse.click(16, 16);
      await expect(listbox).toBeHidden();
      await expect(dialog).toBeVisible();
      await expect(name).toHaveValue('Unsaved status');

      await page.mouse.click(16, 16);
      await expect(dialog).toBeHidden();
    });
  });

  test(`text context menu follows modal scroll and viewport resize and returns focus in ${theme}`, async () => {
    await withStatusDialog(theme, async (page, dialog) => {
      await dialog.evaluate(element => { element.style.maxHeight = '180px'; });
      const scroller = dialog.locator('.helpra-modal__body');
      const name = dialog.getByRole('textbox', { name: 'Name', exact: true });
      const context = page.getByRole('menu', { name: 'Text', exact: true });
      const menuHasFocus = () => context.evaluate(element => element.contains(document.activeElement));
      const rightClickPosition = { x: Math.floor((await bounds(name)).width) - 12, y: 15 };
      await name.click({ button: 'right', position: rightClickPosition });
      await expect(context).toBeVisible();
      await expect.poll(menuHasFocus, { timeout: 2000 }).toBe(true);

      const initial = await bounds(context);
      const fieldBeforeScroll = await bounds(name);
      await scroller.hover();
      await page.mouse.wheel(0, 16);
      await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      const fieldAfterScroll = await bounds(name);
      const scrollDelta = fieldBeforeScroll.y - fieldAfterScroll.y;
      expect(scrollDelta).toBeGreaterThan(0);
      await expect.poll(async () => (await bounds(context)).y).toBeCloseTo(initial.y - scrollDelta, 0);

      await page.setViewportSize({ width: 530, height: 410 });
      await expect(context).toBeVisible();
      await expect.poll(menuHasFocus).toBe(true);
      const fieldAfterResize = await bounds(name);
      await expect.poll(async () => {
        const menu = await bounds(context);
        return menu.x + menu.width;
      }).toBe(522);
      const resized = await bounds(context);
      const expectedY = initial.y + fieldAfterResize.y - fieldBeforeScroll.y;
      expect(resized.y).toBeCloseTo(Math.max(8, Math.min(expectedY, 402 - resized.height)), 0);

      await page.keyboard.press('Escape');
      await expect(context).toBeHidden();
      await expect(name).toBeFocused();
      await expect(dialog).toBeVisible();

      await name.click({ button: 'right' });
      await expect.poll(menuHasFocus).toBe(true);
      await page.keyboard.press('Tab');
      await expect(context).toBeHidden();
      await expect(dialog.getByRole('combobox', { name: 'Category', exact: true })).toBeFocused();
    });
  });

  test(`active color option stays inside the short modal listbox in ${theme}`, async () => {
    await withStatusDialog(theme, async (page, dialog) => {
      await page.setViewportSize({ width: 790, height: 410 });
      await dialog.evaluate(element => { element.style.maxHeight = '180px'; });
      const field = dialog.getByRole('combobox', { name: 'Color', exact: true });
      await field.press('Enter');
      const listbox = page.getByRole('listbox', { name: 'Color', exact: true });
      const first = listbox.getByRole('option', { name: 'Graphite', exact: true });
      await expect(field).toHaveAttribute('aria-activedescendant', await first.getAttribute('id') ?? '');
      const last = listbox.getByRole('option', { name: 'Custom color', exact: true });
      for (let index = 0; index < 7; index++) await page.keyboard.press('ArrowDown');
      await expect(field).toHaveAttribute('aria-activedescendant', await last.getAttribute('id') ?? '');

      async function expectActiveOptionInView() {
        await expect.poll(() => listbox.evaluate(element => element.scrollTop), { timeout: 2000 }).toBeGreaterThan(0);
        await expect.poll(async () => {
          const [menu, active] = await Promise.all([bounds(listbox), bounds(last)]);
          return active.y >= menu.y - 0.5 && active.y + active.height <= menu.y + menu.height + 0.5;
        }).toBe(true);
      }
      await expectActiveOptionInView();

      await page.setViewportSize({ width: 790, height: 350 });
      await expectActiveOptionInView();
    });
  });
}
