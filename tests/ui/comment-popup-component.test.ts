import { chromium, expect as ui, type Browser, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

let browser: Browser;
let page: Page;
let script: string;

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const bundle = await build({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' }, build: {
    write: false, lib: { entry: fileURLToPath(new URL('../fixtures/comment-popup-component.tsx', import.meta.url)),
      formats: ['iife'], name: 'CommentPopupFixture' },
  } }).finally(() => vi.unstubAllEnvs());
  const assets = (Array.isArray(bundle) ? bundle : [bundle]).flatMap(result => 'output' in result ? result.output : []);
  const chunk = assets.find(item => item.type === 'chunk' && item.isEntry);
  if (!chunk || chunk.type !== 'chunk') throw new Error('Missing component entry');
  script = chunk.code;
  browser = await chromium.launch();
});

afterAll(async () => { await browser?.close(); });

beforeEach(async () => {
  page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const error = page.waitForEvent('pageerror');
  const origin = 'https://comment-popup.test/';
  await page.route(origin, route => route.fulfill({ contentType: 'text/html', body:
    '<style>.comment-popup{position:fixed} header{height:24px}</style><div id="fixture"></div>' }));
  await page.goto(origin);
  await page.addScriptTag({ content: script });
  const setupError = await Promise.race([error, page.getByRole('region', { name: 'Comment card' }).waitFor()]);
  if (setupError) throw setupError;
});

afterEach(async () => { await page?.close(); });

test('keeps the same mounted shell and viewport origin through optimistic creation', async () => {
  const card = page.getByRole('region', { name: 'Comment card' });
  const header = card.locator('header');
  await ui(header).toBeVisible();
  const before = await header.boundingBox();
  if (!before) throw new Error('Missing popover header');
  const x = before.x + before.width / 2;
  const y = before.y + before.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 90, y + 32, { steps: 4 });
  await page.mouse.up();
  const moved = await header.boundingBox();
  expect(moved).toMatchObject({ x: before.x - 90, y: before.y + 32 });
  const node = await card.elementHandle();
  await card.getByRole('textbox').fill('Optimistic comment');
  await card.getByRole('button', { name: 'Create' }).click();
  await ui(card.getByRole('status')).toHaveText('Saving');
  await ui(card.getByText('Optimistic comment')).toBeVisible();
  expect(await header.boundingBox()).toEqual(moved);
  await card.getByRole('button', { name: 'Acknowledge', exact: true }).click();
  await ui(card.getByRole('textbox', { name: 'Reply' })).toBeVisible();
  expect(await card.evaluate((element, original) => element === original, node)).toBe(true);
  expect(await header.boundingBox()).toEqual(moved);
});

test('retains reply text on rejection and clears it only after acknowledgement', async () => {
  await page.getByRole('textbox', { name: 'First comment' }).fill('First comment');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('button', { name: 'Acknowledge', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Reply' });
  const submit = page.getByRole('button', { name: 'Submit reply' });
  await input.fill('Pending reply');
  await submit.click();
  await ui(input).toHaveValue('Pending reply');
  await ui(input).not.toBeEditable();
  await page.getByRole('button', { name: 'Reject reply' }).click();
  await ui(page.getByRole('alert')).toHaveText('Rejected');
  await ui(input).toHaveValue('Pending reply');
  await ui(input).toBeEditable();
  await submit.click();
  await page.getByRole('button', { name: 'Acknowledge reply' }).click();
  await ui(input).toHaveValue('');
});

test('releases capture when the draft header is replaced during a held drag', async () => {
  const card = page.getByRole('region', { name: 'Comment card' });
  await card.getByRole('button', { name: 'Create' }).click();
  const header = card.locator('header');
  const before = await header.boundingBox();
  if (!before) throw new Error('Missing draft header');
  const x = before.x + before.width / 2;
  const y = before.y + before.height / 2;
  const root = page.locator('html');
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x + 40, y + 28);
    await ui(root).toHaveClass(/comment-popup-pointer-captured/);
    await card.getByRole('button', { name: 'Acknowledge' }).evaluate(button => (button as HTMLButtonElement).click());
    await ui(card.getByRole('textbox', { name: 'Reply' })).toBeVisible();
    await page.mouse.move(x + 72, y + 36);
    expect(await header.boundingBox()).toMatchObject({ x: before.x + 72, y: before.y + 36 });
  } finally {
    await page.mouse.up();
  }
  await ui(root).not.toHaveClass(/comment-popup-(pointer-captured|dragging)/);
});

test('consumes the draft when a successful save cannot open the thread', async () => {
  await page.getByRole('textbox', { name: 'First comment' }).fill('Already saved');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.getByRole('button', { name: 'Change tool' }).click();
  await page.getByRole('button', { name: 'Acknowledge' }).click();
  await ui(page.getByRole('region', { name: 'Comment card' })).toBeHidden();
  await page.getByRole('button', { name: 'New draft' }).click();
  await ui(page.getByRole('textbox', { name: 'First comment' })).toHaveValue('');
});
