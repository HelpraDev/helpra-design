import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { chromium, type Browser, type Page, type Route } from '@playwright/test';
import { html } from 'parse5';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { QUERY_TREE_MAX_BYTES, type RenderRecord } from '../../src/contracts/render.js';
import { renderHarness } from './harness.js';
import { browserBridge, count, last, legacyDocument, mount, send, type Host } from './lazy-bridge-fixture.js';

let h: Awaited<ReturnType<typeof renderHarness>>, browser: Browser, page: Page, record: RenderRecord, script: string;
const frame = () => page.frameLocator('iframe');
beforeAll(async () => {
 h = await renderHarness(); browser = await chromium.launch(); script = await browserBridge();
 const board = h.topology.artboards.find(({value}) => value.entrypoint.kind === 'html')!.value;
 await writeFile(path.join(h.root,board.entrypoint.path), '<!doctype html><html><head><style>body{margin:0;height:3000px}.row{display:flex;gap:12px}button{width:80px;height:32px}</style></head><body><div class="row"><button>First</button><button>Second</button></div></body></html>');
 record = await h.renderer.render({workingCopyId:h.project.workingCopyId,artboardId:board.id});
 expect(record.status).toBe('ready');
});
afterAll(async () => { await browser?.close(); await h?.close(); });
beforeEach(async () => { page = await browser.newPage(); await page.goto(h.controlOrigin); await page.addScriptTag({content:script}); });
afterEach(async () => { await page.close(); });

async function enable(requestId: string) {
 await send(page,{type:'enable-lazy-tree',payload:{requestId}});
 await expect.poll(async () => (await last(page,'lazy-tree-enabled'))?.requestId).toBe(requestId);
 return (await last(page,'lazy-tree-enabled'))!.generation;
}
async function dirtyCount(reason: 'mutation' | 'resize' | 'scroll') {
 return page.evaluate(reason => (window as unknown as Host).events.filter(event =>
  event.type === 'tree-dirty' && event.payload.reason === reason).length, reason);
}
async function query(requestId: string) {
 await send(page,{type:'query-tree',payload:{requestId}});
 await expect.poll(() => page.evaluate(() => {
  const event = (window as unknown as Host).events.findLast(event => event.type === 'tree');
  return event?.payload.reply?.requestId;
 })).toBe(requestId);
 return (await last(page,'tree'))!;
}

it('new SDK keeps v1 tree pushes for an editor that never opts in', async () => {
 await mount(page,record);
 await expect.poll(() => count(page,'ready')).toBe(1);
 await expect.poll(() => count(page,'tree')).toBeGreaterThan(0);
 const actions = [
  () => frame().locator('button').first().evaluate(el => { el.textContent='Changed'; }),
  () => page.locator('iframe').evaluate(el => { el.style.width='390px'; }),
  () => frame().locator('body').evaluate(() => { scrollTo(0,100); }),
  () => send(page,{type:'query-tree',payload:{}}),
 ];
 for (const action of actions) {
  const before = await count(page,'tree'); await action();
  await expect.poll(() => count(page,'tree')).toBeGreaterThan(before);
  expect((await last(page,'tree'))?.reply).toBeUndefined();
 }
 expect(await count(page,'tree-dirty')).toBe(0);
 expect(await count(page,'lazy-tree-enabled')).toBe(0);
});

it('accepts Escape only from the bound preview window and origin with a valid envelope', async () => {
 await mount(page,record);
 await expect.poll(() => count(page,'ready')).toBe(1);
 await page.locator('iframe').evaluate((iframe, { channelId, renderId }) => {
  if (!(iframe instanceof HTMLIFrameElement)) throw new Error('Missing preview iframe');
  const data = { protocol: 'helpra-design-preview', version: 1, channelId, renderId, type: 'cancel-comment', payload: {} };
  const origin = new URL(iframe.src).origin;
  const source = iframe.contentWindow;
  for (const init of [
   { origin: location.origin, source, data },
   { origin, source: window, data },
   { origin, source, data: { ...data, channelId: 'retired-channel' } },
   { origin, source, data: { ...data, renderId: 'retired-render' } },
   { origin, source, data: { ...data, payload: { unexpected: true } } },
  ]) window.dispatchEvent(new MessageEvent('message', init));
 }, { channelId: record.channelId, renderId: record.renderId });
 expect(await count(page,'cancel-comment')).toBe(0);
 await page.locator('iframe').focus();
 await page.keyboard.press('Escape');
 await expect.poll(() => count(page,'cancel-comment')).toBe(1);
});

