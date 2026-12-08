import { chromium, expect as ui, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { build } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, test } from 'vitest';
import { focusThemes } from '../fixtures/focus-styles.js';

let browser: Browser;
let page: Page;
let script: string;
let styles: string;

beforeAll(async () => {
  const result = await build({
    configFile: false, logLevel: 'silent',
    // The catalog supplies the canonical component stylesheet alongside the installed template.
    resolve: { alias: { '../styles.css': path.resolve('design-system/helpra/components/bundle.css') } },
    define: { 'process.env.NODE_ENV': '"development"' },
    build: { write: false, lib: { entry: 'tests/system/native-interaction-fixture.tsx', name: 'fixture', formats: ['iife'] } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!bundle || !('output' in bundle)) throw new Error('Missing fixture build output');
  const files = bundle.output;
  const js = files?.find(file => file.type === 'chunk');
  const css = files?.find(file => file.type === 'asset' && file.fileName.endsWith('.css'));
  if (!js || css?.type !== 'asset' || typeof css.source !== 'string') throw new Error('Missing fixture JS or CSS');
  script = js.code;
  styles = css.source;
  browser = await chromium.launch();
});
beforeEach(async () => { page = await browser.newPage(); });
afterEach(async () => { await page?.close(); });
afterAll(async () => { await browser?.close(); });

async function mount(fixture: 'shell' | 'dialogs' | 'autofocus-dialogs' | 'programmatic-dialogs' | 'resize-handles') {
  await page.setContent(`<!doctype html><body data-fixture="${fixture}"></body>`);
  await page.addStyleTag({ content: styles });
  page.setDefaultTimeout(3000);
  await page.addScriptTag({ content: script });
}

const resizerModes = focusThemes.flatMap(theme => (['none', 'active'] as const).map(forcedColors => ({ theme, forcedColors })));

test.each(resizerModes)('native resize handles keep one visible focus line in $theme with forced-colors $forcedColors', async ({ theme, forcedColors }) => {
  await mount('resize-handles');
  const overlay = await readFile('templates/native-components/components/styles.css', 'utf8');
  await page.addStyleTag({ content: overlay.replace(/^@import .*;$/gm, '') });
  await page.emulateMedia({ colorScheme: theme, forcedColors });
  await page.locator('html').evaluate((element, value) => { element.dataset.theme = value; }, theme);
  let color = theme === 'light' ? 'rgb(130, 120, 115)' : 'rgb(158, 146, 139)';
  if (forcedColors === 'active') {
    color = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.cssText = 'background-color: Highlight; forced-color-adjust: none';
      document.body.append(probe);
      const highlight = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return highlight;
    });
  }
  for (const [name, dimension] of [['Vertical resize', 'width'], ['Horizontal resize', 'height']] as const) {
    const handle = page.getByRole('separator', { name });
    await handle.hover();
    await page.keyboard.press('Tab');
    await ui(handle).toBeFocused();
    await ui(handle.and(page.locator(':hover:focus-visible'))).toHaveCount(1);
    await ui(handle).toHaveCSS('outline-style', 'none');
    await ui(handle).toHaveCSS('box-shadow', 'none');
    await ui(handle).toHaveCSS('forced-color-adjust', 'auto');
    const lineStyle = () => handle.evaluate((element, property) => {
      const line = getComputedStyle(element, '::before');
      return [line.backgroundColor, line[property], line.forcedColorAdjust];
    }, dimension);
    const expected = [color, '1px', forcedColors === 'active' ? 'none' : 'auto'];
    await ui.poll(lineStyle).toEqual(expected);
    await page.mouse.move(300, 300);
    await ui(handle.and(page.locator(':focus-visible:not(:hover)'))).toHaveCount(1);
    await ui.poll(lineStyle).toEqual(expected);
  }
});

test('shell renders both canonical navigation glyphs', async () => {
  await mount('shell');
  await ui(page.getByRole('button', { name: 'Chats' }).locator('svg.lucide-messages-square')).toBeVisible();
  await ui(page.getByRole('button', { name: 'Launch' }).locator('svg.lucide-rocket')).toBeVisible();
});

