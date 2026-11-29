import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from '../e2e/fixture.js';
import { artboardSchema, canvasSchema, pageSchema } from '../../src/contracts/project.js';

function gate() {
 let release = () => {};
 const promise = new Promise<void>(resolve => { release = resolve; });
 return { promise, release };
}

test('first complete viewport runs while unrelated topology continuation is delayed', async ({ page, design }, testInfo) => {
 const continuation = gate();
 const sequence: string[] = [];
 page.on('request', request => {
  if (request.url().includes('/api/operations/')) sequence.push(request.url().split('/').at(-1) ?? '');
 });
 await page.route('**/api/operations/design_get_context', async route => {
  const input = route.request().postDataJSON();
  if (input.cursor) await continuation.promise;
  const response = await route.fetch({ postData: { ...input, limit: 8 } });
  await route.fulfill({ response });
 });
 try {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await page.getByLabel('Ключ доступа', { exact: true }).fill(design.token);
  await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
  await expect(page.locator('.workspace')).toBeVisible();
  const frame = page.locator('article.artboard.active');
  await expect(frame.locator('iframe')).toHaveCount(1, { timeout: 60000 });
  await expect(frame.locator('.preview-loading')).toHaveCount(0);
  await expect(frame.frameLocator('iframe').locator('body')).toContainText('Helpra');
  expect(sequence.filter(name => name === 'design_get_context')).toHaveLength(2);
  expect(sequence).toContain('design_render');
  await testInfo.attach('entry-sequence', { body: JSON.stringify(sequence), contentType: 'application/json' });
 } finally { continuation.release(); await page.unrouteAll({ behavior: 'wait' }); }
});

test('restored camera and pan cancel unsent frames and irrelevant capacity retries before rendering the new viewport', async ({ page, design }, testInfo) => {
 const boardPath = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
 const pagePath = 'canvases/landing/pages/main/page.json';
 const board = artboardSchema.parse(JSON.parse(await readFile(join(design.projectRoot, boardPath), 'utf8')));
 const descriptor = pageSchema.parse(JSON.parse(await readFile(join(design.projectRoot, pagePath), 'utf8')));
 const frames = [
  { id: 'artboard-visible-a', x: 0, y: 2400 }, { id: 'artboard-visible-b', x: 1400, y: 2400 },
  { id: 'artboard-old-near', x: 0, y: 1700 },
  { id: 'artboard-pan-a', x: 0, y: 5000 }, { id: 'artboard-pan-b', x: 1400, y: 5000 },
 ];
 for (const [order, frame] of frames.entries()) {
  const file = `canvases/landing/pages/main/artboards/desktop/${frame.id}.json`;
  const source = `src/${frame.id}.html`;
  await writeFile(join(design.projectRoot, source), `<!doctype html><h1>${frame.id}</h1><svg width=20 height=20><circle cx=10 cy=10 r=8 /></svg><script>window.__HELPRA_SCENARIO_READY__=true</script>`);
  await writeFile(join(design.projectRoot, file), JSON.stringify({ ...board, id: frame.id, order: order + 10, position: { x: frame.x, y: frame.y }, viewport: { width: 640, height: 400 }, entrypoint: { kind: 'html', path: source } }));
  descriptor.artboardPaths.push(file);
 }
 await writeFile(join(design.projectRoot, pagePath), JSON.stringify(descriptor));
 await design.restart();
 await design.client.operation('design_save_ui_state', { workingCopyId: design.workingCopyId, selectedIds: [board.id, 'canvas-landing'], camera: { x: 48, y: -1100, zoom: 0.5 } }, (await import('zod')).z.unknown());
 const firstCapacity = gate(), held = gate();
 const requests: string[] = [];
 await page.route('**/api/operations/design_render', async route => {
  const id = String(route.request().postDataJSON().artboardId);
  requests.push(id);
  if (id.startsWith('artboard-visible')) {
   await (id === 'artboard-visible-a' ? firstCapacity.promise : held.promise);
   if (id === 'artboard-visible-a') await route.fulfill({ status: 429, json: { ok: false, error: { code: 'resource_limit', message: 'Old viewport capacity error', details: { retryable: true } } } });
   else await route.continue();
  } else await route.continue();
 });
 try {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await page.getByLabel('Ключ доступа', { exact: true }).fill(design.token);
  await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(new Set(requests)).toEqual(new Set(['artboard-visible-a', 'artboard-visible-b']));
  firstCapacity.release();
  await expect(page.locator('[data-artboard-id="artboard-visible-a"]')).toHaveAttribute('data-preview-status', 'queued');
  await page.locator('.workspace').dispatchEvent('wheel', { deltaY: 1300, deltaX: 0 });
  await expect(page.locator('.canvas-space')).toHaveAttribute('style', /-2400px/);
  held.release();
  const target = page.locator('[data-artboard-id="artboard-pan-a"]');
  await expect(target.locator('iframe')).toHaveCount(1, { timeout: 60000 });
  await expect(target.locator('.preview-loading')).toHaveCount(0);
  await expect(target.frameLocator('iframe').locator('h1')).toHaveText('artboard-pan-a');
  await expect(target.frameLocator('iframe').locator('svg')).toHaveCount(1);
  await page.waitForTimeout(1400);
  expect(requests.filter(id => id.startsWith('artboard-visible'))).toHaveLength(2);
  expect(requests).not.toContain(board.id);
  expect(requests).not.toContain('artboard-old-near');
  expect(requests.slice(2).every(id => id.startsWith('artboard-pan'))).toBe(true);
  await expect(page.locator('article.artboard[data-preview-status="error"]')).toHaveCount(0);
  await testInfo.attach('viewport-request-sequence', { body: JSON.stringify(requests), contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('viewport.png') });
 } finally { firstCapacity.release(); held.release(); await page.unrouteAll({ behavior: 'wait' }); }
});

