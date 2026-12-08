import { request as httpRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { TOKEN_STORAGE_KEY } from '../../src/ui/authStorage.js';
import { previewLeasePath, previewLeaseInputSchema, previewSessionHeader } from '../../src/contracts/preview-lease.js';
import { test, expect, fileChange } from './fixture.js';
import { renderRecordSchema } from '../../src/contracts/render.js';
import { atomicProjectWrite } from '../../src/project/paths.js';

test('the mounted canvas keeps the displayed render leased when a newer revision verifies the same document', async ({ page, context, design }) => {
 const artboardId = 'artboard-landing-desktop';
 const target = new URL('/', design.controlOrigin);
 target.search = new URLSearchParams({ workingCopyId: design.workingCopyId, canvasId: 'canvas-landing', artboardId }).toString();
 const leaseInput = (response: Awaited<ReturnType<typeof page.waitForResponse>>) => {
  const url = new URL(response.url());
  if (response.request().method() !== 'POST' || url.origin !== design.controlOrigin || url.pathname !== previewLeasePath) return;
  const parsed = previewLeaseInputSchema.safeParse(response.request().postDataJSON());
  if (parsed.success) return parsed.data;
 };
 const watchLease = (candidate: typeof page, renderId: string, release = false) => candidate.waitForResponse(response => {
  const input = leaseInput(response);
  return input?.renderId === renderId && input.release === release;
 });
 const observedLeases = new Map<string, number>();
 page.on('response', response => {
  const input = leaseInput(response);
  if (input && !input.release) observedLeases.set(input.renderId, response.status());
 });
 await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined }));
 const identified = page.waitForResponse(response => response.url() === design.controlOrigin + '/api/identity');
 await page.goto(target.href);
 expect(Boolean(await (await identified).headerValue(previewSessionHeader))).toBe(true);
 expect(await (await identified).headerValue('Set-Cookie')).toBeNull();
 const frame = page.locator(`article[data-artboard-id="${artboardId}"] [data-preview-layer="current"] iframe`);
 await expect(frame).toHaveCount(1);
 const firstUrl = await frame.getAttribute('src');
 if (!firstUrl) throw new Error('Missing first displayed preview');
 const firstId = new URL(firstUrl).pathname.split('/')[2];
 if (!firstId) throw new Error('Missing displayed render identity');
 await expect.poll(() => observedLeases.get(firstId)).toBe(204);

 const otherPageChange = await fileChange(design.projectRoot, 'src/admin.html', text => text.replace('</body>', '<!-- other canvas --></body>'));
 await atomicProjectWrite(design.projectRoot, otherPageChange.path, otherPageChange.content);
 const latest = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId }, renderRecordSchema);
 expect(latest.renderId).not.toBe(firstId);
 expect(latest.previewUrl).toBeDefined();

 const otherTab = await context.newPage();
 try {
  const secondLease = watchLease(otherTab, latest.renderId);
  await otherTab.goto(target.href);
  expect((await secondLease).status()).toBe(204);
  await expect(frame).toHaveAttribute('src', firstUrl);
  const otherFrame = otherTab.locator(`article[data-artboard-id="${artboardId}"] [data-preview-layer="current"] iframe`);
  await expect(otherFrame).toHaveAttribute('src', latest.previewUrl ?? '');
  expect((await page.request.get(firstUrl)).status()).toBe(200);
  expect((await otherTab.request.get(latest.previewUrl ?? '')).status()).toBe(200);
  // Model an evicted document by removing only the disposable fixture output.
  await rm(path.join(design.stateDir, 'builds', firstId), { recursive: true });
  const missing = watchLease(page, firstId);
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  expect((await missing).status()).toBe(404);
  await expect(frame).toHaveAttribute('src', latest.previewUrl ?? '');
  const released = watchLease(page, latest.renderId, true);
  await page.locator('.brand-home').click();
  expect((await released).status()).toBe(204);
 } finally { await otherTab.close(); }
});