it('new editor consumes legacy pushes and authored selections without waiting for negotiation', async () => {
 await page.route(record.previewUrl!, route => route.fulfill({contentType:'text/html',body:legacyDocument(record,h.controlOrigin)}));
 await mount(page,record,true);
 await expect.poll(async () => (await last(page,'tree'))?.nodes[0]?.text).toBe('Legacy');
 await frame().locator('button').evaluate(el => { el.textContent='Changed'; });
 await expect.poll(async () => (await last(page,'tree'))?.nodes[0]?.text).toBe('Changed');
 const before = await count(page,'tree'); await send(page,{type:'query-tree',payload:{}});
 await expect.poll(() => count(page,'tree')).toBeGreaterThan(before);
 await send(page,{type:'select',payload:{nodeId:'old'}});
 await expect.poll(async () => (await last(page,'selection'))?.node?.nodeId).toBe('old');
 expect(await page.evaluate(() => (window as unknown as Host).sent.map(c => c.type))).toEqual(['query-tree','select']);
});

it('switches only on opt-in, coalesces dirties without tree walks, and resets on remount', async () => {
 await mount(page,record);
 await expect.poll(() => count(page,'ready')).toBe(1);
 expect(await page.evaluate(() => {
  const types=(window as unknown as Host).events.map(e => e.type);
  return types.includes('inspection-ready') && types.indexOf('inspection-ready') < types.indexOf('ready');
 })).toBe(true);
 await expect.poll(() => count(page,'tree')).toBeGreaterThan(0);
 const before = await count(page,'tree');
 await frame().locator('button').first().evaluate(el => { el.setAttribute('title','before opt-in'); });
 await expect.poll(() => count(page,'tree')).toBeGreaterThan(before);
 await enable('opt-in');
 const pushed = await count(page,'tree');
 const mutations = await dirtyCount('mutation');
 // Instrument both the legacy enumeration and the negotiated preorder traversal.
 await frame().locator('body').evaluate(body => {
  const state = window as unknown as { walks:number }; state.walks=0;
  const enumerate = Element.prototype.querySelectorAll;
  Element.prototype.querySelectorAll = function(selector: string) { if (selector==='*') state.walks++; return enumerate.call(this,selector); };
  const walk = document.createTreeWalker.bind(document);
  document.createTreeWalker = (...args) => { state.walks++; return walk(...args); };
  const fragment = document.createDocumentFragment();
  for (let i=0;i<10005;i++) { const row=document.createElement('div'); row.textContent='文'.repeat(240); fragment.append(row); }
  body.append(fragment);
 });
 await expect.poll(() => dirtyCount('mutation'), {timeout:5000}).toBeGreaterThan(mutations);
 await twoFrames();
 const resizes = await dirtyCount('resize');
 await page.locator('iframe').evaluate(el => { el.style.width='405px'; });
 await expect.poll(() => frame().locator('body').evaluate(() => innerWidth), {timeout:5000}).toBe(405);
 await expect.poll(() => dirtyCount('resize'), {timeout:5000}).toBeGreaterThan(resizes);
 const scrolls = await dirtyCount('scroll');
 await frame().locator('body').evaluate(() => { scrollTo(0,100); });
 await expect.poll(() => dirtyCount('scroll'), {timeout:5000}).toBeGreaterThan(scrolls);
 expect(await count(page,'tree')).toBe(pushed);
 expect(await frame().locator('body').evaluate(() => (window as unknown as {walks:number}).walks)).toBe(0);
 const tree = await query('bounded');
 expect(tree.reply?.truncated).toBe(true);
 expect(tree.nodes.length).toBeGreaterThan(3); expect(tree.nodes.length).toBeLessThan(10000);
 expect(Buffer.byteLength(JSON.stringify(tree))).toBeLessThanOrEqual(QUERY_TREE_MAX_BYTES);
 expect(await enable('repeat')).toBe(tree.reply?.generation);
 const oldId=tree.nodes[1]!.id;
 await mount(page,record);
 await expect.poll(() => count(page,'ready')).toBe(1);
 await expect.poll(() => count(page,'tree')).toBeGreaterThan(0);
 expect((await last(page,'tree'))?.reply).toBeUndefined();
 await enable('new-mount');
 const rebuilt=await query('current');
 expect(rebuilt.nodes[1]?.id).not.toBe(oldId); expect(rebuilt.reply?.truncated).toBe(false);
});