test('a late restored selection does not block the visible first page or replace selection and camera', async ({ page, design }, testInfo) => {
 const boardPath = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
 const pagePath = 'canvases/landing/pages/main/page.json';
 const board = artboardSchema.parse(JSON.parse(await readFile(join(design.projectRoot, boardPath), 'utf8')));
 const descriptor = pageSchema.parse(JSON.parse(await readFile(join(design.projectRoot, pagePath), 'utf8')));
 const lateId = 'artboard-landing-late-selection';
 const latePath = 'canvases/landing/pages/main/artboards/desktop/late-selection.json';
 await writeFile(join(design.projectRoot, latePath), JSON.stringify({ ...board, id: lateId, order: 20, position: { x: 12000, y: 0 } }));
 descriptor.artboardPaths.push(latePath);
 await writeFile(join(design.projectRoot, pagePath), JSON.stringify(descriptor));
 await design.restart();
 const camera = { x: 48, y: 112, zoom: 0.55 };
 await design.client.operation('design_save_ui_state', { workingCopyId: design.workingCopyId, selectedIds: [lateId, 'canvas-landing'], camera }, (await import('zod')).z.unknown());
 const continuation = gate();
 let held = false;
 const renderIds: string[] = [];
 page.on('request', request => {
  if (request.url().endsWith('/design_render')) renderIds.push(String(request.postDataJSON().artboardId));
 });
 await page.route('**/api/operations/design_get_context', async route => {
  const input = route.request().postDataJSON();
  if (input.cursor) { held = true; await continuation.promise; }
  const response = await route.fetch({ postData: { ...input, limit: 8 } });
  await route.fulfill({ response });
 });
 try {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await page.getByLabel('Ключ доступа', { exact: true }).fill(design.token);
  await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
  await expect.poll(() => held).toBe(true);
  await expect(page.locator('.workspace')).toBeVisible({ timeout: 5000 });
  const visible = page.locator(`[data-artboard-id="${board.id}"]`);
  await expect(visible.locator('iframe')).toHaveCount(1, { timeout: 10000 });
  await expect(visible.locator('.preview-loading')).toHaveCount(0);
  await expect(visible.frameLocator('iframe').locator('body')).toContainText('Helpra');
  await expect(page.locator('article.artboard.active')).toHaveCount(0);
  await expect(page.locator('article.artboard:not([data-page-id="page-landing"])')).toHaveCount(0);
  await expect(page.locator('.page-chooser')).toContainText('Landing');
  const transform = await page.locator('.canvas-space').getAttribute('style');
  expect(transform).toContain('translate(48px, 112px) scale(0.55)');
  expect(renderIds).not.toContain(lateId);
  continuation.release();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', lateId);
  expect(await page.locator('.canvas-space').getAttribute('style')).toBe(transform);
  await expect(visible.locator('.preview-loading')).toHaveCount(0);
  await expect(page.locator('.page-chooser')).toContainText('Landing');
  expect(renderIds).not.toContain(lateId);
  await testInfo.attach('late-selection', { body: JSON.stringify({ selectedId: lateId, canvasId: 'canvas-landing', camera, renderIds, readyBeforeRelease: true }), contentType: 'application/json' });
 } finally { continuation.release(); await page.unrouteAll({ behavior: 'wait' }); }
});

