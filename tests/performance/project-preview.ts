/** Disposable HTTPS/server-mode benchmark. Run before/after with identical arguments. */
import { createServer } from 'node:https';
import { request } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type Request } from '@playwright/test';
import { z } from 'zod';
import type { Server } from 'node:https';
import { serverFixture } from '../service/server-harness.js';
import { createService } from '../../src/service/index.js';
import { largeCatalog } from './catalog-fixture.js';
import { nativeFixture } from './native-catalog-fixture.js';
import { runtimeSampler } from './runtime-sampler.js';

const frameCount = z.coerce.number().int().min(1).max(2000).parse(process.env.PERF_FRAMES ?? 480);
const payloadMiB = z.coerce.number().int().min(0).max(1024).parse(process.env.PERF_PAYLOAD_MIB ?? 288);
const runs = z.coerce.number().int().min(1).max(5).parse(process.env.PERF_RUNS ?? 3);
const clients = z.coerce.number().int().min(1).max(3).parse(process.env.PERF_CLIENTS ?? 1);
let failed = false;
const results: unknown[] = [];
console.error('Preparing disposable catalog');
const fixture = process.env.PERF_NATIVE_ROOT ? await nativeFixture(process.env.PERF_NATIVE_ROOT, process.env.PERF_NATIVE_COMMIT) : await serverFixture(async (root, catalog) => {
 if (catalog === 'business') await largeCatalog(root, frameCount, payloadMiB);
});
let service: Awaited<ReturnType<typeof createService>> | undefined;
const keyPath = join(fixture.directory, 'key.pem'), certPath = join(fixture.directory, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
const tls = { key: await readFile(keyPath), cert: await readFile(certPath) };
const proxy = (target: () => string | undefined) => createServer(tls, (incoming, outgoing) => {
 const origin = target();
 if (!origin) { outgoing.writeHead(503); outgoing.end(); return; }
 const forwarded = request(new URL(incoming.url ?? '/', origin), { method: incoming.method, headers: incoming.headers }, response => {
  outgoing.writeHead(response.statusCode ?? 502, response.headers); response.pipe(outgoing);
 });
 forwarded.on('error', () => { outgoing.writeHead(502); outgoing.end(); });
 incoming.pipe(forwarded);
});
async function listen(server: Server): Promise<string> {
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const address = server.address();
 if (!address || typeof address === 'string') throw new Error('Missing benchmark port');
 return `https://localhost:${address.port}`;
}
const control = proxy(() => service?.controlListenerOrigin), preview = proxy(() => service?.previewListenerOrigin);
const controlOrigin = await listen(control), previewOrigin = await listen(preview);
fixture.server.controlOrigin = controlOrigin; fixture.server.previewOrigin = previewOrigin;
let browser: Browser | undefined;
let sampler: Awaited<ReturnType<typeof runtimeSampler>> | undefined;
try {
 const runningBrowser = process.env.PERF_BROWSER_WS_ENDPOINT ? await chromium.connect(process.env.PERF_BROWSER_WS_ENDPOINT) : process.env.PERF_BROWSER_ENDPOINT ? await chromium.connectOverCDP(process.env.PERF_BROWSER_ENDPOINT) : await chromium.launch({ headless: true, executablePath: process.env.PERF_BROWSER_PATH });
 browser = runningBrowser;
 console.error('Starting server');
 service = await createService({ ...fixture, ...(process.env.PERF_UI_DIR ? { uiDir: process.env.PERF_UI_DIR } : {}) });
 console.error('Server ready');
 const copies = await service.workspace.listWorkingCopies();
 const copy = copies.find(item => item.projectId === fixture.business.projectId);
 if (!copy) throw new Error('Business fixture not registered');
 if (process.env.PERF_NATIVE_ROOT) await service.workspace.saveUiState({ workingCopyId: copy.workingCopyId, selectedIds: ['artboard-55641429fa56ecb9f425', 'canvas-3ab1f047c6132c7dbfe3'], camera: { x: 36, y: 40 - 24560 * 0.44, zoom: 0.44 } });
 const source = await service.workspace.getSnapshot(copy.workingCopyId, fixture.business.contentRevision);
 const threadsAtStart = await Promise.all(['business', 'works'].map(async catalog => {
  const root = catalog === 'business' ? fixture.roots.business : fixture.roots.works;
  return { catalog, count: (await readdir(join(root, '.system/review/threads')).catch((error: unknown) => { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return []; throw error; })).filter(name => name.endsWith('.json')).length };
 }));
 sampler = await runtimeSampler(process.env.PERF_CPU_PROFILE);
 for (let run = 0; run < runs; run++) {
  await Promise.all(Array.from({ length: clients }, async (_, client) => {
   const context = await runningBrowser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
   const page = await context.newPage();
   await page.addInitScript(() => {
    const state = window as Window & { __helpraPerfHealth?: Promise<{ ms: number; status: number }> };
    const observer = new MutationObserver(() => {
     if (!document.querySelector('article.artboard[data-preview-status="loading"]')) return;
     observer.disconnect();
     state.__helpraPerfHealth = (async () => {
      const start = performance.now();
      try { const response = await fetch('/api/health', { signal: AbortSignal.timeout(3000) }); return { ms: Math.round(performance.now() - start), status: response.status }; }
      catch { return { ms: Math.round(performance.now() - start), status: 0 }; }
     })();
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-preview-status'] });
   });
   const requests: { operation: string; ms: number; status: number; bytes: number; input?: unknown; completedMs: number }[] = [];
   let started = performance.now();
   const inFlight = new Map<Request, string>();
   const activity: { ms: number; inFlight: number; contexts: number }[] = [];
   let contexts = 0;
   page.on('request', request => {
    if (!request.url().includes('/api/operations/')) return;
    const operation = new URL(request.url()).pathname.split('/').at(-1) ?? '';
    inFlight.set(request, operation);
    if (operation === 'design_get_context') contexts++;

   });
   page.on('requestfinished', request => inFlight.delete(request));
   page.on('requestfailed', request => inFlight.delete(request));
   const activityTimer = setInterval(() => activity.push({ ms: Math.round(performance.now() - started), inFlight: inFlight.size, contexts }), 1000);
   activityTimer.unref();
   page.on('response', response => {
    if (!response.url().includes('/api/operations/')) return;
    void response.finished().then(async () => {
     requests.push({ operation: new URL(response.url()).pathname.split('/').at(-1) ?? '',
      ms: Math.round(response.request().timing().responseEnd), status: response.status(), bytes: (await response.body()).length, input: response.request().postDataJSON(), completedMs: Math.round(performance.now() - started) });
    }).catch(() => {});
   });
   await page.goto(process.env.PERF_ENTRY === '1' ? controlOrigin : `${controlOrigin}/?workingCopyId=${copy.workingCopyId}`);
   await page.getByLabel('Ключ доступа', { exact: true }).fill(fixture.token);
   started = performance.now();
   await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
   let pickerMs: number | null = null;
   if (process.env.PERF_ENTRY === '1') {
    await page.locator('.recent-list>button').first().waitFor();
    pickerMs = Math.round(performance.now() - started);
    await page.locator('.recent-list>button').first().click();
   }
   await page.locator('.workspace').waitFor({ timeout: 120000 });
   const projectMs = Math.round(performance.now() - started);
   console.error(JSON.stringify({ run, projectMs }));
   if (process.env.PERF_VIEW === '1') await page.getByRole('button', { name: 'Просмотр', exact: true }).click();
   const visibleIds = await page.locator('article.artboard').evaluateAll(frames => frames.filter(frame => {
    const b = frame.getBoundingClientRect(); return b.right > 0 && b.left < innerWidth && b.bottom > 50 && b.top < innerHeight;
   }).map(frame => frame.getAttribute('data-artboard-id') ?? ''));
   let firstPreviewMs: number | null = null, firstTwoPreviewMs: number | null = null, allVisibleMs: number | null = null;
   const deadline = performance.now() + 120000;
   while (performance.now() < deadline) {
    const state = await page.locator('article.artboard').evaluateAll((frames, ids) => frames.filter(f => ids.includes(f.getAttribute('data-artboard-id') ?? '')).map(f => ({
     ready: Boolean(f.querySelector('iframe')) && !f.querySelector('.preview-loading'), error: f.getAttribute('data-preview-status') === 'error',
    })), visibleIds);
    if (firstPreviewMs === null && state.some(s => s.ready)) firstPreviewMs = Math.round(performance.now() - started);
    if (firstTwoPreviewMs === null && state.filter(s => s.ready).length >= 2) firstTwoPreviewMs = Math.round(performance.now() - started);
    if (state.length > 0 && state.every(s => s.ready)) { allVisibleMs = Math.round(performance.now() - started); break; }
    if (state.some(s => s.error)) break;
    await page.waitForTimeout(50);
   }
   const errors = await page.locator('article.artboard[data-preview-status="error"]').count();
   failed ||= firstPreviewMs === null || allVisibleMs === null || errors > 0;
   // Include one periodic refresh in evidence without extending every measured run.
   if (run === runs - 1) await page.waitForTimeout(z.coerce.number().int().min(0).max(60000).parse(process.env.PERF_OBSERVE_MS ?? 12500));
   clearInterval(activityTimer);
   const visibleDom = await Promise.all(visibleIds.map(async id => {
    const element = await page.locator(`article.artboard[data-artboard-id="${id}"] iframe`).elementHandle({ timeout: 1000 }).catch(() => null);
    const frame = await element?.contentFrame();
    return { id, ...(frame ? await frame.evaluate(() => ({ state: document.readyState, bodyTextLength: document.body?.textContent?.length ?? 0, inspectInstalled: '__HELPRA_DESIGN_INSPECT__' in window })) : { state: 'unavailable' }) };
   }));
   results.push({ visibleIds, visibleDom, run, client, activity, contexts, inFlightEnd: [...inFlight.values()], health: await page.evaluate(async () => (window as Window & { __helpraPerfHealth?: Promise<{ ms: number; status: number }> }).__helpraPerfHealth ?? null), pickerMs, projectMs, firstPreviewMs, firstTwoPreviewMs, allVisibleMs, visibleCount: visibleIds.length, errors, requests });
   console.error(JSON.stringify({ run, firstPreviewMs, allVisibleMs, visibleCount: visibleIds.length, errors }));
   await context.close();
  }));
 }
 const runtime = await sampler.stop(); sampler = undefined;
 const result = { runtime, nativeSource: process.env.PERF_NATIVE_ROOT ? { gitCommit: fixture.gitCommit, copiedBothCatalogsAndGuide: true, threadsAtStart, initialCamera: { x: 36, y: 40 - 24560 * 0.44, zoom: 0.44 }, selectedId: 'artboard-55641429fa56ecb9f425', canvasId: 'canvas-3ab1f047c6132c7dbfe3' } : undefined, fixture: { clients, mode: process.env.PERF_VIEW === '1' ? 'view' : 'inspect', revision: source.contentRevision, frames: process.env.PERF_NATIVE_ROOT ? fixture.business.topology.artboards : frameCount, sourceBytes: source.files.reduce((n, f) => n + f.size, 0), sourceFiles: source.files.length },
  resources: { maxRssKiB: process.resourceUsage().maxRSS, memory: process.memoryUsage() },
  environment: { node: process.version, cpuQuota: await readFile('/sys/fs/cgroup/cpu.max', 'utf8').catch(() => 'unknown'), memoryLimit: await readFile('/sys/fs/cgroup/memory.max', 'utf8').catch(() => 'unknown') }, results };
 console.log(JSON.stringify(result, null, 2));
 if (process.env.PERF_RESULT) await writeFile(process.env.PERF_RESULT, JSON.stringify(result, null, 2));
 if (failed) process.exitCode = 1;
} finally {
 if (sampler) await sampler.stop();
 await browser?.close(); await service?.close();
 await Promise.all([control, preview].map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); })));
 await rm(fixture.directory, { recursive: true, force: true });
}