it('selects anonymous handles, measures Alt-hover siblings, and ignores stale or removed targets', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(1);
 await expect.poll(() => count(page,'ready')).toBe(1);
 await send(page,{type:'mode',payload:{mode:'inspect'}});
 const tree=await query('anonymous');
 let generation=tree.reply!.generation;
 const [a,b]=tree.nodes.filter(n => n.tag==='button');
 expect(a?.nodeId).toBeUndefined();
 await send(page,{type:'select-dom',payload:{domId:a!.id,generation}});
 await expect.poll(async () => (await last(page,'selection'))?.node?.id).toBe(a!.id);
 const overlay=frame().locator('[popover][data-helpra-internal]');
 await expect.poll(async () => {
  generation = Math.max(generation, (await last(page,'tree-dirty'))?.generation ?? 0);
  await send(page,{type:'highlight-dom',payload:{domId:b!.id,generation}});
  return overlay.evaluate(el => el.style.left);
 }).toBe('92px');
 await send(page,{type:'highlight-dom',payload:{domId:null,generation}});
 await expect.poll(() => overlay.evaluate(el => el.matches(':popover-open'))).toBe(false);
 await expect.poll(() => overlay.isVisible()).toBe(false);
 await page.keyboard.down('Alt'); await frame().locator('button').nth(1).hover();
 await expect.poll(async () => (await last(page,'spacing-hover'))?.hoveredId).toBe(b!.id);
 await send(page,{type:'query-spacing',payload:{requestId:'pair',generation,selectedId:a!.id,hoveredId:b!.id}});
 await expect.poll(() => last(page,'spacing')).toMatchObject({status:'exact',measurement:{relation:'sibling',gapX:12,gapY:0}});
 await page.keyboard.up('Alt');
 await expect.poll(async () => (await last(page,'spacing-hover'))?.hoveredId).toBe(null);
 await frame().locator('button').nth(1).evaluate(el => { const other=document.createElement('span'); el.before(other); el.remove(); });
 await expect.poll(async () => (await last(page,'tree-dirty'))?.generation ?? 0).toBeGreaterThan(generation);
 const current=await query('after-edit');
 expect(current.nodes.find(n => n.text==='First' && n.tag==='button')?.id).toBe(a!.id);
 await send(page,{type:'select-dom',payload:{domId:a!.id,generation}});
 await send(page,{type:'highlight-dom',payload:{domId:a!.id,generation}});
 await send(page,{type:'select-dom',payload:{domId:b!.id,generation:current.reply!.generation}});
 await enable('barrier');
 expect(await count(page,'selection')).toBe(1);
 expect(await overlay.evaluate(el => el.matches(':popover-open'))).toBe(false);
});

it('stops before an unrepresentable first row and resumes after its metadata fits', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(1);
 const row = frame().locator('.row');
 await row.evaluate(el => el.setAttribute('data-design-id', 'a'.repeat(201)));
 expect(await query('oversize')).toMatchObject({ nodes:[], reply:{truncated:true} });
 await row.evaluate(el => el.setAttribute('data-design-id', 'a'.repeat(200)));
 const restored = await query('fits');
 expect(restored.reply?.truncated).toBe(false);
 expect(restored.nodes[0]?.nodeId).toBe('a'.repeat(200));
});

async function mountWithPendingImage() {
 await page.route(record.previewUrl!, async route => {
  const response = await route.fetch();
  const body = (await response.text()).replace('<div class="row">', '<img src="late.svg" style="display:block"><div class="row">');
  await route.fulfill({response,body});
 });
 let receive!: (route: Route) => void;
 const pendingImage = new Promise<Route>(resolve => { receive = resolve; });
 await page.route('**/late.svg', receive);
 await mount(page,record,true);
 return pendingImage;
}

function finishImage(route: Route) {
 return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="' + html.NS.SVG + '" width="48" height="72"/>'});
}

