import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectedStylePropertySchema, type RenderRecord } from '../../src/contracts/render.js';
import { browserBridge, count, last, mount, send } from './lazy-bridge-fixture.js';
import { renderHarness } from './harness.js';

let h: Awaited<ReturnType<typeof renderHarness>>, browser: Browser, page: Page, record: RenderRecord, bridge: string;
const linkedCss = '.linked#card { --y:7px; --x:12px; padding:var(--y) var(--x); padding-left:4px }';
const fixture = `<!doctype html><link rel="stylesheet" href="./linked.css"><style>
 :root { --card-bg:#123456; --text-muted:#123456; --shadow-lift:0 2px 3px #123456; --alias:var(--shadow-lift); --space:19px }
 :root[data-theme=dark] { --card-bg:#abcdef; --text-muted:#abcdef }
 @layer base, components;
 @layer components { .card { background-color:var(--card-bg); color:var(--card-bg) } }
 @layer base { #card { background-color:var(--text-muted); color:#123456 !important } }
 @media (min-width: 1px) { .card { box-shadow:var(--shadow-lift); gap:var(--space) } }
 @media (max-width: 0px) { #card { box-shadow:none; gap:0 } }
 .card { display:grid; grid-template-columns:40px 1fr; grid-template-rows:20px;
  flex-direction:column; justify-content:end; align-items:center; margin:4px 6px; border-radius:7px; font-size:15px }
 #other { color:var(--hd-semantic-color-text) }
 </style><main id="card" class="card" style="padding:var(--space);color:var(--text-muted)">Card</main>
 <p id="other">Other</p>`;
const target = () => page.frameLocator('iframe').locator('#card');
beforeAll(async () => {
 h = await renderHarness(); browser = await chromium.launch(); bridge = await browserBridge();
 const board = h.topology.artboards.find(({ value }) => value.entrypoint.kind === 'html')!.value;
 await writeFile(path.join(h.root, path.dirname(board.entrypoint.path), 'linked.css'), linkedCss);
 await writeFile(path.join(h.root, board.entrypoint.path), fixture);
 record = await h.renderer.render({ workingCopyId:h.project.workingCopyId, artboardId:board.id, theme:'light' });
 expect(record.status).toBe('ready');
});
afterAll(async () => { await browser?.close(); await h?.close(); });
beforeEach(async () => {
 page = await browser.newPage(); await page.goto(h.controlOrigin); await page.addScriptTag({ content:bridge });
 await page.addInitScript(() => {
  const reads: string[] = [];
  Object.defineProperty(window, 'computedReads', {value:reads});
  const original = getComputedStyle;
  window.getComputedStyle = (...args) => { reads.push(args[0].id); return original(...args); };
 });
 await mount(page, record, true);
 await expect.poll(() => count(page, 'ready')).toBe(1);
 await expect.poll(() => count(page, 'lazy-tree-enabled')).toBe(1);
});
afterEach(async () => { await page?.close(); });

