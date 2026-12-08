import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from '../e2e/fixture.js';
import type { DesignScenario } from '../e2e/fixture.js';
import type { Page } from '@playwright/test';

async function connect(page: Page, design: DesignScenario) {
 await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
 await page.getByLabel('Ключ доступа', { exact: true }).fill(design.token);
 await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
}
async function projectAction(page: Page, name: string) {
 await page.locator('.project-menu-toggle').click();
 await page.locator('.project-menu').getByRole('button', { name, exact: true }).click();
}

test('an unverified scenario stays usable without a canvas notice', async ({ page, design }) => {
 const entry = join(design.projectRoot, 'src/landing.html');
 await writeFile(entry, '<!doctype html><html><head><title>Live preview</title></head><body><h1>Live preview</h1><script>window.__HELPRA_SCENARIO_READY__ = false;</script></body></html>');
 await page.addInitScript(() => {
  window.addEventListener('message', event => {
   const frame = document.querySelector('article.artboard.active iframe');
   if (frame instanceof HTMLIFrameElement && event.source === frame.contentWindow && event.data?.type === 'ready') {
    frame.dataset.scenarioComplete = String(event.data.payload.complete);
   }
  });
 });
 await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing&artboardId=artboard-landing-desktop`);
 const active = page.locator('article.artboard.active');
 await expect(active.locator('iframe')).toHaveAttribute('data-scenario-complete', 'false');
 await expect(active.frameLocator('iframe').getByRole('heading', { name: 'Live preview' })).toBeVisible();
 await expect(active.locator('.preview-loading')).toHaveCount(0);
 await expect(page.locator('.global-notice')).toHaveCount(0, { timeout: 3000 });
});

test('temporary capacity errors recover without refreshing or moving the camera', async ({ page, design }) => {
 const attempts = new Map<string, number>();
 await page.route('**/api/operations/design_render', async route => {
  const id = String(route.request().postDataJSON().artboardId);
  const count = (attempts.get(id) ?? 0) + 1;
  attempts.set(id, count);
  if (count <= 2) await route.fulfill({ status: 429, json: { ok: false, error: { code: 'resource_limit', message: 'Render capacity full', details: { retryable: true } } } });
  else await route.continue();
 });
 await connect(page, design);
 await page.locator('.workspace').waitFor();
 const camera = await page.locator('.canvas-space').getAttribute('style');
 const selected = page.locator('article.artboard.active');
 await expect(selected.locator('iframe')).toHaveCount(1, { timeout: 60000 });
 await expect(selected.locator('.preview-loading')).toHaveCount(0);
 expect(attempts.get('artboard-landing-desktop')).toBe(3);
 expect(await page.locator('.canvas-space').getAttribute('style')).toBe(camera);
 await expect(page.locator('article.artboard[data-preview-status="error"]')).toHaveCount(0);
});

test('permanent failure waits for an explicit existing frame action', async ({ page, design }) => {
 let available = false, requests = 0;
 await page.route('**/api/operations/design_render', async route => {
  requests++;
  if (!available) await route.fulfill({ status: 503, json: { ok: false, error: { code: 'snapshot_unavailable', message: 'Saved snapshot unavailable' } } });
  else await route.continue();
 });
 await connect(page, design);
 const selected = page.locator('article.artboard.active');
 await expect(selected).toHaveAttribute('data-preview-status', 'error');
 const rejected = requests;
 await page.waitForTimeout(1800);
 expect(requests).toBe(rejected);
 available = true;
 await selected.locator('.artboard-placeholder').click();
 await expect(selected.locator('iframe')).toHaveCount(1, { timeout: 60000 });
 await expect(selected.locator('.preview-loading')).toHaveCount(0);
});

test('canvas avoids system reads during polling; active system reloads on a local source revision', async ({ page, design }) => {
 const nativeReads: string[] = [];
 let systemAvailable = false;
 await page.route('**/api/operations/design_get_system', async route => {
  if (!route.request().postDataJSON().browser && !systemAvailable)
   await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Controlled system read failure' } } });
  else await route.continue();
 });
 page.on('request', request => {
  if (!request.url().endsWith('/design_get_system')) return;
  const input = request.postDataJSON();
  if (!input.browser) nativeReads.push(String(input.contentRevision));
 });
 await connect(page, design);
 await expect(page.locator('article.artboard.active iframe')).toHaveCount(1, { timeout: 60000 });
 await page.waitForTimeout(12500);
 expect(nativeReads).toEqual([]);
 await projectAction(page, 'Дизайн-система');
 await expect.poll(() => nativeReads.length).toBe(1);
 await expect(page.locator('.global-error')).toContainText('Controlled system read failure');
 systemAvailable = true;
 await page.locator('.global-error').getByRole('button', { name: 'Повторить', exact: true }).click();
 await expect.poll(() => nativeReads.length).toBe(2);
 await expect(page.locator('.global-error')).toHaveCount(0);
 await expect(page.locator('.system-loading')).toHaveCount(0, { timeout: 60000 });
 const previous = nativeReads[0];
 const source = join(design.projectRoot, 'src/landing.html');
 await writeFile(source, (await readFile(source, 'utf8')) + '\n<!-- direct local edit -->');
 await expect.poll(() => nativeReads.length, { timeout: 60000 }).toBe(3);
 expect(nativeReads[1]).toBe(previous);
 expect(nativeReads[2]).not.toBe(previous);
 await projectAction(page, 'Холст');
 await page.waitForTimeout(12500);
 expect(nativeReads).toHaveLength(3);
});


test('leaving the project cancels capacity retry timers', async ({ page, design }) => {
 let requests = 0;
 await page.route('**/api/operations/design_render', async route => {
  requests++;
  await route.fulfill({ status: 429, json: { ok: false, error: { code: 'resource_limit', message: 'Capacity full', details: { retryable: true } } } });
 });
 await connect(page, design);
 await expect.poll(() => requests).toBeGreaterThan(0);
 await projectAction(page, 'Все проекты');
 await expect(page.locator('.workspace')).toHaveCount(0);
 const stoppedAt = requests;
 await page.waitForTimeout(1800);
 expect(requests).toBe(stoppedAt);
});


test('persistent capacity failures stop after five retries', async ({ page, design }) => {
 const attempts = new Map<string, number>();
 await page.route('**/api/operations/design_render', async route => {
  const id = String(route.request().postDataJSON().artboardId);
  attempts.set(id, (attempts.get(id) ?? 0) + 1);
  await route.fulfill({ status: 429, json: { ok: false, error: { code: 'resource_limit', message: 'Capacity full', details: { retryable: true } } } });
 });
 await connect(page, design);
 const selected = page.locator('article.artboard.active');
 await expect(selected).toHaveAttribute('data-preview-status', 'error', { timeout: 30000 });
 expect(attempts.get('artboard-landing-desktop')).toBe(6);
 await page.waitForTimeout(1800);
 expect(attempts.get('artboard-landing-desktop')).toBe(6);
});