async function twoFrames() {
 await frame().locator('body').evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

it('negotiates before image decode and scenario readiness without a legacy walk or push', async () => {
 await page.addInitScript(() => {
  const state = window as unknown as { walks:number; __HELPRA_SCENARIO_READY__:Promise<void>; finishScenario:() => void };
  state.walks = 0;
  state.__HELPRA_SCENARIO_READY__ = new Promise(resolve => { state.finishScenario = resolve; });
  const enumerate = Element.prototype.querySelectorAll;
  Element.prototype.querySelectorAll = function(selector: string) {
   if (this === document.body && selector === '*') state.walks++;
   return enumerate.call(this,selector);
  };
 });
 const image = await mountWithPendingImage();
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(1);
 await twoFrames();
 expect(await count(page,'ready')).toBe(0);
 expect(await frame().locator('img').evaluate((img: HTMLImageElement) => img.complete)).toBe(false);
 await finishImage(image);
 await frame().locator('img').evaluate((img: HTMLImageElement) => img.decode());
 await twoFrames();
 expect(await count(page,'ready')).toBe(0);
 await frame().locator('body').evaluate(() => (window as unknown as {finishScenario:() => void}).finishScenario());
 await expect.poll(() => last(page,'ready')).toMatchObject({complete:true});
 expect(await count(page,'inspection-ready')).toBe(1);
 expect(await count(page,'tree')).toBe(0);
 expect(await frame().locator('body').evaluate(() => (window as unknown as {walks:number}).walks)).toBe(0);
});

it('acknowledges lazy inspection while a local module still blocks DOMContentLoaded', async () => {
 await page.route(record.previewUrl!, async route => {
  const response = await route.fetch();
  const body = (await response.text()).replace('</head>', '<script type="module" src="held.js"></script></head>');
  await route.fulfill({response, body});
 });
 let receive!: (route: Route) => void;
 const requested = new Promise<Route>(resolve => { receive = resolve; });
 await page.route('**/held.js', receive);
 await mount(page,record,true);
 const module = await requested;
 try {
  await expect.poll(() => last(page,'lazy-tree-enabled')).toMatchObject({requestId:'auto-enable'});
  expect(await count(page,'inspection-ready')).toBe(1);
  expect(await frame().locator('body').evaluate(() => document.readyState)).toBe('interactive');
  expect(await count(page,'ready')).toBe(0);
  expect(await count(page,'tree')).toBe(0);
 } finally {
  await module.fulfill({contentType:'text/javascript',body:'export {}'});
 }
 await expect.poll(() => count(page,'ready')).toBe(1);
 expect(await count(page,'inspection-ready')).toBe(1);
 expect(await count(page,'tree')).toBe(0);
});

it('accepts an immediate query while the HTML parser is waiting in the head', async () => {
 await page.route(record.previewUrl!, async route => {
  const response = await route.fetch();
  const body = (await response.text()).replace('</head>', '<script src="hold-parser.js"></script></head>');
  await route.fulfill({response, body});
 });
 let release!: (route: Route) => void;
 const scriptRequest = new Promise<Route>(resolve => { release = resolve; });
 await page.route('**/hold-parser.js', release);
 await mount(page, record, true);
 const script = await scriptRequest;
 await expect.poll(() => count(page, 'lazy-tree-enabled')).toBe(1);
 expect(await count(page, 'ready')).toBe(0);
 expect(await query('before-body')).toMatchObject({nodes:[], reply:{truncated:false}});
 await script.fulfill({contentType:'text/javascript', body:''});
 await expect.poll(() => count(page, 'ready')).toBe(1);
 const tree = await query('after-body');
 expect(tree.nodes.some(row => row.tag === 'button')).toBe(true);
 expect(await count(page, 'tree')).toBe(2);
});

it('advertises a fresh inspection generation on persisted pageshow', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'ready')).toBe(1);
 await frame().locator('body').evaluate(() => {
  dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
  dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
 });
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(2);
 await expect.poll(() => count(page,'ready')).toBe(2);
 expect(await last(page,'inspection-ready')).toEqual({generation:0});
 expect(await count(page,'inspection-ready')).toBe(2);
 expect(await count(page,'tree')).toBe(0);
});