test('visible capacity retry passes a blocked near frame without a camera or input event', async ({ page, design }, testInfo) => {
 await page.setViewportSize({ width: 700, height: 1000 });
 const visibleId = 'artboard-landing-desktop', nearId = 'artboard-landing-mobile';
 const sequence: string[] = [];
 let attempts = 0;
 await page.route('**/api/operations/design_render', async route => {
  const id = String(route.request().postDataJSON().artboardId);
  sequence.push(id);
  if (id === visibleId && ++attempts === 1) {
   await route.fulfill({ status: 429, json: { ok: false, error: { code: 'resource_limit', message: 'Temporary visible capacity failure', details: { retryable: true } } } });
  } else await route.continue();
 });
 await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
 await page.getByLabel('Ключ доступа', { exact: true }).fill(design.token);
 await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
 const visible = page.locator(`[data-artboard-id="${visibleId}"]`);
 const near = page.locator(`[data-artboard-id="${nearId}"]`);
 await expect(near).toHaveAttribute('data-preview-status', 'queued');
 const camera = await page.locator('.canvas-space').getAttribute('style');
 await expect(visible.locator('iframe')).toHaveCount(1, { timeout: 10000 });
 await expect(visible.locator('.preview-loading')).toHaveCount(0);
 await expect(visible.frameLocator('iframe').locator('body')).toContainText('Helpra');
 await expect(near.locator('iframe')).toHaveCount(1, { timeout: 10000 });
 await expect(near).toHaveAttribute('data-preview-status', 'live');
 await expect(near.frameLocator('iframe').locator('body')).toContainText('Helpra');
 // Offscreen runtime readiness waits for paint RAFs; no pan should wake this regression.
 expect(await near.frameLocator('iframe').locator('html').evaluate(node => node.ownerDocument.readyState)).toBe('complete');
 expect(sequence).toEqual([visibleId, visibleId, nearId]);
 expect(attempts).toBe(2);
 expect(await page.locator('.canvas-space').getAttribute('style')).toBe(camera);
 await expect(page.locator('article.artboard[data-preview-status="queued"]')).toHaveCount(0);
 await testInfo.attach('stationary-retry-order', { body: JSON.stringify(sequence), contentType: 'application/json' });
});