test('modal cycles over visible controls and restores the opener', async () => {
  await mount('dialogs');
  const opener = page.getByText('Open outer');
  await opener.click();
  const close = page.getByRole('button', { name: 'Закрыть окно' });
  await ui(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await ui(page.getByText('Open inner')).toBeFocused();
  await page.keyboard.press('Tab');
  await ui(close).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(opener).toBeFocused();
});

test.each(['dialogs', 'autofocus-dialogs'] as const)('%s: Escape restores the opener at each level when opened sequentially', async fixture => {
  await mount(fixture);
  await page.getByText('Open outer').click();
  const opener = page.getByText('Open inner');
  await opener.click();
  const inner = page.getByRole('dialog', { name: 'Inner' });
  const initial = fixture === 'autofocus-dialogs' ? inner.getByRole('textbox') : inner.getByRole('button', { name: 'Закрыть окно' });
  await ui(initial).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(inner).toHaveCount(0);
  await ui(opener).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(page.getByText('Open outer')).toBeFocused();
});

test('Tab and Shift+Tab skip an aria-hidden subtree between visible controls', async () => {
  await mount('dialogs');
  await page.getByRole('button', { name: 'Open tab order' }).click();
  const close = page.getByRole('button', { name: 'Закрыть окно' });
  const first = page.getByRole('button', { name: 'visible-first' });
  const second = page.getByRole('button', { name: 'visible-second' });
  await ui(close).toBeFocused();
  for (const target of [first, second, close]) {
    await page.keyboard.press('Tab');
    await ui(target).toBeFocused();
  }
  for (const target of [second, first, close]) {
    await page.keyboard.press('Shift+Tab');
    await ui(target).toBeFocused();
  }
});

test.each(['dialogs', 'autofocus-dialogs'] as const)('%s: dialogs opened together restore the original trigger after two Escape presses', async fixture => {
  await mount(fixture);
  const trigger = page.getByRole('button', { name: 'Open both' });
  await trigger.click();
  const inner = page.getByRole('dialog', { name: 'Inner' });
  const outer = page.getByRole('dialog', { name: 'Outer' });
  const initial = fixture === 'autofocus-dialogs' ? inner.getByRole('textbox') : inner.getByRole('button', { name: 'Закрыть окно' });
  await ui(initial).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(inner).toHaveCount(0);
  await ui(outer.getByRole('button', { name: 'Закрыть окно' })).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(outer).toHaveCount(0);
  await ui(trigger).toBeFocused();
});

test('Tab visits implicit contenteditable controls in DOM order and skips tabindex=-1 in both directions', async () => {
  await mount('dialogs');
  await page.getByRole('button', { name: 'Open editor' }).click();
  const close = page.getByRole('button', { name: 'Закрыть окно' });
  const editors = ['Bare editor', 'Rich editor', 'Plain editor', 'Empty tabindex editor'].map(name => page.getByRole('textbox', { name }));
  await ui(close).toBeFocused();
  for (const target of [...editors, page.getByRole('textbox', { name: 'Code' })]) {
    await page.keyboard.press('Tab');
    await ui(target).toBeFocused();
  }
  for (const target of [...editors.reverse(), close]) {
    await page.keyboard.press('Shift+Tab');
    await ui(target).toBeFocused();
  }
});

test('a textarea that handles Tab in React keeps focus and inserts an indent at the caret', async () => {
  await mount('dialogs');
  await page.getByRole('button', { name: 'Open editor' }).click();
  const code = page.getByRole('textbox', { name: 'Code' });
  await code.fill('ab');
  await code.press('ArrowLeft');
  await page.keyboard.press('Tab');
  await ui(code).toHaveValue('a  b');
  await ui(code).toBeFocused();
});

test('nested editors with an explicit tab stop participate in both directions', async () => {
  await mount('dialogs');
  await page.getByRole('button', { name: 'Open editor' }).click();
  const before = page.getByRole('button', { name: 'Before editors' });
  const outer = page.getByRole('textbox', { name: 'Outer editor' });
  const second = page.getByRole('textbox', { name: 'Second editor' });
  const nested = page.getByRole('textbox', { name: 'Nested editor' });
  const after = page.getByRole('button', { name: 'After editor' });
  const close = page.getByRole('button', { name: 'Закрыть окно' });
  await before.click();
  for (const target of [outer, after, second, nested, close]) {
    await page.keyboard.press('Tab');
    await ui(target).toBeFocused();
  }
  for (const target of [nested, second, after, outer, before]) {
    await page.keyboard.press('Shift+Tab');
    await ui(target).toBeFocused();
  }
});

test('programmatic autofocus keeps its position between DOM neighbours outside the Tab cycle', async () => {
  await mount('programmatic-dialogs');
  const opener = page.getByRole('button', { name: 'Open both' });
  await opener.click();
  const inner = page.getByRole('dialog', { name: 'Inner' });
  const field = inner.getByRole('textbox');
  const first = inner.getByRole('button', { name: 'First tab stop' });
  const action = inner.getByRole('button', { name: 'Inner action' });
  const close = inner.getByRole('button', { name: 'Закрыть окно' });
  await ui(field).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await ui(first).toBeFocused();
  await field.click();
  for (const target of [action, first, inner.getByRole('button', { name: 'Last in DOM' }), close, action]) {
    await page.keyboard.press('Tab');
    await ui(target).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await ui(inner).toHaveCount(0);
  const outer = page.getByRole('dialog', { name: 'Outer' });
  await ui(outer.getByRole('button', { name: 'Закрыть окно' })).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(outer).toHaveCount(0);
  await ui(opener).toBeFocused();
});

test('a suspended opening attempt cannot replace the successful opener', async () => {
  await mount('dialogs');
  const pending = page.getByRole('button', { name: 'Open pending dialog' });
  const ready = page.getByRole('button', { name: 'Open ready dialog' });
  const dialog = page.getByRole('dialog', { name: 'Document' });
  await pending.click();
  await ui(page.getByRole('status')).toHaveText('Waiting for dialog');
  await ui(dialog).toHaveCount(0);
  await ui(pending).toBeFocused();
  await ready.click();
  await ui(dialog.getByRole('textbox')).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(dialog).toHaveCount(0);
  await ui(ready).toBeFocused();
});

test('Suspense releases focus and scrolling while an open dialog is hidden and restores both on reveal', async () => {
  await mount('dialogs');
  const body = page.locator('body');
  await body.evaluate(element => { element.style.overflow = 'auto'; });
  const opener = page.getByRole('button', { name: 'Open ready dialog' });
  const dialog = page.getByRole('dialog', { name: 'Document' });
  const field = dialog.getByRole('textbox');
  const suspend = dialog.getByRole('button', { name: 'Suspend dialog' });
  await opener.click();
  await ui(body).toHaveCSS('overflow', 'hidden');
  await field.fill('Draft');
  await suspend.click();
  const resume = page.getByRole('button', { name: 'Resume dialog' });
  await ui(resume).toBeVisible();
  await ui(dialog).toBeHidden();
  await ui(body).toHaveCSS('overflow', 'auto');
  const cancel = page.getByRole('button', { name: 'Cancel loading' });
  await cancel.focus();
  await page.keyboard.press('Tab');
  await ui(resume).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await ui(cancel).toBeFocused();

  await resume.click();
  await ui(field).toHaveValue('Draft');
  await ui(body).toHaveCSS('overflow', 'hidden');
  const close = dialog.getByRole('button', { name: 'Закрыть окно' });
  await suspend.focus();
  await page.keyboard.press('Tab');
  await ui(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await ui(suspend).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(dialog).toHaveCount(0);
  await ui(opener).toBeFocused();
  await ui(body).toHaveCSS('overflow', 'auto');
});

test('500px drawer owns focus until Escape, selection, or a wider viewport', async () => {
  await page.setViewportSize({ width: 500, height: 800 });
  await mount('shell');
  const menu = page.getByRole('button', { name: 'Открыть навигацию' });
  const close = page.locator('aside').getByRole('button', { name: 'Закрыть навигацию' });
  await menu.click();
  await ui(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await ui(page.getByRole('button', { name: 'Launch' })).toBeFocused();
  await page.keyboard.press('Tab');
  await ui(close).toBeFocused();
  await page.keyboard.press('Escape');
  await ui(menu).toBeFocused();
  await menu.click();
  await page.getByRole('button', { name: 'Launch' }).click();
  await ui(menu).toBeFocused();
  await ui(page.getByRole('heading', { name: 'launch' })).toBeVisible();
  await menu.click();
  await ui(close).toBeFocused();
  await page.setViewportSize({ width: 1200, height: 800 });
  await ui(page.locator('aside')).not.toHaveAttribute('role', 'dialog');
  await page.getByRole('button', { name: 'Background' }).click();
  await ui(page.getByRole('button', { name: 'Background' })).toBeFocused();
});

test('double-click restores sidebar width after End', async () => {
  await mount('shell');
  const handle = page.getByRole('separator');
  await handle.press('End');
  await ui(handle).toHaveAttribute('aria-valuenow', '340');
  await handle.dblclick();
  await ui(handle).toHaveAttribute('aria-valuenow', '236');
  await ui(page.locator('.helpra-shell')).toHaveCSS('--helpra-sidebar-width', '236px');
});