it('invalidates stale selection when an image shifts a node inside a fixed-height body', async () => {
 const image = await mountWithPendingImage();
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(1);
 await twoFrames();
 const before = await query('before-image');
 const button = before.nodes.find(node => node.tag === 'button')!;
 const generation = before.reply!.generation;
 const height = () => frame().locator('body').evaluate(body => body.getBoundingClientRect().height);
 const originalHeight = await height();
 await finishImage(image);
 await expect.poll(async () => (await last(page,'tree-dirty'))?.generation ?? 0).toBeGreaterThan(generation);
 expect((await last(page,'tree-dirty'))?.reason).toBe('resize');
 const after = await query('after-image');
 const moved = after.nodes.find(node => node.id === button.id)!;
 expect(moved.rect.y).toBeGreaterThan(button.rect.y);
 expect(await height()).toBe(originalHeight);
 await send(page,{type:'select-dom',payload:{domId:button.id,generation}});
 await enable('selection-barrier');
 expect(await count(page,'selection')).toBe(0);
 await send(page,{type:'select-dom',payload:{domId:button.id,generation:after.reply!.generation}});
 await expect.poll(() => last(page,'selection')).toMatchObject({node:{id:button.id}});
});

it('reports a CSS layout shift inside a fixed body before the first tree query', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(1);
 await twoFrames();
 const generation = await enable('before-shift');
 await frame().locator('body').evaluate(() => {
  document.styleSheets[0]!.insertRule('body .row {position:relative;top:48px}');
 });
 await expect.poll(async () => (await last(page,'tree-dirty'))?.generation ?? 0).toBeGreaterThan(generation);
 expect((await last(page,'tree-dirty'))?.reason).toBe('resize');
 expect(await count(page,'tree')).toBe(0);
});

it('invalidates a queried offscreen row moved by a CSSOM rule', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(1);
 await frame().locator('.row').evaluate(() => {
  document.styleSheets[0]!.insertRule('.row {position:absolute;top:1000px}');
 });
 await twoFrames();
 const before = await query('offscreen-before');
 const row = before.nodes.find(node => node.tag === 'div')!;
 expect(row.rect.y).toBe(1000);
 await twoFrames();
 await frame().locator('.row').evaluate(() => {
  document.styleSheets[0]!.insertRule('body .row {top:1100px}');
 });
 await expect.poll(() => last(page,'tree-dirty')).toMatchObject({reason:'resize',generation:before.reply!.generation + 1});
 const after = await query('offscreen-after');
 expect(after.nodes.find(node => node.id === row.id)?.rect.y).toBe(1100);
 expect(after.reply!.generation).toBeGreaterThan(before.reply!.generation);
});

it('invalidates offscreen geometry after each direct stylesheet property assignment', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'ready')).toBe(1);
 const rule = await frame().locator('.row').evaluateHandle(() => {
  const sheet = document.styleSheets[0]!;
  const i = sheet.insertRule('.row {position:absolute;top:1000px}');
  return sheet.cssRules[i] as CSSStyleRule;
 });
 await twoFrames();
 const before = await query('before-setter');
 const row = before.nodes.find(node => node.tag === 'div')!;
 expect(row.rect.y).toBe(1000);
 await twoFrames();
 let generation = before.reply!.generation;
 const expectMoved = async (y: number) => {
  generation++;
  await expect.poll(() => last(page,'tree-dirty')).toMatchObject({reason:'resize',generation});
  const tree = await query('moved-' + y);
  expect(tree.reply?.generation).toBe(generation);
  expect(tree.nodes.find(node => node.id === row.id)?.rect.y).toBe(y);
 };
 await rule.evaluate(rule => { rule.style.top = '1100px'; });
 await expectMoved(1100);
 await rule.evaluate(rule => { rule.style.marginTop = '12px'; });
 await expectMoved(1112);
 await rule.evaluate(rule => { (rule.style as CSSStyleDeclaration & { 'margin-top': string })['margin-top'] = '24px'; });
 await expectMoved(1124);
 expect(await rule.evaluate(rule => {
  const style = rule.style;
  return [style === rule.style, style.parentRule === rule, CSSStyleDeclaration.prototype.getPropertyValue.call(style,'margin-top')];
 })).toEqual([true, true, '24px']);
});