function waitForLayout() {
 // Give layout observers a frame to deliver before sampling the tree generation.
 return target().evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function handles(requestId: string) {
 await waitForLayout();
 await send(page, {type:'query-tree', payload:{requestId}});
 await expect.poll(async () => (await last(page, 'tree'))?.reply?.requestId).toBe(requestId);
 const tree = (await last(page, 'tree'))!;
 return { domId:tree.nodes.find(row => row.tag === 'main')!.id, other:tree.nodes.find(row => row.tag === 'p')!.id, generation:tree.reply!.generation };
}
async function styles(requestId: string, generation: number, domId: string, computedOnly = false) {
 await send(page, {type:'query-node-styles', payload:{requestId, generation, domId, ...(computedOnly ? {computedOnly:true} : {})}});
 await expect.poll(async () => (await last(page, 'node-styles'))?.requestId).toBe(requestId);
 return (await last(page, 'node-styles'))!;
}

it('reads only the requested handle and returns the exact CSSOM fields and active bindings', async () => {
 const {domId, other, generation} = await handles('tree');
 const reads = () => target().evaluate(() => (window as unknown as {computedReads:string[]}).computedReads);
 expect(await reads()).toEqual([]);
 const requests: string[] = [];
 page.on('request', req => requests.push(req.resourceType()));
 await target().evaluate(() => {
  const state = window as unknown as {styleMutations:number};
  state.styleMutations = 0;
  new MutationObserver(records => { state.styleMutations += records.length; }).observe(document, {subtree:true, childList:true, attributes:true, characterData:true});
 });
 const reply = await styles('card', generation, domId);
 expect(reply).toMatchObject({status:'exact', requestId:'card', domId, generation});
 if (reply.status !== 'exact') throw new Error(reply.status);
 expect(await reads()).toEqual(['card']);
 expect(requests).toEqual([]);
 expect(await target().evaluate(() => (window as unknown as {styleMutations:number}).styleMutations)).toBe(0);
 const expected = await target().evaluate((el, props) => {
  const style = getComputedStyle(el);
  return Object.fromEntries(props.map(prop => [prop, style[prop]]));
 }, inspectedStylePropertySchema.options);
 expect(Object.fromEntries(Object.entries(reply.styles).map(([key, info]) => [key, info.computedValue]))).toEqual(expected);
 expect(reply.styles.backgroundColor).toEqual({computedValue:'rgb(18, 52, 86)', isHardcoded:false, bindings:[
  {customProperty:'--card-bg',match:'reference'}, {customProperty:'--text-muted',match:'computed-value'},
 ]});
 expect(reply.styles.color.isHardcoded).toBe(true);
 expect(reply.styles.color.bindings).toEqual(expect.arrayContaining([
  {customProperty:'--card-bg',match:'computed-value'}, {customProperty:'--text-muted',match:'computed-value'},
 ]));
 expect(reply.styles.boxShadow).toMatchObject({isHardcoded:false, bindings:[
  {customProperty:'--shadow-lift', match:'reference'}, {customProperty:'--alias', match:'computed-value'},
 ]});
 for (const prop of ['gap', 'padding'] as const) expect(reply.styles[prop]).toMatchObject({isHardcoded:false, bindings:[{customProperty:'--space', match:'reference'}]});
 expect(reply.styles.fontFamily.isHardcoded).toBeNull();
 const otherReply = await styles('other', generation, other);
 expect(otherReply).toMatchObject({status:'exact', styles:{color:{isHardcoded:false, bindings:expect.arrayContaining([
  {customProperty:'--hd-semantic-color-text', tokenPath:'semantic.color.text', match:'reference'},
 ])}}});
 await target().evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
 const current = await handles('dark-tree');
 expect(await styles('dark', current.generation, domId)).toMatchObject({status:'exact', styles:{
  backgroundColor:{computedValue:'rgb(171, 205, 239)', isHardcoded:false}, color:{computedValue:'rgb(18, 52, 86)', isHardcoded:true, bindings:[]},
 }});
});

it('respects selector specificity, active var fallbacks and unlayered versus important layer order', async () => {
 await target().evaluate(el => {
  const css = document.createElement('style');
  css.textContent = `#card { background-color:var(--missing,var(--text-muted)); box-shadow:0 2px 3px #123456 }
   .card { background-color:var(--card-bg) }
   @layer components { .card { color:var(--text-muted) !important } }`;
  el.before(css);
 });
 const {domId, generation} = await handles('cascade-tree');
 expect(await styles('cascade', generation, domId)).toMatchObject({status:'exact',styles:{
  backgroundColor:{isHardcoded:false, bindings:[{customProperty:'--text-muted', match:'reference'}, {customProperty:'--card-bg', match:'computed-value'}]},
  boxShadow:{isHardcoded:true, bindings:expect.arrayContaining([{customProperty:'--shadow-lift', match:'computed-value'}])},
  color:{isHardcoded:true},
 }});
});

it('keeps CSSOM values and equal-value candidates when stylesheet rules throw SecurityError', async () => {
 await target().evaluate(() => {
  Object.defineProperty(document.styleSheets[0], 'cssRules', { get() { throw new DOMException('Opaque stylesheet', 'SecurityError'); } });
 });
 const {domId, generation} = await handles('opaque-tree');
 expect(await styles('opaque', generation, domId)).toMatchObject({status:'exact', styles:{
  backgroundColor:{computedValue:'rgb(18, 52, 86)', isHardcoded:null, bindings:expect.arrayContaining([
   {customProperty:'--card-bg', match:'computed-value'}, {customProperty:'--text-muted', match:'computed-value'},
  ])},
 }});
});

it('rejects stale and removed handles with the current generation', async () => {
 const {domId, other, generation} = await handles('before');
 await page.frameLocator('iframe').locator('#other').evaluate(el => el.remove());
 await waitForLayout();
 const stale = await styles('old', generation, domId);
 expect(stale).toEqual({status:'stale', requestId:'old', generation:expect.any(Number)});
 expect(stale.generation).toBeGreaterThan(generation);
 expect(await styles('removed', stale.generation, other)).toEqual({status:'missing', requestId:'removed', generation:stale.generation});
});

it.each(['computed value', 'custom property name', 'binding count'])('reports unavailable for an oversized %s', async limit => {
 await target().evaluate((el, limit) => {
  const style = (el as HTMLElement).style;
  if (limit === 'computed value') style.fontFamily = 'x'.repeat(4097);
  else if (limit === 'custom property name') {
   const name = '--' + 'x'.repeat(255);
   style.setProperty(name, '23px'); style.margin = 'var(' + name + ')';
  } else for (let i = 0; i < 17; i++) style.setProperty('--alias-' + i, '19px');
 }, limit);
 const {domId, generation} = await handles('bounds');
 expect(await styles('large', generation, domId)).toEqual({status:'unavailable', requestId:'large', generation});
 if (limit === 'computed value') {
  expect(await styles('computed', generation, domId, true)).toEqual({status:'unavailable', requestId:'computed', generation});
  return;
 }
 const computed = await styles('computed', generation, domId, true);
 expect(computed).toMatchObject({
  status:'exact',
  styles:{padding:{computedValue:'19px', bindings:[], isHardcoded:null}},
 });
});

it('accepts field bounds inclusively and preserves a provable important inline declaration over opaque CSS', async () => {
 const longest = '--' + 'x'.repeat(254);
 await target().evaluate((el, name) => {
  const style = (el as HTMLElement).style;
  style.fontFamily = 'x'.repeat(4096);
  style.setProperty(name, '23px');
  for (let i = 1; i < 16; i++) style.setProperty('--same-' + i, '23px');
  style.setProperty('margin', 'var(' + name + ', var(--space))', 'important');
  Object.defineProperty(document.styleSheets[0], 'cssRules', { get() { throw new DOMException('', 'SecurityError'); } });
 }, longest);
 const {domId, generation} = await handles('limit');
 const reply = await styles('fits', generation, domId);
 if (reply.status !== 'exact') throw new Error(reply.status);
 expect(reply.styles.fontFamily.computedValue).toHaveLength(4096);
 expect(reply.styles.margin.isHardcoded).toBe(false);
 expect(reply.styles.margin.bindings).toHaveLength(16);
 expect(reply.styles.margin.bindings[0]).toEqual({customProperty:longest, match:'reference'});
});

it('matches compiled sRGB tokens and named colors to their equivalent authored hex literals', async () => {
 await target().evaluate(el => {
  const style = (el as HTMLElement).style;
  style.setProperty('background-color', '#f7f5f1'); style.setProperty('color', '#663399', 'important');
  style.setProperty('--named', 'rebeccapurple');
 });
 const {domId, generation} = await handles('literal-tree');
 expect(await styles('literals', generation, domId)).toMatchObject({status:'exact', styles:{
  backgroundColor:{isHardcoded:true, bindings:expect.arrayContaining([
   {customProperty:'--hd-semantic-color-card-background', tokenPath:'semantic.color.cardBackground', match:'computed-value'},
  ])},
  color:{isHardcoded:true, bindings:expect.arrayContaining([{customProperty:'--named', match:'computed-value'}])},
 }});
});

async function inspectCard(id = 'card') {
 const {domId, generation} = await handles(id + '-tree');
 const reply = await styles(id + '-styles', generation, domId);
 if (reply.status !== 'exact') throw new Error(reply.status);
 return reply.styles;
}

async function addCss(text: string) {
 await target().evaluate((el, text) => {
  const sheet = document.createElement('style');
  sheet.textContent = text; document.head.append(sheet);
  el.removeAttribute('style');
 }, text);
}

it.each(['2', '16'])('rejects invalid computed-value token pasting with --n: %s', async number => {
 await addCss(`body { font-size:16px } #card { --n:${number}; font-size:var(--n)px }`);
 const info = (await inspectCard()).fontSize;
 expect(info).toMatchObject({computedValue:'16px', isHardcoded:null});
 expect(info.bindings.filter(b => b.match === 'reference')).toEqual([]);
});

it('projects a font shorthand token onto all four inspected font longhands', async () => {
 await addCss('#card { --font:600 18px/1.5 "Card Font", serif; font:var(--font) }');
 const info = await inspectCard();
 for (const [key, computedValue] of Object.entries({
  fontFamily:'"Card Font", serif', fontSize:'18px', fontWeight:'600', lineHeight:'27px',
 }) as [keyof typeof info, string][]) {
  expect(info[key]).toMatchObject({computedValue, isHardcoded:false});
  expect(info[key].bindings.filter(b => b.match === 'reference')).toEqual([{customProperty:'--font', match:'reference'}]);
 }
});

it.each(['same rule', 'separate rule', 'inline', 'CSSStyleDeclaration', 'setProperty', 'replaceSync', 'insertRule'])('composes a shorthand and a winning longhand in the %s', async location => {
 const shorthand = '--x:12px; --y:7px; --space-1:4px; padding:var(--y) var(--x);';
 const override = 'padding-left:var(--space-1);';
 const rule = '#card { ' + shorthand + override + ' }';
 const css = location === 'separate rule' ? '#card {' + shorthand + '} #card {' + override + '}' : rule;
 await addCss(['same rule','separate rule'].includes(location) ? css : '');
 if (location === 'inline') await target().evaluate((el, text) => el.setAttribute('style', text), shorthand + 'padding-left:4px');
 if (location === 'CSSStyleDeclaration') await target().evaluate((el, text) => { (el as HTMLElement).style.cssText = text; }, shorthand + override);
 if (location === 'setProperty') await target().evaluate(el => {
  const style = (el as HTMLElement).style;
  style.cssText = '--x:12px; --y:7px; --space-1:4px';
  style.setProperty('padding', 'var(--y) var(--x)');
  style.setProperty('padding-left', 'var(--space-1)');
 });
 if (location === 'replaceSync' || location === 'insertRule') {
  await target().evaluate((_el, {location,text}) => {
   const sheet = new CSSStyleSheet();
   if (location === 'replaceSync') sheet.replaceSync(text); else sheet.insertRule(text);
   document.adoptedStyleSheets.push(sheet);
  }, {location, text:rule});
 }
 const {padding} = await inspectCard();
 expect(padding.computedValue).toBe('7px 12px 7px 4px');
 expect(padding.isHardcoded).toBe(false);
 expect(padding.bindings.filter(b => b.match === 'reference').map(b => b.customProperty).sort())
  .toEqual(location === 'inline' ? ['--x','--y'] : ['--space-1','--x','--y']);
});

it('recovers token references from a same-origin linked stylesheet with a side override', async () => {
 const href = await target().evaluate(el => {
  el.removeAttribute('style');
  el.classList.add('linked');
  return document.querySelector<HTMLLinkElement>('link[href="./linked.css"]')?.sheet?.href;
 });
 expect(href).toBe(new URL('./linked.css', record.previewUrl).href);
 expect(await (await page.request.get(href!)).text()).toBe(linkedCss);
 const {padding} = await inspectCard();
 expect(padding).toMatchObject({computedValue:'7px 12px 7px 4px', isHardcoded:false});
 expect(padding.bindings.filter(b => b.match === 'reference').map(b => b.customProperty).sort()).toEqual(['--x','--y']);
});

it.each([
 ['rule', 'padding'], ['rule', 'cssText'], ['inline', 'padding'], ['inline', 'cssText'],
])('tracks a replaced shorthand after assignment through %s.style.%s', async (location, property) => {
 const declarations = '--old:11px; --new:11px; padding:var(--old); padding-left:4px';
 await addCss(location === 'rule' ? '#card {' + declarations + '}' : '');
 if (location === 'inline') await target().evaluate((el, text) => el.setAttribute('style', text), declarations);
 const references = async (id: string, value: string) => {
  const {padding} = await inspectCard(id);
  expect(padding).toMatchObject({computedValue:value, isHardcoded:false});
  return padding.bindings.filter(b => b.match === 'reference').map(b => b.customProperty);
 };
 expect(await references('before', '11px 11px 11px 4px')).toEqual(['--old']);
 await target().evaluate((el, {location, property}) => {
  const style = location === 'inline' ? (el as HTMLElement).style :
   (document.styleSheets[document.styleSheets.length - 1]!.cssRules[0] as CSSStyleRule).style;
  if (property === 'cssText') style.cssText = '--old:11px; --new:11px; padding:var(--new)';
  else style.padding = 'var(--new)';
  style.paddingLeft = '4px';
 }, {location, property});
 expect(await references('after', '11px 11px 11px 4px')).toEqual(['--new']);
 await target().evaluate(el => (el as HTMLElement).style.setProperty('--new', '17px'));
 expect(await references('changed', '17px 17px 17px 4px')).toEqual(['--new']);
});

it.each(['setAttribute', 'STYLE', 'setAttributeNS', 'setAttributeNode', 'setNamedItemNS', 'Attr.value'])(
 'preserves the replacement token after %s and a CSSOM longhand edit', async method => {
  await addCss(':root { --old:11px; --new:11px; --left:4px }');
  await target().evaluate((el, method) => {
   const style = (el as HTMLElement).style;
   style.padding = 'var(--old)';
   const replacement = 'padding: var(--new)';
   if (method === 'setAttributeNS') el.setAttributeNS(null, 'style', replacement);
   else if (method === 'setAttributeNode' || method === 'setNamedItemNS') {
    const attr = document.createAttribute('style');
    attr.value = replacement;
    if (method === 'setNamedItemNS') el.attributes.setNamedItemNS(attr);
    else el.setAttributeNode(attr);
   } else if (method === 'Attr.value') el.getAttributeNode('style')!.value = replacement;
   else el.setAttribute(method === 'STYLE' ? 'STYLE' : 'style', replacement);
   style.paddingLeft = 'var(--left)';
  }, method);
  const references = [{customProperty:'--new', match:'reference'}, {customProperty:'--left', match:'reference'}];
  const {padding} = await inspectCard();
  expect(padding.computedValue).toBe('11px 11px 11px 4px');
  expect(padding.bindings.filter(binding => binding.match === 'reference')).toEqual(references);
  await target().evaluate(() => document.documentElement.style.setProperty('--new', '17px'));
  const changed = (await inspectCard('changed')).padding;
  expect(changed.computedValue).toBe('17px 17px 17px 4px');
  expect(changed.bindings.filter(binding => binding.match === 'reference')).toEqual(references);
 });

it('recovers each surviving side from a replacement block with an existing longhand override', async () => {
 await addCss(':root { --old:11px; --top:11px; --right:11px; --bottom:11px }');
 await target().evaluate(el => {
  const style = (el as HTMLElement).style;
  style.cssText = 'padding:var(--old); padding-left:4px';
  el.setAttribute('style', 'padding:var(--top) var(--right) var(--bottom); padding-left:4px');
  style.paddingLeft = '8px';
 });
 const {padding} = await inspectCard();
 expect(padding.computedValue).toBe('11px 11px 11px 8px');
 expect(padding.bindings.filter(binding => binding.match === 'reference').map(binding => binding.customProperty))
  .toEqual(['--top', '--right', '--bottom']);
});

it.each(['removeAttribute', 'removeAttributeNS', 'removeAttributeNode', 'removeNamedItem', 'toggleAttribute'])(
 'discards the old inline token after %s and a CSSOM longhand edit', async method => {
  await addCss('#card { --old:11px; --fallback:11px; padding:var(--fallback) }');
  await target().evaluate(el => { (el as HTMLElement).style.padding = 'var(--old)'; });
  expect(await target().getAttribute('style')).toContain('var(--old)');
  await target().evaluate((el, method) => {
   const style = (el as HTMLElement).style;
   if (method === 'removeAttributeNS') el.removeAttributeNS(null, 'style');
   else if (method === 'removeAttributeNode') el.removeAttributeNode(el.getAttributeNode('style')!);
   else if (method === 'removeNamedItem') el.attributes.removeNamedItem('style');
   else if (method === 'toggleAttribute') el.toggleAttribute('style', false);
   else el.removeAttribute('style');
   style.paddingLeft = '4px';
  }, method);
  const {padding} = await inspectCard();
  expect(padding.computedValue).toBe('11px 11px 11px 4px');
  expect(padding.bindings.filter(binding => binding.match === 'reference')).toEqual([{customProperty:'--fallback', match:'reference'}]);
 });

it.each(['125%/150%', '125% / 150%'])('projects percentage size and line-height from font: 600 %s serif', async sizes => {
 await addCss('body { font-size:16px } #card { --font:600 ' + sizes + ' serif; font:var(--font) }');
 const info = await inspectCard();
 for (const [key, computedValue] of Object.entries({
  fontWeight:'600', fontSize:'20px', lineHeight:'30px', fontFamily:'serif',
 }) as [keyof typeof info,string][]) {
  expect(info[key]).toMatchObject({computedValue, isHardcoded:false});
  expect(info[key].bindings.filter(b => b.match === 'reference')).toEqual([{customProperty:'--font', match:'reference'}]);
 }
});

it('keeps separate font tokens on their own sides of an unspaced slash', async () => {
 await addCss('body { font-size:16px } #card { --size:125%; --leading:150%; font:600 var(--size)/var(--leading) serif }');
 const {fontWeight, fontSize, lineHeight, fontFamily} = await inspectCard();
 expect(fontSize.bindings.filter(b => b.match === 'reference')).toEqual([{customProperty:'--size', match:'reference'}]);
 expect(lineHeight.bindings.filter(b => b.match === 'reference')).toEqual([{customProperty:'--leading', match:'reference'}]);
 expect(fontWeight.isHardcoded).toBe(true);
 expect(fontFamily.isHardcoded).toBe(true);
});

it('resolves CSS math length candidates in the selected element’s font context', async () => {
 await addCss(`:root { font-size:16px } #card { font-size:8px; line-height:8px; padding:16px;
  --space-calc:calc(1rem + 0px); --local-calc:min(2lh, 24px); --different:calc(1em + 0px);
  --mixed:calc(10% + 1em); margin:var(--mixed) }`);
 const {padding, margin} = await inspectCard();
 expect(margin.bindings).toContainEqual({customProperty:'--mixed', match:'reference'});
 expect(await target().evaluate(el => ({css:el.getAttribute('style'), animations:el.getAnimations().length}))).toEqual({css:null, animations:0});
 expect(padding).toMatchObject({computedValue:'16px', isHardcoded:true});
 expect(padding.bindings).toEqual(expect.arrayContaining([
  {customProperty:'--space-calc', match:'computed-value'}, {customProperty:'--local-calc', match:'computed-value'},
 ]));
 expect(padding.bindings.map(b => b.customProperty)).not.toContain('--different');
});

it('omits references whose only longhand was overridden, including equal-valued sides', async () => {
 await addCss(`#card { --a:11px; --b:11px; margin:var(--a) 2px 3px var(--b);
  border-radius:var(--a) 2px 3px var(--b); gap:var(--a) var(--b) }
  #card { margin-left:4px; border-bottom-left-radius:4px; column-gap:4px }`);
 const info = await inspectCard();
 for (const key of ['margin', 'borderRadius', 'gap'] as const) {
  expect(info[key].bindings).toEqual([{customProperty:'--a', match:'reference'}]);
 }
});

it.each([
 [':is(#elsewhere, .card)', '.card'],
 ['.card:not(:is(#elsewhere, .absent))', '.card.card'],
 ['.card:has(+ :is(#elsewhere, p))', '.card.card'],
 ['.card', ':where(#card):where(.card)'],
 ['.card.card', ':is(:where(#card), .card)'],
 [':is(:nth-child(1 of #elsewhere, .card))', '.card.card'],
])('uses Selectors Level 4 specificity for %s versus %s', async (winner, loser) => {
 await addCss(`${winner} { background-color:var(--text-muted) } ${loser} { background-color:var(--card-bg) }`);
 expect((await inspectCard()).backgroundColor.bindings).toEqual([
  {customProperty:'--text-muted', match:'reference'}, {customProperty:'--card-bg', match:'computed-value'},
 ]);
});

it.each([16, 20])('compares rem and em spacing tokens in the target font context at a %spx root', async root => {
 await addCss(`:root {font-size:${root}px} #card {font-size:8px; --root:1rem; --local:2em; padding:16px; margin:var(--root)}`);
 const {padding, margin} = await inspectCard();
 expect(padding.isHardcoded).toBe(true);
 expect(padding.bindings.filter(b => ['--local','--root'].includes(b.customProperty)).map(b => [b.customProperty, b.match]).sort()).toEqual(
  (root === 16 ? ['--local','--root'] : ['--local']).map(token => [token,'computed-value']));
 expect(margin).toMatchObject({computedValue:root + 'px', isHardcoded:false,
  bindings:expect.arrayContaining([{customProperty:'--root',match:'reference'}])});
});

it('checks the rendered color before attributing a valid substitution in forced colors', async () => {
 await page.emulateMedia({forcedColors:'active'});
 await addCss('#card { background-color:var(--card-bg) }');
 const {backgroundColor} = await inspectCard();
 expect(backgroundColor.computedValue).not.toBe('rgb(18, 52, 86)');
 expect(backgroundColor.isHardcoded).toBeNull();
 expect(backgroundColor.bindings).not.toContainEqual(expect.objectContaining({customProperty:'--card-bg'}));
});

it('keeps font references on the longhands that survive a font-style or font-weight override', async () => {
 await addCss(`#card { --font:italic 600 13px/1.5 serif; font:var(--font); font-weight:400; font-style:normal }`);
 const info = await inspectCard();
 for (const prop of ['fontFamily','fontSize','lineHeight'] as const) {
  expect(info[prop].bindings).toContainEqual({customProperty:'--font',match:'reference'});
 }
 expect(info.fontWeight).toMatchObject({computedValue:'400', isHardcoded:true});
 expect(info.fontWeight.bindings.filter(b => b.match === 'reference')).toEqual([]);
});