test('a private HTTP canvas captures and saves a region comment without randomUUID', async ({ page }) => {
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-private-http-preview-'));
 const controlOrigin = 'http://192.168.23.10', previewOrigin = 'http://192.168.23.11';
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 let closing = false;
 try {
  const running = service = await createService({
   stateDir: path.join(root, 'state'), controlPort: 0, previewPort: 0,
   token: randomBytes(32).toString('base64url'), agentToken: randomBytes(32).toString('base64url'),
   remote: { controlOrigin, previewOrigin, bindHost: '127.0.0.1', allowPrivateHttp: true },
  });
  const project = path.join(running.workspace.workspaceRoot, 'project');
  await createDemoProject(project);
  const { workingCopyId } = await running.workspace.openProject({ rootPath: project });
  // Route synthetic, non-secure origins to the fixture's ephemeral listeners.
  await page.route(/^http:\/\/192\.168\.23\.(10|11)\//, async route => {
   const request = route.request();
   const requested = new URL(request.url());
   const listener = requested.origin === controlOrigin ? running.controlListenerOrigin : running.previewListenerOrigin;
   const headers: Record<string, string> = { ...await request.allHeaders(), host: requested.host };
   if (closing || headers.accept === 'text/event-stream') return route.abort();
   try {
    const response = await new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
     const outgoing = httpRequest(listener + requested.pathname + requested.search, { method: request.method(), headers }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.once('error', reject);
      incoming.once('end', () => resolve({
       status: incoming.statusCode ?? 500,
       headers: Object.fromEntries(Object.entries(incoming.headers).flatMap(([key, value]) =>
        typeof value === 'string' ? [[key, value]] : [])),
       body: Buffer.concat(chunks),
      }));
     });
     outgoing.once('error', reject);
     outgoing.end(request.postDataBuffer() ?? undefined);
    });
    await route.fulfill(response);
   } catch (error) {
    if (!closing) throw error;
   }
  });
  await page.addInitScript(({ origin, key, token }) => {
   if (location.origin === origin) sessionStorage.setItem(key, token);
  }, { origin: controlOrigin, key: TOKEN_STORAGE_KEY, token: running.token });
  const lease = page.waitForResponse(response => response.url() === controlOrigin + previewLeasePath && response.status() === 204);
  await page.goto(`${controlOrigin}/?workingCopyId=${workingCopyId}&canvasId=canvas-landing&artboardId=artboard-landing-desktop`);
  expect(await page.evaluate(() => ({ secure: isSecureContext, uuid: typeof crypto.randomUUID }))).toEqual({ secure: false, uuid: 'undefined' });
  const frame = page.frameLocator('article[data-artboard-id="artboard-landing-desktop"] [data-preview-layer="current"] iframe');
  await expect(frame.locator('body')).toBeVisible();
  await expect.poll(() => frame.locator('body').evaluate(() => typeof Reflect.get(window, '__HELPRA_DESIGN_INSPECT__'))).toBe('function');
  expect((await lease).status()).toBe(204);
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const box = await frame.getByRole('button', { name: 'Start your workspace' }).boundingBox();
  if (!box) throw new Error('Missing fixture button');
  await page.getByRole('button', { name: /^(Оставить комментарий|Leave comment)$/ }).click();
  const left = box.x + box.width / 2, top = box.y + box.height / 2;
  await page.mouse.move(left, top);
  await page.mouse.down();
  await page.mouse.move(left + 45, top + 30, { steps: 5 });
  await page.mouse.up();
  const form = page.getByRole('region', { name: /^(Новый комментарий|New comment)$/ });
  const draft = form.getByRole('textbox');
  await draft.fill('Private HTTP region');
  const saved = page.waitForResponse(response => response.url().endsWith('/design_create_comment') && response.status() === 200);
  await form.getByRole('button', { name: /^(Добавить комментарий|Add a comment)$/ }).click();
  const response = await saved;
  expect(await response.json()).toMatchObject({ ok: true, data: { target: { kind: 'region' } } });
  const input = response.request().postDataJSON();
  expect((input.attachmentIds ?? input.inlineAttachments ?? [])).toHaveLength(1);
  expect(errors.filter(error => /randomUUID/.test(error))).toEqual([]);

 } finally {
  closing = true;
  await page.close();
  await service?.close();
  await rm(root, { recursive: true, force: true });
 }
});