it('tracks stylesheet and adopted-list edits while ignoring the SDK cursor stylesheet', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'ready')).toBe(1);
 await send(page,{type:'mode',payload:{mode:'comment'}});
 await expect.poll(() => last(page,'interaction-state')).toMatchObject({mode:'comment'});
 await twoFrames();
 let generation = await enable('cssom-start');
 const invalidates = async (edit: () => Promise<unknown>) => {
  await edit();
  generation++;
  await expect.poll(() => last(page,'tree-dirty')).toMatchObject({reason:'resize',generation});
 };
 const sheet = await frame().locator('body').evaluateHandle(() => new CSSStyleSheet());
 await invalidates(() => sheet.evaluate(sheet => { document.adoptedStyleSheets = [sheet]; }));
 await invalidates(() => sheet.evaluate(sheet => sheet.replaceSync('@media all {}')));
 await invalidates(() => sheet.evaluate(async sheet => { await sheet.replace('@media screen {}'); }));
 const group = await sheet.evaluateHandle(sheet => sheet.cssRules[0] as CSSMediaRule);
 await invalidates(() => group.evaluate(rule => { rule.media.mediaText = 'print'; }));
 await invalidates(() => group.evaluate(rule => rule.media.appendMedium('screen')));
 await invalidates(() => group.evaluate(rule => rule.media.deleteMedium('print')));
 await invalidates(() => sheet.evaluate(sheet => { sheet.media.mediaText = 'screen'; }));
 await invalidates(() => group.evaluate(rule => rule.insertRule('.unused {}')));
 const rule = await group.evaluateHandle(group => group.cssRules[0] as CSSStyleRule);
 await invalidates(() => rule.evaluate(rule => { rule.selectorText = '.still-unused'; }));
 const style = await rule.evaluateHandle(rule => rule.style);
 await invalidates(() => style.evaluate(style => style.setProperty('top','50px')));
 await invalidates(() => style.evaluate(style => style.removeProperty('top')));
 await invalidates(() => style.evaluate(style => { style.cssText = 'left:12px'; }));
 await invalidates(() => group.evaluate(rule => rule.deleteRule(0)));
 await invalidates(() => sheet.evaluate(sheet => sheet.deleteRule(0)));
 await invalidates(() => sheet.evaluate(sheet => { sheet.disabled = true; }));
 await invalidates(() => sheet.evaluate(() => { document.adoptedStyleSheets.pop(); }));
 await frame().locator('style[data-helpra-internal]').evaluate(el => {
  const sheet = (el as HTMLStyleElement).sheet!;
  const i = sheet.insertRule('.unused {}');
  const rule = sheet.cssRules[i] as CSSStyleRule;
  rule.style.cssText = 'top:12px';
  rule.style.marginTop = '24px';
  rule.selectorText = '.still-unused';
  sheet.media.mediaText = 'all';
  sheet.deleteRule(i);
 });
 expect(await enable('cssom-end')).toBe(generation);
 await frame().locator('.row').evaluate(el => { el.style.marginTop = '0px'; });
 await expect.poll(() => last(page,'tree-dirty')).toMatchObject({reason:'mutation',generation:generation + 1});
 await twoFrames();
 expect(await enable('inline-end')).toBe(generation + 1);
});

it('pushes a coalesced legacy tree when only an offscreen child changes width', async () => {
 await mount(page,record);
 const row = frame().locator('.row');
 await row.evaluate(el => { el.style.cssText = 'position:absolute;top:1000px;width:100px'; });
 const pushedWidth = async () => (await last(page,'tree'))?.nodes.find(node => node.tag === 'div')?.rect.width;
 await expect.poll(pushedWidth).toBe(100);
 await twoFrames();
 const pushes = await count(page,'tree');
 await row.evaluate(el => {
  const animation = el.animate([{width:'100px'},{width:'150px'}], {duration:100,fill:'both'});
  animation.pause();
  animation.currentTime = 100;
 });
 await expect.poll(pushedWidth).toBe(150);
 await twoFrames();
 expect(await count(page,'tree')).toBe(pushes + 1);
});

it('invalidates an inspected child resized through CSSOM without a DOM mutation', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(1);
 await twoFrames();
 const before = await query('before-css');
 await frame().locator('body').evaluate(() => {
  document.styleSheets[0]!.insertRule('body .row button {height:80px}');
 });
 await expect.poll(async () => (await last(page,'tree-dirty'))?.generation ?? 0).toBeGreaterThan(before.reply!.generation);
 expect((await query('after-css')).nodes.find(node => node.tag === 'button')?.rect.height).toBe(80);
});

