import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Browser } from '@playwright/test';
import { renderHarness } from './harness.js';
import { commentTargetPoint as previewTargetPoint } from '../ui/comment-target.js';
import { previewEventSchema, type PreviewContextMenu, type PreviewEvent, type PreviewPan } from '../../src/contracts/render.js';

describe('controlled HTML and React preview', () => {
 let harness: Awaited<ReturnType<typeof renderHarness>>;
 let browser: Browser;
 beforeAll(async () => { harness = await renderHarness(); browser = await chromium.launch({ headless: true }); });
 afterAll(async () => { await browser?.close(); await harness?.close(); });
 it('builds actual HTML shared modules and React without project configs, scripts or environment exposure', async () => {
  const marker = path.join(harness.dir, 'project-executed');
  const malicious = `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'bad');throw new Error('executed');`;
  await writeFile(path.join(harness.root, 'vite.config.js'), malicious);
  await writeFile(path.join(harness.root, 'postcss.config.js'), malicious);
  await writeFile(path.join(harness.root, 'src/postcss.config.js'), malicious);
  await writeFile(path.join(harness.root, '.env'), 'VITE_CONTROL_TOKEN=must-not-leak');
  const priorToken = process.env.VITE_CONTROL_TOKEN;
  process.env.VITE_CONTROL_TOKEN = 'must-not-leak';
  try {
   for (const board of harness.topology.artboards.filter(({ value }) => value.entrypoint.kind === 'html' || value.entrypoint.kind === 'react').slice(0, 4)) {
    const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.value.id });
    expect(record.status, JSON.stringify(record.diagnostics)).toBe('ready');
    const page = await browser.newPage();
    const pageErrors:string[]=[];page.on('pageerror',(error)=>pageErrors.push(error.message));
    await page.goto(record.previewUrl ?? '');
    await expect.poll(async () => ({count:await page.locator('button').count(),errors:pageErrors}),{timeout:5000,message:board.value.id}).toMatchObject({count:expect.any(Number),errors:[]});
    expect(await page.locator('button').count(),JSON.stringify({board:board.value.id,pageErrors,body:await page.locator('body').innerHTML()})).toBeGreaterThan(0);
    const response = await fetch(record.previewUrl ?? '');
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect(await response.text()).not.toContain('must-not-leak');
    const nodes = await harness.renderer.inspectDom({ renderId: record.renderId });
    expect(nodes.nodes.some((node) => node.nodeId)).toBe(true);
    await page.close();
   }
  } finally { if (priorToken === undefined) delete process.env.VITE_CONTROL_TOKEN; else process.env.VITE_CONTROL_TOKEN = priorToken; }
  await expect(access(marker)).rejects.toThrow();
 });
 it('validates output paths and gives preview no filesystem/control route', async () => {
  const board = harness.topology.artboards[0]?.value; if (!board) throw new Error('Missing board');
  const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
  const base = `${harness.previewOrigin}/renders/${record.renderId}/`;
  for (const route of ['.system/review/a.json', '.git/config', '.env', '%252e%252e/.env', '%2e%2e%2f.env', 'src/landing.html/../../../.env']) {
   expect((await fetch(base + route)).status).not.toBe(200);
  }
  expect((await fetch(`${harness.previewOrigin}/api/operations/design_get_context`)).status).toBe(404);
 });
 it('mode messages preserve live interaction and reject wrong origin, nonce, source and malformed schemas', async () => {
  const board = harness.topology.artboards.find(({ value }) => value.entrypoint.kind === 'react')?.value; if (!board) throw new Error('Missing React board');
  const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
  const page = await browser.newPage();
  await page.goto(harness.controlOrigin);
  await page.evaluate((src) => { const iframe = document.createElement('iframe'); iframe.id = 'preview'; iframe.sandbox.add('allow-scripts', 'allow-same-origin'); iframe.src = src; document.body.append(iframe); }, record.previewUrl ?? '');
  const frame = page.frameLocator('#preview');
  await expect.poll(() => frame.locator('button').count()).toBeGreaterThan(0);
  const button = frame.locator('button').filter({ hasText: 'Create project' }).first();
  await button.click();
  const textAfter = await frame.locator('body').innerText();
  const send = async (payload: unknown): Promise<void> => { await page.evaluate(({ origin, envelope }) => { const iframe = document.getElementById('preview') as HTMLIFrameElement; iframe.contentWindow?.postMessage(envelope, origin); }, { origin: harness.previewOrigin, envelope: payload }); };
  const envelope = { protocol: 'helpra-design-preview', version: 1, renderId: record.renderId, channelId: record.channelId, type: 'mode', payload: { mode: 'inspect' } };
  await send({ ...envelope, channelId: 'forged' });
  await send({ ...envelope, payload: { mode: 'inspect', eval: 'bad' } });
  await send(envelope);
  await frame.locator('body').evaluate((body) => { body.style.position = 'relative'; body.style.margin = '30px'; body.style.transform = 'translate(10px,7px)'; });
  const native = frame.locator('button').first();
  const nodeId = await native.getAttribute('data-design-id');
  await native.evaluate((node) => { node.style.outline = '4px dotted red'; });
  if (!nodeId) throw new Error('Missing native node ID');
  await send({ ...envelope, type: 'select', payload: { nodeId } });
  await expect.poll(() => frame.locator('[data-helpra-internal][popover]').count()).toBe(1);
  const targetBounds = await native.boundingBox(), overlayBounds = await frame.locator('[data-helpra-internal][popover]').boundingBox();
  expect(overlayBounds?.x).toBeCloseTo(targetBounds?.x ?? -1, 1); expect(overlayBounds?.y).toBeCloseTo(targetBounds?.y ?? -1, 1);
  expect(await frame.locator('body').innerText()).toBe(textAfter);
  await send({ ...envelope, payload: { mode: 'view' } });
  expect(await frame.locator('body').innerText()).toBe(textAfter);
  expect(await native.evaluate((node) => node.style.outline)).toBe('red dotted 4px');
  expect(previewEventSchema.safeParse({ ...envelope, type: 'selection', payload: { node: null, api: 'write' } }).success).toBe(false);
  await page.close();
 });
 it('retains old successful preview explicitly stale after a broken TSX source', async () => {
  const board = harness.topology.artboards.find(({ value }) => value.entrypoint.kind === 'react')?.value; if (!board) throw new Error('Missing React board');
  const before = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
  const sourcePath = path.join(harness.root, board.entrypoint.path);
  const original = await readFile(sourcePath, 'utf8');
  await writeFile(sourcePath, 'import fs from "node:fs"; export default function(){return <bad >');
  try {
   const after = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
   expect(after.status).toBe('stale'); expect(after.renderId).toBe(before.renderId);
   expect(after.contentRevision).toBe(before.contentRevision); expect(after.requestedRevision).not.toBe(before.contentRevision);
   await expect(harness.renderer.captureArtboard({ workingCopyId: harness.project.workingCopyId, artboardId: board.id })).rejects.toMatchObject({ code: 'capture_unavailable' });
  } finally { await writeFile(sourcePath, original); }
 });
 it('captures right/middle pans in every mode without iframe-motion feedback or prototype events', async () => {
  const board = harness.topology.artboards.find(({ value }) => value.entrypoint.kind === 'html')?.value; if (!board) throw new Error('Missing HTML board');
  const entry = path.join(harness.root, board.entrypoint.path), original = await readFile(entry, 'utf8');
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  try {
   await writeFile(entry, '<!doctype html><html><head></head><body><button id="prototype" style="position:absolute;left:85px;top:60px" data-design-id="pan-button" onclick="this.textContent=\'Clicked\'">Prototype</button><script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>');
   const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
   await page.goto(harness.controlOrigin);
   await page.evaluate((src) => {
    const iframe = document.createElement('iframe'); iframe.id = 'preview'; iframe.src = src; iframe.style.cssText = 'position:fixed;left:80px;top:80px;width:320px;height:240px;border:0;transform-origin:top left;';
    const state = window as unknown as { pans: PreviewPan[]; menus: PreviewContextMenu[] };
    state.pans = [];
    state.menus = [];
    let start: PreviewPan | undefined, left = 80, top = 80;
    addEventListener('message', (event) => {
     if (event.source !== iframe.contentWindow) return;
     if (event.data?.type === 'contextmenu') state.menus.push(event.data.payload);
     if (event.data?.type !== 'pan') return;
     const pan = event.data.payload as PreviewPan; state.pans.push(pan);
     if (pan.phase === 'start') { start = pan; left = iframe.offsetLeft; top = iframe.offsetTop; }
     if (pan.phase === 'move' && start) { iframe.style.left = `${left + pan.screenX - start.screenX}px`; iframe.style.top = `${top + pan.screenY - start.screenY}px`; }
    });
    document.body.append(iframe);
   }, record.previewUrl ?? '');
   const frame = page.frameLocator('#preview'), button = frame.locator('#prototype'); await button.waitFor();
   const pointer = await frame.locator('body').evaluateHandle(body => {
    const input = { down: { x: 0, y: 0 }, move: { x: 0, y: 0 }, origin: { clientX: 0, clientY: 0 } };
    window.addEventListener('pointerdown', e => { input.down = { x: e.screenX, y: e.screenY }; input.origin = { clientX: e.clientX, clientY: e.clientY }; }, true);
    window.addEventListener('pointermove', e => { input.move = { x: e.screenX, y: e.screenY }; }, true);
    body.dataset.received = '';
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mouseup', 'auxclick', 'contextmenu']) document.addEventListener(type, () => { body.dataset.received += type + ','; }, true);
    return input;
   });
   const pans = () => page.evaluate(() => (window as unknown as { pans: PreviewPan[] }).pans);
   const menus = () => page.evaluate(() => (window as unknown as { menus: PreviewContextMenu[] }).menus);
   for (const [index, [mode, buttonName, zoom]] of ([['view', 'right', 0.5], ['inspect', 'middle', 1], ['comment', 'right', 8]] as const).entries()) {
    await page.evaluate(({ record, origin, mode, zoom, trackOrigin }) => {
     const iframe = document.getElementById('preview') as HTMLIFrameElement; iframe.style.transform = `scale(${zoom})`; iframe.style.left = '80px'; iframe.style.top = '80px';
     const envelope = { protocol: 'helpra-design-preview', version: 1, channelId: record.channelId, renderId: record.renderId };
     if (trackOrigin) iframe.contentWindow?.postMessage({ ...envelope, type: 'enable-pan-origin', payload: {} }, origin);
     iframe.contentWindow?.postMessage({ ...envelope, type: 'mode', payload: { mode } }, origin);
    }, { record, origin: harness.previewOrigin, mode, zoom, trackOrigin: index === 2 });
    const point = await previewTargetPoint(button);
    await page.mouse.move(point.x, point.y);
    await frame.locator('body').evaluate((body) => { body.dataset.received = ''; });
    await page.mouse.down({ button: buttonName });
    if (buttonName === 'right') {
     // Right button defers pan start until pointer crosses the 4px drag threshold so right-click can open context menu.
     await page.mouse.move(point.x + 8 * Math.max(1, zoom), point.y + 6 * Math.max(1, zoom));
    }
    await expect.poll(async () => (await pans()).filter((pan) => pan.phase === 'start').length).toBe(index + 1);
    const start = (await pans()).findLast(pan => pan.phase === 'start');
    if (!start) throw new Error('Pan did not start');
    expect(await button.evaluate((node, id) => node.hasPointerCapture(id), start.pointerId)).toBe(true);
    await page.mouse.move(point.x + 36, point.y + 24, { steps: 4 });
    const { down, move, origin } = await pointer.jsonValue();
    expect(start.origin).toEqual(index === 2 ? origin : undefined);
    expect(move).not.toEqual(down);
    expect(start).toMatchObject({ screenX: down.x, screenY: down.y });
    await expect.poll(async () => (await pans()).at(-1)).toMatchObject({ phase: 'move', screenX: move.x, screenY: move.y });
    const position = () => page.locator('#preview').evaluate(node => node instanceof HTMLIFrameElement ? [node.offsetLeft, node.offsetTop] : []);
    await expect.poll(position).toEqual([Math.round(80 + move.x - down.x), Math.round(80 + move.y - down.y)]);
    // Supply distinct local and screen deltas on the captured pointer, independent of CDP's
    // coordinate rounding inside a moving iframe. The editor must move by exactly 36 × 24.
    await button.dispatchEvent('pointermove', { pointerId: start.pointerId, buttons: start.buttons,
     clientX: 3, clientY: 7, screenX: down.x + 36, screenY: down.y + 24 });
    await expect.poll(position).toEqual([116, 104]);
    await page.mouse.up({ button: buttonName });
    await expect.poll(async () => (await pans()).filter((pan) => pan.phase === 'end').length).toBe(index + 1);
    const current = (await pans()).filter((pan) => pan.phase === 'start' || pan.phase === 'end').slice(-2);
    expect(current[1]).toMatchObject({ pointerId: current[0]?.pointerId, button: buttonName === 'middle' ? 1 : 2, buttons: 0 });
    expect(await frame.locator('body').getAttribute('data-received')).toBe('');
    expect(await button.textContent()).toBe('Prototype');
   }
   expect(await menus()).toEqual([]);
   await button.press('Shift+F10');
   await expect.poll(menus).toMatchObject([{ input: 'keyboard', editableTarget: false }]);
   for (const pan of await pans()) expect(previewEventSchema.safeParse({ protocol: 'helpra-design-preview', version: 1, channelId: record.channelId, renderId: record.renderId, type: 'pan', payload: pan }).success).toBe(true);
   await page.evaluate(({ record, origin }) => { document.querySelector('iframe')?.contentWindow?.postMessage({ protocol: 'helpra-design-preview', version: 1, channelId: record.channelId, renderId: record.renderId, type: 'mode', payload: { mode: 'view' } }, origin); }, { record, origin: harness.previewOrigin });
   const point = await previewTargetPoint(button);
   await page.mouse.click(point.x, point.y);
   expect(await button.textContent()).toBe('Clicked');
  } finally { await page.close(); await writeFile(entry, original); }
 });
 it('terminates each captured pan once on release, missing buttons, cancellation, lost capture or window loss', async () => {
  const board = harness.topology.artboards[0]?.value; if (!board) throw new Error('Missing board');
  const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
  const page = await browser.newPage();
  try {
   await page.goto(harness.controlOrigin);
   await page.evaluate((src) => {
    const state = window as unknown as { pans: PreviewPan[] }; state.pans = [];
    const iframe = document.createElement('iframe'); iframe.src = src;
    addEventListener('message', (event) => { if (event.source === iframe.contentWindow && event.data?.type === 'pan') state.pans.push(event.data.payload as PreviewPan); });
    document.body.append(iframe);
   }, record.previewUrl ?? '');
   const frame = page.frameLocator('iframe'), target = frame.locator('button').first(); await target.waitFor();
   const pans = () => page.evaluate(() => (window as unknown as { pans: PreviewPan[] }).pans);
   for (const [index, reason] of (['release', 'buttons', 'pointercancel', 'lostpointercapture', 'blur', 'pagehide'] as const).entries()) {
    const bounds = await target.boundingBox(); if (!bounds) throw new Error('Target missing');
    await page.mouse.move(bounds.x + 5, bounds.y + 5); await page.mouse.down({ button: 'right' });
    await page.mouse.move(bounds.x + 15, bounds.y + 13);
    await expect.poll(async () => (await pans()).filter((pan) => pan.phase === 'start').length).toBe(index + 1);
    const start = (await pans()).at(-1); if (!start) throw new Error('Pan missing');
    await target.evaluate((node, pointerId) => { node.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: pointerId + 1, buttons: 0 })); }, start.pointerId);
    expect((await pans()).at(-1)?.phase).toBe('move');
    if (reason === 'release') await page.mouse.up({ button: 'right' });
    else {
     await target.evaluate((node, { reason, pointerId }) => {
      if (reason === 'blur' || reason === 'pagehide') window.dispatchEvent(new Event(reason));
      else node.dispatchEvent(new PointerEvent(reason === 'buttons' ? 'pointermove' : reason, { bubbles: true, pointerId, button: -1, buttons: reason === 'buttons' ? 1 : 0, screenX: 200, screenY: 100 }));
     }, { reason, pointerId: start.pointerId });
     await page.mouse.up({ button: 'right' });
    }
    await expect.poll(async () => (await pans()).filter((pan) => pan.phase === 'end' || pan.phase === 'cancel').length).toBe(index + 1);
    const terminal = (await pans()).at(-1);
    expect(terminal).toMatchObject({ pointerId: start.pointerId, button: 2, phase: reason === 'release' || reason === 'buttons' ? 'end' : 'cancel' });
    const count = (await pans()).length;
    await target.evaluate((node, pointerId) => { node.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId, buttons: 2, screenX: 500, screenY: 500 })); }, start.pointerId);
    expect((await pans()).length).toBe(count);
   }
  } finally { await page.close(); }
 });
 it('publishes changed prototype text and geometry without requerying or SDK highlight feedback', async () => {
  const board = harness.topology.artboards.find(({ value }) => value.entrypoint.kind === 'html')?.value; if (!board) throw new Error('Missing HTML board');
  const entry = path.join(harness.root, board.entrypoint.path), original = await readFile(entry, 'utf8');
  const page = await browser.newPage();
  try {
   await writeFile(entry, '<!doctype html><html><head><style>body{margin:0}#space{height:20px}#target{height:10vh}</style></head><body><button id="action" onclick="document.getElementById(\'space\').style.height=\'90px\';document.getElementById(\'target\').firstChild.data=\'Changed by prototype\'">Change layout</button><div id="space"></div><p id="target" data-design-id="dynamic-target">Original text</p><script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>');
   const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
   await page.goto(harness.controlOrigin);
   await page.evaluate((src) => {
    const state = window as unknown as { previewEvents: PreviewEvent[] }; state.previewEvents = [];
    const iframe = document.createElement('iframe'); iframe.id = 'preview'; iframe.style.cssText = 'width:500px;height:300px'; iframe.src = src;
    addEventListener('message', (event) => { if (event.source === iframe.contentWindow) state.previewEvents.push(event.data as PreviewEvent); });
    document.body.append(iframe);
   }, record.previewUrl ?? '');
   const frame = page.frameLocator('#preview'), target = frame.locator('#target'); await target.waitFor();
   const events = () => page.evaluate(() => (window as unknown as { previewEvents: PreviewEvent[] }).previewEvents);
   const latestTarget = async () => (await events()).filter((event) => event.type === 'tree').at(-1)?.payload.nodes.find((node) => node.nodeId === 'dynamic-target');
   await expect.poll(async () => (await latestTarget())?.text).toBe('Original text');
   const before = await latestTarget(); if (!before) throw new Error('Original tree missing');
   await frame.locator('#action').click();
   await expect.poll(async () => (await latestTarget())?.text).toBe('Changed by prototype');
   const changed = await latestTarget(); expect(changed?.rect.y).toBeCloseTo(before.rect.y + 70, 1);
   expect(await target.textContent()).toBe('Changed by prototype');
   await page.locator('#preview').evaluate((node) => { node.style.height = '500px'; });
   await expect.poll(async () => (await latestTarget())?.rect.height).toBe(50);
   await page.evaluate(({ record, origin }) => {
    const preview = document.getElementById('preview') as HTMLIFrameElement;
    for (const command of [{ type: 'mode', payload: { mode: 'inspect' } }, { type: 'select', payload: { nodeId: 'dynamic-target' } }]) preview.contentWindow?.postMessage({ protocol: 'helpra-design-preview', version: 1, channelId: record.channelId, renderId: record.renderId, ...command }, origin);
   }, { record, origin: harness.previewOrigin });
   await expect.poll(async () => (await events()).some((event) => event.type === 'selection')).toBe(true);
   const overlay = frame.locator('[data-helpra-internal][popover]');
   const selected = await target.boundingBox(), highlighted = await overlay.boundingBox(); expect(highlighted?.y).toBeCloseTo(selected?.y ?? -1, 1);
   const count = (await events()).filter((event) => event.type === 'tree').length;
   await target.evaluate(async () => {
    const internal = document.createElement('div'); internal.dataset.helpraInternal = ''; internal.style.display = 'none'; document.body.append(internal); internal.textContent = 'SDK-only'; internal.remove();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
   });
   expect((await events()).filter((event) => event.type === 'tree')).toHaveLength(count);
   for (const event of await events()) expect(previewEventSchema.safeParse(event).success).toBe(true);
  } finally { await page.close(); await writeFile(entry, original); }
 });
 it('refreshes fixed, sticky and nested-overflow document rectangles on captured scroll events', async () => {
  const board = harness.topology.artboards.find(({ value }) => value.entrypoint.kind === 'html')?.value; if (!board) throw new Error('Missing HTML board');
  const entry = path.join(harness.root, board.entrypoint.path), original = await readFile(entry, 'utf8');
  const page = await browser.newPage();
  try {
   await writeFile(entry, '<!doctype html><html><head><style>body{margin:0}main{height:1200px}#fixed{position:fixed;top:40px}#sticky{position:sticky;top:80px;height:20px}#overflow{position:absolute;top:120px;width:200px;height:100px;overflow:auto}</style></head><body><main><div id="fixed" data-design-id="fixed-target">Fixed</div><div id="sticky" data-design-id="sticky-target">Sticky</div><div id="overflow"><div style="height:70px"></div><div data-design-id="nested-target" style="height:20px">Nested</div><div style="height:300px"></div></div></main><script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>');
   const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
   await page.goto(harness.controlOrigin);
   await page.evaluate((src) => {
    const state = window as unknown as { previewEvents: PreviewEvent[] }; state.previewEvents = [];
    const iframe = document.createElement('iframe'); iframe.style.cssText = 'width:500px;height:300px'; iframe.src = src;
    addEventListener('message', (event) => { if (event.source === iframe.contentWindow) state.previewEvents.push(event.data as PreviewEvent); });
    document.body.append(iframe);
   }, record.previewUrl ?? '');
   const frame = page.frameLocator('iframe'); await frame.locator('#fixed').waitFor();
   const events = () => page.evaluate(() => (window as unknown as { previewEvents: PreviewEvent[] }).previewEvents);
   const latestY = async (nodeId: string) => (await events()).filter((event) => event.type === 'tree').at(-1)?.payload.nodes.find((node) => node.nodeId === nodeId)?.rect.y;
   await expect.poll(() => latestY('fixed-target')).toBe(40);
   await expect.poll(() => latestY('sticky-target')).toBe(80);
   await expect.poll(() => latestY('nested-target')).toBe(190);
   await frame.locator('#overflow').evaluate((node) => { node.scrollTop = 50; });
   await expect.poll(() => latestY('nested-target')).toBe(140);
   expect(await frame.locator('[data-design-id="nested-target"]').evaluate((node) => node.getBoundingClientRect().y)).toBe(140);
   expect((await events()).filter((event) => event.type === 'interaction-state').at(-1)?.payload.scroll).toEqual({ x: 0, y: 0 });
   await frame.locator('body').evaluate(() => { window.scrollTo(0, 200); });
   await expect.poll(() => latestY('fixed-target')).toBe(240);
   await expect.poll(() => latestY('sticky-target')).toBe(280);
   expect(await frame.locator('#fixed').evaluate((node) => node.getBoundingClientRect().y)).toBe(40);
   expect(await frame.locator('#sticky').evaluate((node) => node.getBoundingClientRect().y)).toBe(80);
   const scroll = (await events()).filter((event) => event.type === 'interaction-state').at(-1)?.payload.scroll;
   expect(scroll).toEqual({ x: 0, y: 200 });
   expect((await latestY('fixed-target') ?? 0) - (scroll?.y ?? 0)).toBe(40);
   await frame.locator('body').evaluate(() => { window.scrollTo(0, 0); });
   await expect.poll(() => latestY('fixed-target')).toBe(40);
  } finally { await page.close(); await writeFile(entry, original); }
 });
 it('forwards wheel in inspect and comment while view retains native scrolling', async () => {
  const board = harness.topology.artboards.find(({ value }) => value.entrypoint.kind === 'html')?.value; if (!board) throw new Error('Missing HTML board');
  const entry = path.join(harness.root, board.entrypoint.path), original = await readFile(entry, 'utf8');
  const page = await browser.newPage();
  try {
   await writeFile(entry, '<!doctype html><html><head><style>body{margin:0;height:1600px}button{position:fixed;top:30px;left:30px}</style></head><body><button id="action" onclick="this.textContent=\'Clicked\'">Prototype</button><script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>');
   const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
   await page.goto(harness.controlOrigin);
   await page.evaluate((src) => {
    const state = window as unknown as { previewEvents: PreviewEvent[] }; state.previewEvents = [];
    const iframe = document.createElement('iframe'); iframe.style.cssText = 'width:500px;height:300px'; iframe.src = src;
    addEventListener('message', (event) => { if (event.source === iframe.contentWindow) state.previewEvents.push(event.data as PreviewEvent); }); document.body.append(iframe);
   }, record.previewUrl ?? '');
   const frame = page.frameLocator('iframe'), action = frame.locator('#action'); await action.waitFor();
   await action.evaluate(() => {
    const state = window as unknown as { wheelResults: { ctrlKey: boolean; defaultPrevented: boolean }[]; prototypeWheels: number }; state.wheelResults = []; state.prototypeWheels = 0;
    addEventListener('wheel', (event) => { setTimeout(() => state.wheelResults.push({ ctrlKey: event.ctrlKey, defaultPrevented: event.defaultPrevented }), 0); }, { capture: true, passive: true });
    document.addEventListener('wheel', () => { state.prototypeWheels += 1; }, true);
   });
   const events = () => page.evaluate(() => (window as unknown as { previewEvents: PreviewEvent[] }).previewEvents);
   const wheelState = () => action.evaluate(() => { const state = window as unknown as { wheelResults: { ctrlKey: boolean; defaultPrevented: boolean }[]; prototypeWheels: number }; return { results: state.wheelResults, prototypeWheels: state.prototypeWheels, scroll: scrollY }; });
   const setMode = async (mode: 'view' | 'inspect' | 'comment') => {
    await page.evaluate(({ record, origin, mode }) => { document.querySelector('iframe')?.contentWindow?.postMessage({ protocol: 'helpra-design-preview', version: 1, channelId: record.channelId, renderId: record.renderId, type: 'mode', payload: { mode } }, origin); }, { record, origin: harness.previewOrigin, mode });
    await expect.poll(async () => (await events()).filter((event) => event.type === 'interaction-state').at(-1)?.payload.mode).toBe(mode);
   };
   await setMode('view');
   const bounds = await action.boundingBox(); if (!bounds) throw new Error('Prototype missing');
   await page.mouse.move(bounds.x + 5, bounds.y + 5);
   await page.mouse.wheel(0, 100);
   await expect.poll(async () => (await wheelState()).scroll).toBe(100);
   await expect.poll(async () => (await wheelState()).results.length).toBe(1);
   expect((await wheelState()).results.at(-1)).toEqual({ ctrlKey: false, defaultPrevented: false });
   expect((await wheelState()).prototypeWheels).toBe(1);
   expect((await events()).filter((event) => event.type === 'wheel')).toHaveLength(0);
   let wheelCount = 0, resultCount = 1;
   for (const key of ['Control', 'Meta'] as const) {
    await page.keyboard.down(key); await page.mouse.wheel(0, -120); await page.keyboard.up(key);
    wheelCount++; resultCount++;
    await expect.poll(async () => (await events()).filter((event) => event.type === 'wheel').length).toBe(wheelCount);
    await expect.poll(async () => (await wheelState()).results.length).toBe(resultCount);
    const state = await wheelState();
    expect(state.results.at(-1)).toEqual({ ctrlKey: key === 'Control', defaultPrevented: true });
    expect(state.scroll).toBe(100); expect(state.prototypeWheels).toBe(1);
    const event = (await events()).filter((item) => item.type === 'wheel').at(-1);
    expect(event?.payload).toMatchObject({ deltaY: -120, deltaMode: 0, ctrlKey: key === 'Control', metaKey: key === 'Meta' });
    expect(event?.payload).not.toHaveProperty('pointerSequence');
    expect(event?.payload).not.toHaveProperty('occurredAt');
    expect(previewEventSchema.safeParse(event).success).toBe(true);
   }
   await page.evaluate(({ record, origin }) => {
    document.querySelector('iframe')?.contentWindow?.postMessage({ protocol: 'helpra-design-preview', version: 1,
     channelId: record.channelId, renderId: record.renderId, type: 'enable-wheel-tracking', payload: {} }, origin);
   }, { record, origin: harness.previewOrigin });
   for (const mode of ['inspect', 'comment'] as const) {
    await setMode(mode);
    for (const key of [undefined, 'Control', 'Meta'] as const) {
     if (key) await page.keyboard.down(key);
     await page.mouse.wheel(0, key ? -120 : 100);
     if (key) await page.keyboard.up(key);
     wheelCount++; resultCount++;
     await expect.poll(async () => (await events()).filter((event) => event.type === 'wheel').length).toBe(wheelCount);
     await expect.poll(async () => (await wheelState()).results.length).toBe(resultCount);
     const state = await wheelState();
     expect(state.results.at(-1)).toEqual({ ctrlKey: key === 'Control', defaultPrevented: true });
     expect(state.scroll).toBe(100); expect(state.prototypeWheels).toBe(1);
     const event = (await events()).filter((item) => item.type === 'wheel').at(-1);
     if (key) expect(event?.payload).toMatchObject({ pointerSequence: expect.any(Number), occurredAt: expect.any(Number) });
     expect(event?.payload).toMatchObject({ deltaY: key ? -120 : 100, deltaMode: 0, ctrlKey: key === 'Control', metaKey: key === 'Meta' });
     expect(previewEventSchema.safeParse(event).success).toBe(true);
    }
   }
   await page.mouse.down({ button: 'right' });
   await page.mouse.move(bounds.x + 22, bounds.y + 18);
   await expect.poll(async () => (await events()).filter((event) => event.type === 'pan').some((event) => event.payload.phase === 'start')).toBe(true);
   await page.keyboard.down('Control'); await page.mouse.wheel(0, -120); await page.keyboard.up('Control');
   await expect.poll(async () => (await wheelState()).results.length).toBe(resultCount + 1);
   expect((await wheelState()).results.at(-1)).toEqual({ ctrlKey: true, defaultPrevented: true });
   expect((await events()).filter((event) => event.type === 'wheel')).toHaveLength(wheelCount);
   await page.mouse.up({ button: 'right' });
   await expect.poll(async () => (await events()).filter((event) => event.type === 'pan').at(-1)?.payload.phase).toBe('end');
   await setMode('view'); await action.click(); expect(await action.textContent()).toBe('Clicked');
  } finally { await page.close(); await writeFile(entry, original); }
 });
 it('binds iframe contextmenu cut/paste to menuId, preserves >4096 char selections and drops stale edits', async () => {
  const board = harness.topology.artboards.find(({ value }) => value.entrypoint.kind === 'html')?.value; if (!board) throw new Error('Missing HTML board');
  const entry = path.join(harness.root, board.entrypoint.path), original = await readFile(entry, 'utf8');
  const page = await browser.newPage();
  try {
   await writeFile(entry, '<!doctype html><html><body style="margin:16px;display:grid;gap:12px"><textarea id="first"></textarea><input id="second" value="second" /><div id="ce" contenteditable="true">abc abc</div><script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>');
   const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId, artboardId: board.id });
   await page.goto(harness.controlOrigin);
   await page.evaluate((src) => {
    const state = window as unknown as { menus: PreviewContextMenu[] };
    state.menus = [];
    const iframe = document.createElement('iframe'); iframe.id = 'preview'; iframe.style.cssText = 'width:500px;height:300px'; iframe.src = src;
    addEventListener('message', (event) => {
     if (event.source === iframe.contentWindow && event.data?.type === 'contextmenu') {
      state.menus.push(event.data.payload);
     }
    });
    document.body.append(iframe);
   }, record.previewUrl ?? '');
   const frame = page.frameLocator('#preview');
   const first = frame.locator('#first'), second = frame.locator('#second');
   await first.waitFor();
   const menus = () => page.evaluate(() => (window as unknown as { menus: PreviewContextMenu[] }).menus);
   const sendEdit = (payload: Record<string, unknown>) => page.evaluate(({ record, origin, payload }) => {
    (document.getElementById('preview') as HTMLIFrameElement).contentWindow?.postMessage(
     { protocol: 'helpra-design-preview', version: 1, channelId: record.channelId, renderId: record.renderId, type: 'edit-action', payload },
     origin,
    );
   }, { record, origin: harness.previewOrigin, payload });

   // 1. >4096 chars selection is sent in full (no truncation) and cut cleanly using menuId
   const longText = 'A'.repeat(4101);
   await first.fill(longText);
   await first.evaluate((el) => { const ta = el as HTMLTextAreaElement; ta.focus(); ta.setSelectionRange(0, ta.value.length); });
   await first.click({ button: 'right' });
   await expect.poll(async () => (await menus()).length).toBe(1);
   const menu1 = (await menus())[0];
   expect(menu1?.editableTarget).toBe(true);
   expect(menu1?.input).toBe('pointer');
   expect(menu1?.selectedText).toBe(longText);
   expect(menu1?.selectionTruncated).toBeUndefined();
   expect(menu1?.menuId).toBeTruthy();
   await sendEdit({ action: 'cut', menuId: menu1?.menuId });
   await expect.poll(() => first.inputValue()).toBe('');

   // 2. Cut is ignored if selection changed before edit-action arrived
   await first.fill('abcdef');
   await first.evaluate((el) => { const ta = el as HTMLTextAreaElement; ta.focus(); ta.setSelectionRange(1, 4); });
   await first.press('ContextMenu');
   await expect.poll(async () => (await menus()).length).toBe(2);
   const menu2 = (await menus())[1];
   expect(menu2?.input).toBe('keyboard');
   expect(menu2?.selectedText).toBe('bcd');
   await first.evaluate((el) => { const ta = el as HTMLTextAreaElement; ta.setSelectionRange(4, 6); });
   await sendEdit({ action: 'cut', menuId: menu2?.menuId });
   await page.waitForTimeout(80);
   expect(await first.inputValue()).toBe('abcdef');

   // 3. Delayed paste for field `first` is cancelled once a newer menu opens on `second`
   await first.fill('first');
   await first.evaluate((el) => { const ta = el as HTMLTextAreaElement; ta.focus(); ta.setSelectionRange(5, 5); });
   await first.click({ button: 'right' });
   await expect.poll(async () => (await menus()).length).toBe(3);
   const menuFirst = (await menus())[2];
   await second.evaluate((el) => { const inp = el as HTMLInputElement; inp.focus(); inp.setSelectionRange(6, 6); });
   await second.click({ button: 'right' });
   await expect.poll(async () => (await menus()).length).toBe(4);
   const menuSecond = (await menus())[3];
   await sendEdit({ action: 'paste', text: ' inserted', menuId: menuFirst?.menuId });
   await page.waitForTimeout(80);
   expect(await first.inputValue()).toBe('first');
   expect(await second.inputValue()).toBe('second');
   await sendEdit({ action: 'paste', text: ' ok', menuId: menuSecond?.menuId });
   await expect.poll(() => second.inputValue()).toBe('second ok');

   // 4. Empty paste (text === '') is a no-op and does NOT delete selected text
   await first.fill('abcdef');
   await first.evaluate((el) => { const ta = el as HTMLTextAreaElement; ta.focus(); ta.setSelectionRange(1, 4); });
   await first.click({ button: 'right' });
   await expect.poll(async () => (await menus()).length).toBe(5);
   const menuEmpty = (await menus())[4];
   await sendEdit({ action: 'paste', text: '', menuId: menuEmpty?.menuId });
   await page.waitForTimeout(60);
   expect(await first.inputValue()).toBe('abcdef');

   // 5. contenteditable cut checks exact DOM Range boundaries (moving to another equal substring aborts cut)
   const ce = frame.locator('#ce');
   await ce.evaluate((el) => {
    el.focus();
    const node = el.firstChild!;
    const r = document.createRange();
    r.setStart(node, 0); r.setEnd(node, 3);
    const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r);
   });
   await ce.click({ button: 'right' });
   await expect.poll(async () => (await menus()).length).toBe(6);
   const menuCe1 = (await menus())[5];
   expect(menuCe1?.selectedText).toBe('abc');
   await ce.evaluate((el) => {
    const node = el.firstChild!;
    const r = document.createRange();
    r.setStart(node, 4); r.setEnd(node, 7);
    const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r);
   });
   await sendEdit({ action: 'cut', menuId: menuCe1?.menuId });
   await page.waitForTimeout(60);
   expect(await ce.textContent()).toBe('abc abc');

   // When range is unchanged on contenteditable, cut removes the exact selected range
   await ce.evaluate((el) => {
    const node = el.firstChild!;
    const r = document.createRange();
    r.setStart(node, 0); r.setEnd(node, 3);
    const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r);
   });
   await ce.click({ button: 'right' });
   await expect.poll(async () => (await menus()).length).toBe(7);
   const menuCe2 = (await menus())[6];
   await sendEdit({ action: 'cut', menuId: menuCe2?.menuId });
   await expect.poll(async () => (await ce.textContent())?.replace(/\u00a0/g, ' ')).toBe(' abc');
  } finally { await page.close(); await writeFile(entry, original); }
 });
});
