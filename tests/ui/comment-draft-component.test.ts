import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium, expect as ui, type Browser, type Page } from '@playwright/test';
import { build } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

let browser: Browser;
let page: Page;
let script: string;
const origin = 'https://comment-draft.test';
const upload = '**/design_upload_review_attachment';

function gate() {
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const bundle = await build({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' }, build: {
    write: false, lib: { entry: fileURLToPath(new URL('../fixtures/comment-draft-component.tsx', import.meta.url)),
      formats: ['iife'], name: 'CommentDraftFixture' },
  } }).finally(() => vi.unstubAllEnvs());
  const assets = (Array.isArray(bundle) ? bundle : [bundle]).flatMap(result => 'output' in result ? result.output : []);
  const entry = assets.find(asset => asset.type === 'chunk' && asset.isEntry);
  if (!entry || entry.type !== 'chunk') throw new Error('Missing draft fixture entry');
  script = entry.code;
  browser = await chromium.launch();
});

afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<div id="fixture"></div>' }));
  await page.route(origin + '/?region', route => route.fulfill({ contentType: 'text/html', body: '<div id="fixture"></div>' }));
  await page.route(origin + '/api/identity', route => route.fulfill({ json: { ok: true, data: {
    actor: 'human', mode: 'server', previewOrigin: 'https://comment-preview.test',
    operations: ['design_upload_review_attachment', 'design_create_comment'],
  } } }));
});
afterEach(async () => { await page?.close(); });

test.each(['file', 'paste', 'region'] as const)('submits a %s attachment once and restores the action after a save rejection', async path => {
  await page.goto(origin + (path === 'region' ? '/?region' : '/'));
  const pageError = page.waitForEvent('pageerror');
  await page.addScriptTag({ content: script });
  const form = page.locator('form');
  const text = form.getByRole('textbox');
  const setupError = await Promise.race([pageError, text.waitFor()]);
  if (setupError) throw setupError;
  const primary = form.getByRole('button', { name: 'Save', exact: true });
  const stage = gate();
  const save = gate();
  const ids: string[] = [];
  const submitted: unknown[] = [];
  await page.route(upload, async route => {
    const { fileName, mimeType, base64 } = route.request().postDataJSON();
    const bytes = Buffer.from(base64, 'base64');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = 'att_' + sha256;
    ids.push(id);
    await stage.pending;
    await route.fulfill({ json: { ok: true, data: { id, attachmentId: id, sha256, fileName, mimeType,
      byteLength: bytes.length, url: `data:${mimeType};base64,${base64}`, resourceUri: '' } } });
  });
  await page.route('**/submit', async route => {
    submitted.push(route.request().postDataJSON());
    await save.pending;
    await route.fulfill({ body: 'Save rejected' });
  });

  try {
    const saveRequest = page.waitForRequest('**/submit');
    await text.fill('Keep this draft');
    await ui(primary).toBeEnabled();
    await ui(primary).toHaveText('Save');
    if (path === 'file') await form.locator('input[type=file]').setInputFiles({ name: 'picked.png', mimeType: 'image/png', buffer: Buffer.from('file bytes') });
    if (path === 'paste') await text.evaluate(input => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(['pasted bytes'], 'pasted.png', { type: 'image/png' }));
      input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
      if (input instanceof HTMLTextAreaElement) input.form?.requestSubmit();
    });
    else await text.press('Enter');
    await ui(form).toHaveAttribute('aria-busy', 'true');
    await ui(primary).toBeDisabled();
    expect(submitted).toEqual([]);
    if (path === 'region') await page.getByRole('button', { name: 'Finish capture' }).click();
    stage.release();
    expect((await saveRequest).postDataJSON()).toEqual(ids);
    await ui(form.getByText('Saving comment…')).toBeVisible();
    expect(submitted).toEqual([ids]);
    expect(ids).toHaveLength(1);
    await ui(primary).toHaveText('Save');
    save.release();
    await ui(form.getByRole('alert')).toHaveText('Save rejected');
    await ui(primary).toBeEnabled();
    await ui(primary).toHaveText('Save');
    await ui(text).toHaveValue('Keep this draft');
    await ui(form.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(1);
  } finally { stage.release(); save.release(); }
});