test('legacy restore opens the second page before its selected descriptor without first-page preview requests', async ({ page, design }, testInfo) => {
 const canvasPath = 'canvases/landing/canvas.json';
 const pagePath = 'canvases/landing/pages/main/page.json';
 const boardPath = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
 const canvas = canvasSchema.parse(JSON.parse(await readFile(join(design.projectRoot, canvasPath), 'utf8')));
 const firstPage = pageSchema.parse(JSON.parse(await readFile(join(design.projectRoot, pagePath), 'utf8')));
 const board = artboardSchema.parse(JSON.parse(await readFile(join(design.projectRoot, boardPath), 'utf8')));
 const pageId = 'page-restored', visibleId = 'artboard-restored-visible', selectedId = 'artboard-restored-selected';
 const visiblePath = 'canvases/landing/pages/main/artboards/desktop/restored-visible.json';
 const selectedPath = 'canvases/landing/pages/main/artboards/desktop/restored-selected.json';
 const restoredPagePath = 'canvases/landing/pages/main/page-restored.json';
 await writeFile(join(design.projectRoot, 'src/restored-page.html'), '<!doctype html><h1>Restored page visible frame</h1><svg width=20 height=20><circle cx=10 cy=10 r=8 /></svg><script>window.__HELPRA_SCENARIO_READY__=true</script>');
 await writeFile(join(design.projectRoot, visiblePath), JSON.stringify({ ...board, id: visibleId, pageId, position: { x: 0, y: 0 }, entrypoint: { kind: 'html', path: 'src/restored-page.html' } }));
 await writeFile(join(design.projectRoot, selectedPath), JSON.stringify({ ...board, id: selectedId, pageId, position: { x: 12000, y: 0 } }));
 await writeFile(join(design.projectRoot, restoredPagePath), JSON.stringify({ ...firstPage, id: pageId, name: 'Restored page', order: 1, artboardPaths: [visiblePath, selectedPath] }));
 canvas.pagePaths.push(restoredPagePath);
 await writeFile(join(design.projectRoot, canvasPath), JSON.stringify(canvas));
 await design.restart();
 const camera = { x: 48, y: 112, zoom: 0.55 };
 // Existing two-ID state and an old working-copy link contain no page hint.
 await design.client.operation('design_save_ui_state', { workingCopyId: design.workingCopyId, selectedIds: [selectedId, canvas.id], camera }, (await import('zod')).z.unknown());
 const continuation = gate();
 let held = false;
 const renderIds: string[] = [];
 page.on('request', request => {
  if (request.url().endsWith('/design_render')) renderIds.push(String(request.postDataJSON().artboardId));
 });
 await page.route('**/api/operations/design_get_context', async route => {
  const input = route.request().postDataJSON();
  if (input.cursor) { held = true; await continuation.promise; }
  else expect(input.navigationArtboardId).toBe(selectedId);
  const response = await route.fetch({ postData: { ...input, limit: 10 } });
  await route.fulfill({ response });
 });
 try {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await page.getByLabel('Ключ доступа', { exact: true }).fill(design.token);
  await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
  await expect.poll(() => held).toBe(true);
  await expect(page.locator('.workspace')).toBeVisible();
  await expect(page.locator('.page-chooser')).toContainText('Restored page');
  const visible = page.locator(`[data-artboard-id="${visibleId}"]`);
  await expect(visible.locator('iframe')).toHaveCount(1, { timeout: 10000 });
  await expect(visible.locator('.preview-loading')).toHaveCount(0);
  await expect(visible.frameLocator('iframe').locator('h1')).toHaveText('Restored page visible frame');
  await expect(page.locator(`article.artboard:not([data-page-id="${pageId}"])`)).toHaveCount(0);
  await expect(page.locator('article.artboard.active')).toHaveCount(0);
  expect(renderIds).toEqual([visibleId]);
  const transform = await page.locator('.canvas-space').getAttribute('style');
  expect(transform).toContain('translate(48px, 112px) scale(0.55)');
  continuation.release();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', selectedId);
  await expect(page.locator('.page-chooser')).toContainText('Restored page');
  expect(await page.locator('.canvas-space').getAttribute('style')).toBe(transform);
  expect(renderIds).toEqual([visibleId]);
  await testInfo.attach('two-page-restore', { body: JSON.stringify({ selectedId, pageId, canvasId: canvas.id, camera, renderIds, readyBeforeRelease: true }), contentType: 'application/json' });
 } finally { continuation.release(); await page.unrouteAll({ behavior: 'wait' }); }
});
