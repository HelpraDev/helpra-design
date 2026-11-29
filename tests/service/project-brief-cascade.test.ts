import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { stylesheetValues } from '../../src/brief/theme-css.js';
import { SearchBudget } from '../../src/search/budget.js';

let browser: Browser, page: Page;
beforeAll(async () => { browser = await chromium.launch(); page = await browser.newPage(); });
afterAll(async () => browser?.close());

const root = ':root { --bg: white }';
const cases = [
 { rule: ':root[data-theme="dark"] { --bg: black }', darkWhenFirst: 'black' },
 { rule: '[data-theme="dark"] { --bg: black }', darkWhenFirst: 'white' },
 { rule: '.dark { --bg: black }', darkWhenFirst: 'white' },
 { rule: '@media (prefers-color-scheme: dark) { :root { --bg: black } }', darkWhenFirst: 'white' },
 { rule: 'html.dark { --bg: black }', darkWhenFirst: 'black' },
 { rule: '.dark { --bg: black !important }', darkWhenFirst: 'black' },
];

test.each(cases)('matches Chromium for $rule before and after the root default', async ({ rule, darkWhenFirst }) => {
 for (const [css, dark] of [[rule + root, darkWhenFirst], [root + rule, 'black']] as const) {
  const digest = stylesheetValues(css, new SearchBudget()).get('--bg');
  expect(digest).toEqual({ light: 'white', dark });
  for (const theme of ['light', 'dark'] as const) {
   await page.emulateMedia({ colorScheme: theme });
   await page.setContent(`<!doctype html><html class="${theme}" data-theme="${theme}"><style>${css}</style></html>`);
   const computed = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
   expect(digest?.[theme]).toBe(computed);
  }
 }
});