it('keeps the last multibyte row at the exact truncated UTF-8 limit', async () => {
 await mount(page,record,true);
 await expect.poll(() => count(page,'lazy-tree-enabled')).toBe(1);
 const body = frame().locator('body');
 await body.evaluate(body => {
  const rows = Array.from({length:400}, () => {
   const row = document.createElement('div');
   row.style.cssText = 'height:12px;overflow:hidden';
   row.textContent = '文'.repeat(500);
   row.dataset.designId = 'r';
   return row;
  });
  body.replaceChildren(...rows);
 });
 await twoFrames();
 const baseline = await query('budget-a');
 expect(baseline.reply?.truncated).toBe(true);
 const remaining = QUERY_TREE_MAX_BYTES - Buffer.byteLength(JSON.stringify(baseline));
 // Each extra ASCII character in nodeId adds exactly one serialized byte.
 await body.evaluate((body,remaining) => {
  for (const row of body.children) {
   const pad = Math.min(remaining,199);
   row.setAttribute('data-design-id','r' + 'x'.repeat(pad));
   remaining -= pad;
   if (!remaining) break;
  }
 }, remaining);
 const exact = await query('budget-b');
 expect(exact.nodes).toHaveLength(baseline.nodes.length);
 expect(exact.reply?.truncated).toBe(true);
 expect(Buffer.byteLength(JSON.stringify(exact))).toBe(QUERY_TREE_MAX_BYTES);
 // At exhaustion false would cost an extra byte, so the last row must be omitted.
 await body.evaluate((body,count) => {
  while (body.children.length > count) body.lastElementChild!.remove();
 },exact.nodes.length);
 const exhausted = await query('budget-c');
 expect(exhausted.reply?.truncated).toBe(true);
 expect(exhausted.nodes).toHaveLength(exact.nodes.length-1);
 await body.evaluate(body => {
  const row = body.firstElementChild!;
  row.setAttribute('data-design-id',row.getAttribute('data-design-id')!.slice(1));
 });
 const complete = await query('budget-d');
 expect(complete.reply?.truncated).toBe(false);
 expect(complete.nodes).toHaveLength(exact.nodes.length);
 expect(Buffer.byteLength(JSON.stringify(complete))).toBe(QUERY_TREE_MAX_BYTES);
});

it('measures signed parent insets and projected sibling gaps in document pixels, then clears transient hover', async () => {
 await mount(page, record, true);
 await expect.poll(() => count(page, 'ready')).toBe(1);
 await send(page, {type:'mode', payload:{mode:'inspect'}});
 await frame().locator('.row').evaluate((row: HTMLElement) => {
  row.style.cssText = 'position:absolute;left:40px;top:140px;width:120px;height:80px';
  const box = (el: HTMLElement, name: string, left: number, top: number) => {
   el.id = name; el.setAttribute('data-design-id', name);
   el.style.cssText = 'box-sizing:border-box;position:absolute;width:35px;height:30px;left:' + left + 'px;top:' + top + 'px';
  };
  row.setAttribute('data-design-id', 'parent'); row.id = 'parent';
  box(row.children[0] as HTMLElement, 'selected', -5, -7);
  box(row.children[1] as HTMLElement, 'separated', 40, 35);
  for (const [id, left, top] of [['touching',30,23], ['overlap',10,10]] as const) {
   const sibling = document.createElement('span'); box(sibling, id, left, top); row.append(sibling);
  }
  const outside = document.createElement('div'); box(outside, 'outside', 15, 60); document.body.append(outside);
  scrollTo(0, 75);
 });
 await twoFrames();
 const tree = await query('geometry'), generation = tree.reply!.generation;
 const id = (name: string) => tree.nodes.find(node => node.nodeId === name)!.id;
 const select = async (name: string) => {
  await send(page, {type:'select-dom',payload:{generation,domId:id(name)}});
  await expect.poll(async () => (await last(page,'selection'))?.node?.id).toBe(id(name));
 };
 const hover = async (name: string) => {
  await frame().locator('#' + name).dispatchEvent('pointermove', {altKey:true});
  await expect.poll(async () => (await last(page,'spacing-hover'))?.hoveredId).toBe(id(name));
 };
 const measure = async (name: string, requestId: string, current = generation) => {
  await send(page, {type:'query-spacing', payload:{generation:current, requestId, selectedId:id('selected'), hoveredId:id(name)}});
  await expect.poll(async () => (await last(page,'spacing'))?.requestId).toBe(requestId);
  return last(page, 'spacing');
 };
 await select('selected');
 await hover('parent');
 expect(await measure('parent', 'insets')).toMatchObject({status:'exact',measurement:{
  relation:'parent', insets:{top:-7,left:-5,right:90,bottom:57},
  selectedRect:{x:35,y:133,width:35,height:30}, hoveredRect:{x:40,y:140,width:120,height:80},
 }});
 for (const [name, gapX, gapY] of [['separated',10,12], ['touching',0,0], ['overlap',0,0]] as const) {
  await hover(name);
  expect(await measure(name, 'gap-' + name)).toMatchObject({status:'exact',measurement:{relation:'sibling',gapX,gapY}});
 }
 const hovering = await count(page, 'spacing-hover');
 await hover('overlap');
 await enable('duplicate-hover-barrier');
 expect(await count(page, 'spacing-hover')).toBe(hovering);
 await hover('outside');
 expect(await measure('outside', 'unrelated')).toEqual({requestId:'unrelated',generation,status:'unrelated'});
 await frame().locator('#outside').dispatchEvent('keyup', {key:'Alt',altKey:false});
 await expect.poll(() => last(page, 'spacing-hover')).toEqual({generation,hoveredId:null});
 expect(await measure('outside', 'released')).toEqual({requestId:'released',generation,status:'unavailable'});
 await hover('separated');
 await select('touching');
 expect(await last(page, 'spacing-hover')).toEqual({generation,hoveredId:null});
 await select('selected');
 await hover('separated');
 await frame().locator('#separated').evaluate(el => el.remove());
 const stale = await measure('separated', 'old-pair');
 expect(stale).toMatchObject({requestId:'old-pair',status:'stale'});
 expect(stale!.generation).toBeGreaterThan(generation);
 expect(await measure('separated', 'removed-pair', stale!.generation)).toEqual({requestId:'removed-pair',generation:stale!.generation,status:'missing'});
});

