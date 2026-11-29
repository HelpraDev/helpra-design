import { describe, expect, it } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chromium } from '@playwright/test';
import { createRendererService } from '../../src/render/index.js';
import { replayLimitations } from '../../src/render/provenance.js';
import { renderHarness } from './harness.js';

describe('immutable render lifecycle and honest readiness', () => {
 it('opens a saved source revision after deleting the live entrypoint', async () => {
  const h = await renderHarness();
  try {
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   expect(record.status).toBe('ready');
   await rm(path.join(h.root, board.entrypoint.path));
   const historic = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id, contentRevision: record.contentRevision });
   expect(historic.renderId).toBe(record.renderId); expect(historic.status).toBe('ready');
  } finally { await h.close(); }
 });
 it('restores the last successful preview across renderer restart before a broken build', async () => {
  const h = await renderHarness();
  const restarted = createRendererService({ workspace: h.workspace, stateDir: path.join(h.dir, 'renderer'), controlOrigin: h.controlOrigin, previewOrigin: h.previewOrigin });
  try {
   const board = h.topology.artboards.find(({ value }) => value.entrypoint.kind === 'react')?.value; if (!board) throw new Error('Fixture missing');
   const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   await writeFile(path.join(h.root, board.entrypoint.path), 'export default () => <broken');
   const failed = await restarted.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   expect(failed.status).toBe('stale'); expect(failed.renderId).toBe(record.renderId); expect(failed.contentRevision).toBe(record.contentRevision);
   expect(failed.requestedRevision).not.toBe(record.contentRevision);
  } finally { await restarted.close(); await h.close(); }
 });
 it('marks failed font decode incomplete instead of claiming a reproducible successful font load', async () => {
  const h = await renderHarness();
  try {
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const entry = path.join(h.root, board.entrypoint.path);
   const html = await readFile(entry, 'utf8');
   await writeFile(path.join(h.root, 'assets/broken.woff2'), 'invalid-test-font');
   await writeFile(entry, html.replace('</head>', '<style>@font-face{font-family:Broken;src:url("../assets/broken.woff2")}body{font-family:Broken!important}</style></head>'));
   const capture = await h.renderer.captureArtboard({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   expect(capture.reproducible).toBe(false);
   expect(capture.warnings.some((item) => item.code === 'font_unavailable')).toBe(true);
  } finally { await h.close(); }
 });
 it('marks direct Date() calls as uncontrolled source clocks', () => {
  const diagnostics = replayLimitations(new Map([['src/clock.js', new TextEncoder().encode('document.body.textContent=Date();')]]));
  expect(diagnostics).toEqual([expect.objectContaining({ code: 'scripted_replay_uncontrolled', path: 'src/clock.js' })]);
 });
 it('does not certify known random or scripted animation state as reproducible', async () => {
  const h = await renderHarness();
  try {
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const entry = path.join(h.root, board.entrypoint.path), html = await readFile(entry, 'utf8');
   await writeFile(entry, html.replace('</body>', '<script>document.body.dataset.random=String(Math.random());</script></body>'));
   const capture = await h.renderer.captureArtboard({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   expect(capture.reproducible).toBe(false);
   expect(capture.warnings.some((item) => item.code === 'scripted_replay_uncontrolled')).toBe(true);
  } finally { await h.close(); }
 });

 it('skips malformed cached render records without poisoning healthy renders', async () => {
  const h = await renderHarness();
  const cache = path.join(h.dir, 'renderer/renders'); await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, `render-${randomUUID()}.json`), '{broken');
  try {
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   expect(record.status).toBe('ready'); expect(record.diagnostics.some((item) => item.code === 'render_record_unavailable')).toBe(true);
   expect((await h.renderer.getRender(record.renderId)).renderId).toBe(record.renderId);
  } finally { await h.close(); }
 });
 it('rejects malformed output metadata before caching and accepts legacy unused fields safely', async () => {
  const h = await renderHarness();
  const restarted = createRendererService({ workspace: h.workspace, stateDir: path.join(h.dir, 'renderer'), controlOrigin: h.controlOrigin, previewOrigin: h.previewOrigin });
  const server = createServer((request, response) => { void restarted.handlePreview(request, response); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing port');
  const origin = `http://127.0.0.1:${address.port}`;
  restarted.setOrigins({ controlOrigin: h.controlOrigin, previewOrigin: origin });
  try {
   const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
   const target = path.join(h.dir, 'renderer/renders', `${record.renderId}.output.json`);
   const metadata = JSON.parse(await readFile(target, 'utf8'));
   const url = (record.previewUrl ?? '').replace(h.previewOrigin, origin);
   for (const invalid of [
    { ...metadata, files: null },
    { ...metadata, entryFile: 'not-in-output.html' },
    { ...metadata, files: ['../outside.html'] },
    { ...metadata, sources: { forged: { path: '.system/local/private.json', hash: record.dependencyDigest } } },
   ]) {
    await writeFile(target, JSON.stringify(invalid));
    expect((await fetch(url)).status).toBe(404);
   }
   await writeFile(target, JSON.stringify({ ...metadata, root: '/untrusted-output-root', offlineHtml: '<script>legacy-unused-content</script>' }));
   const response = await fetch(url);
   expect(response.status).toBe(200);
   expect(await response.text()).not.toContain('legacy-unused-content');
   expect(metadata.offlineHtml).toBeUndefined();
  } finally {
   await restarted.close();
   await new Promise<void>((resolve) => server.close(() => resolve()));
   await h.close();
  }
 });
 it('treats a fulfilled Promise<void> readiness signal consistently in the SDK and capture', async () => {
  const h = await renderHarness(), browser = await chromium.launch();
  try {
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const entry = path.join(h.root, board.entrypoint.path);
   await writeFile(entry, '<!doctype html><html><head></head><body><p>Ready</p><script>window.__HELPRA_SCENARIO_READY__=Promise.resolve();</script></body></html>');
   const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   const page = await browser.newPage(); await page.goto(h.controlOrigin);
   await page.evaluate((url) => { (window as unknown as { events: unknown[] }).events = []; addEventListener('message', (event) => { (window as unknown as { events: unknown[] }).events.push(event.data); }); const iframe = document.createElement('iframe'); iframe.src = url; document.body.append(iframe); }, record.previewUrl ?? '');
   await expect.poll(() => page.evaluate(() => (window as unknown as { events: { type?: string; payload?: { complete?: boolean } }[] }).events.find((event) => event.type === 'ready')?.payload?.complete), { timeout: 5000 }).toBe(true);
   const capture = await h.renderer.captureArtboard({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   expect(capture.reproducible).toBe(true); expect(capture.warnings).toEqual([]);
   await writeFile(entry, '<!doctype html><html><head></head><body><p>Not ready</p><script>window.__HELPRA_SCENARIO_READY__=Promise.resolve(false);</script></body></html>');
   const incomplete = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   await page.goto(h.controlOrigin);
   await page.evaluate((url) => { (window as unknown as { events: unknown[] }).events = []; addEventListener('message', (event) => { (window as unknown as { events: unknown[] }).events.push(event.data); }); const iframe = document.createElement('iframe'); iframe.src = url; document.body.append(iframe); }, incomplete.previewUrl ?? '');
   await expect.poll(() => page.evaluate(() => (window as unknown as { events: { type?: string; payload?: { complete?: boolean } }[] }).events.find((event) => event.type === 'ready')?.payload?.complete), { timeout: 5000 }).toBe(false);
   await expect(h.renderer.captureArtboard({ workingCopyId: h.project.workingCopyId, artboardId: board.id })).rejects.toMatchObject({ code: 'capture_unavailable' });
   await page.close();
  } finally { await browser.close(); await h.close(); }
 });

 it('retries state directory loading after a transient invalid directory is repaired', async () => {
  const h = await renderHarness();
  try {
   const cache = path.join(h.dir, 'renderer/renders'); await mkdir(path.dirname(cache), { recursive: true }); await writeFile(cache, 'temporary invalid directory');
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const input = { workingCopyId: h.project.workingCopyId, artboardId: board.id };
   await expect(h.renderer.render(input)).rejects.toThrow();
   await rm(cache); await mkdir(cache);
   expect((await h.renderer.render(input)).status).toBe('ready');
  } finally { await h.close(); }
 });

 it('refreshes the owned SDK and bridge origin for a persisted preview without rewriting its output', async () => {
  const h = await renderHarness(), browser = await chromium.launch();
  const control = createServer((_request, response) => { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><body></body>'); });
  await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
  const address = control.address(); if (!address || typeof address === 'string') throw new Error('Missing port');
  const newControlOrigin = `http://127.0.0.1:${address.port}`;
  try {
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const before = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
   if (!before.previewUrl) throw new Error('Preview missing');
   const entryFile = new URL(before.previewUrl).pathname.replace(`/renders/${before.renderId}/`, '');
   const builtEntry = path.join(h.dir, 'renderer/builds', before.renderId, 'output', entryFile);
   const stored = (await readFile(builtEntry, 'utf8')).replace(/<script\b[^>]*\bdata-helpra-sdk[^>]*>[\s\S]*?<\/script>/i, '<script data-helpra-sdk>window.oldSdk=true;</script>');
   await writeFile(builtEntry, stored);
   h.renderer.setOrigins({ controlOrigin: newControlOrigin, previewOrigin: h.previewOrigin });
   const record = await h.renderer.getRender(before.renderId), page = await browser.newPage(); await page.goto(newControlOrigin);
   const served = await fetch(record.previewUrl ?? ''); expect(served.headers.get('cache-control')).toBe('no-store'); expect(await served.text()).not.toContain('window.oldSdk=true');
   await page.evaluate((url) => { (window as unknown as { events: unknown[] }).events = []; addEventListener('message', (event) => { (window as unknown as { events: unknown[] }).events.push(event.data); }); const iframe = document.createElement('iframe'); iframe.src = url; document.body.append(iframe); }, record.previewUrl ?? '');
   await expect.poll(() => page.evaluate(() => (window as unknown as { events: { type?: string }[] }).events.some((event) => event.type === 'ready')), { timeout: 5000 }).toBe(true);
   await page.evaluate(({ previewOrigin, record }) => { document.querySelector('iframe')?.contentWindow?.postMessage({ protocol: 'helpra-design-preview', version: 1, renderId: record.renderId, channelId: record.channelId, type: 'mode', payload: { mode: 'inspect' } }, previewOrigin); }, { previewOrigin: h.previewOrigin, record });
   await expect.poll(() => page.evaluate(() => (window as unknown as { events: { type?: string; payload?: { mode?: string } }[] }).events.some((event) => event.type === 'interaction-state' && event.payload?.mode === 'inspect')), { timeout: 5000 }).toBe(true);
   const target = page.frameLocator('iframe').locator('button').first();
   const targetBox = await target.boundingBox();
   if (!targetBox) throw new Error('Target missing');
   // Plain right-click opens context menu without starting a pan.
   await target.click({ button: 'right' });
   await expect.poll(() => page.evaluate(() => (window as unknown as { events: { type?: string }[] }).events.some((event) => event.type === 'contextmenu'))).toBe(true);
   expect(await page.evaluate(() => (window as unknown as { events: { type?: string }[] }).events.filter((event) => event.type === 'pan'))).toEqual([]);
   // Right-drag beyond 4px pans without emitting contextmenu.
   const menuCountBeforeDrag = await page.evaluate(() => (window as unknown as { events: { type?: string }[] }).events.filter((event) => event.type === 'contextmenu').length);
   await page.mouse.move(targetBox.x + 6, targetBox.y + 6);
   await page.mouse.down({ button: 'right' });
   await page.mouse.move(targetBox.x + 22, targetBox.y + 18);
   await page.mouse.up({ button: 'right' });
   await expect.poll(() => page.evaluate(() => (window as unknown as { events: { type?: string; payload?: { phase?: string } }[] }).events.filter((event) => event.type === 'pan').map((event) => event.payload?.phase))).toEqual(['start', 'move', 'end']);
   expect(await page.evaluate(() => (window as unknown as { events: { type?: string }[] }).events.filter((event) => event.type === 'contextmenu').length)).toBe(menuCountBeforeDrag);
   expect(await readFile(builtEntry, 'utf8')).toBe(stored);
   expect(record.renderId).toBe(before.renderId); expect(record.contentRevision).toBe(before.contentRevision); await page.close();
  } finally { await browser.close(); await new Promise<void>((resolve) => control.close(() => resolve())); await h.close(); }
 });

});
