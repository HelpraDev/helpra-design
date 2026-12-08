import { chromium, expect as ui, type Browser } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, test } from 'vitest';
import { expectSelectionAligned, expectSelectionMotion } from '../fixtures/selection-motion.js';

let browser: Browser;
let script: string;
let style: string;

beforeAll(async () => {
  const result = await build({
    configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' },
    build: { write: false, lib: { entry: 'tests/fixtures/screen-constants-motion.tsx', name: 'fixture', formats: ['iife'] } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!bundle || !('output' in bundle)) throw new Error('Missing screen constants fixture');
  const js = bundle.output.find(file => file.type === 'chunk');
  const css = bundle.output.find(file => file.type === 'asset' && file.fileName.endsWith('.css'));
  if (!js || css?.type !== 'asset' || typeof css.source !== 'string') throw new Error('Incomplete fixture bundle');
  script = js.code;
  style = css.source;
  browser = await chromium.launch();
});

afterAll(async () => browser?.close());

test.each(['dark', 'light'] as const)('screen constant scope uses the shared indicator in %s', async theme => {
  const page = await browser.newPage({ colorScheme: theme });
  try {
    await page.setContent(`<!doctype html><html data-theme="${theme}"><body></body></html>`);
    await page.addStyleTag({ content: style });
    await page.addScriptTag({ content: script });
    const scopes = page.getByRole('radiogroup');
    const main = scopes.getByRole('radio').nth(0);
    const archive = scopes.getByRole('radio').nth(1);
    await ui(main).toBeChecked();
    await ui(page.getByText('radius.primary', { exact: true })).toBeVisible();
    await expectSelectionMotion(scopes, () => main.press('ArrowRight'));
    await ui(archive).toBeFocused();
    await ui(page.getByText('radius.legacy', { exact: true })).toBeVisible();
    await ui(page.getByText('radius.primary', { exact: true })).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await archive.press('ArrowRight');
    await expectSelectionAligned(scopes);
    await ui(page.getByText('radius.primary', { exact: true })).toBeVisible();
    await ui(page.getByText('radius.legacy', { exact: true })).toBeVisible();
  } finally {
    await page.close();
  }
});

test.each(['dark', 'light'] as const)('screen constant scope preserves system selection colors in %s', async theme => {
  const page = await browser.newPage({ colorScheme: theme, forcedColors: 'active' });
  try {
    await page.setContent(`<!doctype html><html data-theme="${theme}"><body></body></html>`);
    await page.addStyleTag({ content: style });
    await page.addScriptTag({ content: script });
    const scopes = page.getByRole('radiogroup');
    await scopes.getByRole('radio').first().press('ArrowRight');
    const archive = scopes.getByRole('radio').nth(1);
    await ui(archive).toBeChecked();
    await ui(scopes.locator('.sliding-pill')).toBeHidden();
    const system = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.cssText = 'background-color: Highlight; color: HighlightText; forced-color-adjust: none';
      document.body.append(probe);
      const { backgroundColor, color } = getComputedStyle(probe);
      probe.remove();
      return { backgroundColor, color };
    });
    await ui(archive).toHaveCSS('forced-color-adjust', 'none');
    await ui(archive).toHaveCSS('background-color', system.backgroundColor);
    await ui(archive).toHaveCSS('color', system.color);
  } finally {
    await page.close();
  }
});
