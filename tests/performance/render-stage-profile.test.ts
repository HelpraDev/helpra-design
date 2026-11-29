import { expect, test, vi } from 'vitest';
import { chromium } from '@playwright/test';
import type { RenderRecord } from '../../src/contracts/render.js';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renderHarness } from '../render/harness.js';
import { largeCatalog } from './catalog-fixture.js';
import { createRendererService } from '../../src/render/index.js';
import { indexNavigation } from '../../src/publication/navigation.js';
import * as topology from '../../src/project/snapshot-topology.js';
import * as inputs from '../../src/render/inputs.js';
import * as tokens from '../../src/system/tokens.js';
import * as build from '../../src/render/build.js';
import * as paths from '../../src/project/paths.js';

test.skipIf(process.env.RENDER_STAGE_PROFILE !== '1')('profile the same cached render with full and verified selected topology', async () => {
 const h = await renderHarness();
 let legacy: ReturnType<typeof createRendererService> | undefined;
 let selected: ReturnType<typeof createRendererService> | undefined;
 try {
  await largeCatalog(h.root, 480, 0);
  const revision = await h.workspace.revision(h.project.workingCopyId);
  await h.workspace.ensureSnapshot(h.project.workingCopyId, revision.contentRevision);
  const verified = await topology.readSnapshotTopology(await h.workspace.openSnapshot(h.project.workingCopyId, revision.contentRevision, { requireSaved: true }));
  const index = indexNavigation(verified.topology);
  const options = { workspace: h.workspace, stateDir: path.join(h.dir, 'renderer'), controlOrigin: h.controlOrigin, previewOrigin: h.previewOrigin, mode: 'server' as const };
  legacy = createRendererService(options);
  const topologyTimes: number[] = [], selectionTimes: number[] = [], prepareTimes: number[] = [], buildTimes: number[] = [], tokenTimes: number[] = [];
  const readTopology = topology.readSnapshotTopology, readSelection = inputs.readRenderSelection, prepare = inputs.prepareRenderInputs, compile = tokens.compileDesignTokens, buildPreview = build.buildPreview;
  vi.spyOn(topology, 'readSnapshotTopology').mockImplementation(async (...args) => { const start = performance.now(); try { return await readTopology(...args); } finally { topologyTimes.push(performance.now() - start); } });
  vi.spyOn(inputs, 'readRenderSelection').mockImplementation(async (...args) => { const start = performance.now(); try { return await readSelection(...args); } finally { selectionTimes.push(performance.now() - start); } });
  vi.spyOn(inputs, 'prepareRenderInputs').mockImplementation(async (...args) => { const start = performance.now(); try { return await prepare(...args); } finally { prepareTimes.push(performance.now() - start); } });
  vi.spyOn(tokens, 'compileDesignTokens').mockImplementation((...args) => { const start = performance.now(); try { return compile(...args); } finally { tokenTimes.push(performance.now() - start); } });
  vi.spyOn(build, 'buildPreview').mockImplementation(async (...args) => { const start = performance.now(); try { return await buildPreview(...args); } finally { buildTimes.push(performance.now() - start); } });
  const read = vi.spyOn(paths, 'readProjectBytes');
  const results = [];
  let renderId: string | undefined;
  let lastRecord: RenderRecord | undefined;
  for (const phase of ['legacy-cold', 'legacy-warm', 'selected-after-restart', 'selected-warm'] as const) {
   if (phase === 'selected-after-restart') {
    await legacy.close();
    selected = createRendererService({ ...options, selectionLocation: async (workingCopyId, artboardId, contentRevision) => workingCopyId === h.project.workingCopyId && contentRevision === revision.contentRevision ? index.get(artboardId) : undefined });
   }
   topologyTimes.length = selectionTimes.length = prepareTimes.length = buildTimes.length = tokenTimes.length = 0; read.mockClear();
   const started = performance.now();
   const renderer = phase.startsWith('legacy') ? legacy : selected;
   if (!renderer) throw new Error('Renderer not initialized');
   const record = await renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: revision.contentRevision });
   expect(record.status).toBe('ready');
   if (renderId) expect(record.renderId).toBe(renderId);
   results.push({ phase, totalMs: performance.now() - started, topologyMs: [...topologyTimes], selectionMs: [...selectionTimes], prepareMs: [...prepareTimes], tokenCompileMs: [...tokenTimes], buildMs: [...buildTimes], savedArtboardReads: read.mock.calls.filter(([, file]) => file.endsWith('/artboard.json')).length, sameRenderId: renderId === undefined || renderId === record.renderId });
   renderId = record.renderId;
   lastRecord = record;
  }
  let bridge: { events: unknown; documentPhases: { domContentLoadedMs?: number; loadMs?: number; resourceEndMs: number; fonts: string; images: number; inspectMs: number; nodes: number } } | undefined;
  if (process.env.RENDER_BRIDGE_PROFILE === '1' && lastRecord) {
   const browser = await chromium.launch();
   try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(h.controlOrigin);
    await page.evaluate(record => {
     const mount = document.getElementById('mount');
     if (!mount || !record.previewUrl) throw new Error('Missing bridge fixture');
     const started = performance.now(), events: { type: string; ms: number }[] = [];
     const iframe = document.createElement('iframe');
     iframe.width = String(record.viewport.width); iframe.height = String(record.viewport.height);
     iframe.src = record.previewUrl;
     const origin = new URL(record.previewUrl).origin;
     const send = (type: string, payload: unknown) => iframe.contentWindow?.postMessage({ protocol: 'helpra-design-preview', version: 1, channelId: record.channelId, renderId: record.renderId, type, payload }, origin);
     const initialize = () => { send('mode', { mode: 'view' }); send('query-tree', {}); };
     const mark = (type: string) => { events.push({ type, ms: performance.now() - started }); mount.dataset.events = JSON.stringify(events); };
     addEventListener('message', event => {
      if (event.source !== iframe.contentWindow || event.origin !== origin || event.data?.renderId !== record.renderId || event.data?.channelId !== record.channelId) return;
      if (event.data.type === 'ready') { mark('bridge-ready'); mount.dataset.ready = 'true'; initialize(); }
      if (event.data.type === 'tree') mark('tree');
     });
     iframe.addEventListener('load', () => { mark('iframe-load'); initialize(); });
     mount.append(iframe);
    }, lastRecord);
    await expect.poll(() => page.locator('#mount').getAttribute('data-ready'), { timeout: 10000 }).toBe('true');
    const frame = page.frames().find(frame => frame.url().includes('/renders/'));
    if (!frame) throw new Error('Missing preview frame');
    const documentPhases = await frame.evaluate(() => {
     const navigation = performance.getEntriesByType('navigation').find(entry => entry instanceof PerformanceNavigationTiming);
     const inspect = Object.getOwnPropertyDescriptor(window, '__HELPRA_DESIGN_INSPECT__')?.value;
     const start = performance.now();
     const nodes: unknown = typeof inspect === 'function' ? inspect() : undefined;
     return { domContentLoadedMs: navigation?.domContentLoadedEventEnd, loadMs: navigation?.loadEventEnd, resourceEndMs: Math.max(0, ...performance.getEntriesByType('resource').filter(entry => entry instanceof PerformanceResourceTiming).map(entry => entry.responseEnd)), fonts: document.fonts.status, images: document.images.length, inspectMs: performance.now() - start, nodes: Array.isArray(nodes) ? nodes.length : 0 };
    });
    bridge = { events: JSON.parse(await page.locator('#mount').getAttribute('data-events') ?? '[]') as unknown, documentPhases };
   } finally { await browser.close(); }
  }
  const report = { fixture: { frames: 480, payloadMiB: 0, revision: revision.contentRevision }, method: 'Renderer-only; same cache and source; both server mode. Index verified once during setup. Production service metadata/auth timing is excluded. Optional bridge probe uses one visible iframe on the same generated scene and the normal load/ready query-tree handshake.', results, bridge };
  const resultPath = process.env.RENDER_STAGE_RESULT;
  if (resultPath) { await mkdir(path.dirname(resultPath), { recursive: true }); await writeFile(resultPath, JSON.stringify(report, null, 2)); }

 } finally { vi.restoreAllMocks(); await legacy?.close(); await selected?.close(); await h.close(); }
}, 90000);