it('measures body insets for a direct child', async () => {
 await mount(page, record, true);
 await expect.poll(() => count(page, 'ready')).toBe(1);
 await send(page, {type:'mode', payload:{mode:'inspect'}});
 await frame().locator('body').evaluate(async body => {
  body.style.cssText = 'margin:0;width:200px;height:150px;padding:10px;box-sizing:border-box';
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
 });
 const tree = await query('body-tree');
 const selectedId = tree.nodes.find(node => node.tag === 'div')!.id;
 const generation = tree.reply!.generation;
 await send(page, {type:'select-dom', payload:{generation,domId:selectedId}});
 await expect.poll(async () => (await last(page, 'selection'))?.node?.id).toBe(selectedId);
 await frame().locator('body').dispatchEvent('pointermove', {altKey:true});
 await expect.poll(async () => (await last(page, 'spacing-hover'))?.hoveredId).toEqual(expect.any(String));
 const hover = (await last(page, 'spacing-hover'))!;
 await send(page, {type:'query-spacing', payload:{requestId:'body',generation:hover.generation,selectedId,hoveredId:hover.hoveredId!}});
 await expect.poll(() => last(page, 'spacing')).toMatchObject({status:'exact', measurement:{
  relation:'parent', insets:{top:10,left:10,right:10,bottom:108},
 }});
});

it('clears sibling hover when the selected node is removed without another pointer event', async () => {
 await mount(page, record, true);
 await expect.poll(() => count(page, 'ready')).toBe(1);
 await send(page, {type:'mode', payload:{mode:'inspect'}});
 const tree = await query('removal-tree');
 const [selected, sibling] = tree.nodes.filter(node => node.tag === 'button');
 const siblingId = sibling!.id;
 await send(page, {type:'select-dom', payload:{generation:tree.reply!.generation,domId:selected!.id}});
 await expect.poll(async () => (await last(page, 'selection'))?.node?.id).toBe(selected!.id);
 await frame().locator('button').nth(1).dispatchEvent('pointermove', {altKey:true});
 await expect.poll(async () => (await last(page, 'spacing-hover'))?.hoveredId).toBe(siblingId);
 await frame().locator('button').first().evaluate(el => el.remove());
 await expect.poll(() => last(page, 'spacing-hover')).toMatchObject({hoveredId:null});
});
