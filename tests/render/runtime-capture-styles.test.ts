import { chromium, type Browser, type Page } from 'playwright';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { expectCapturedPixels, installCapture } from './preview-capture-test-page.js';

let browser: Browser;
let page: Page;

beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 2 });
});
afterEach(async () => { await page?.close(); });

test('preserves the open state of the outer popover around a nested top-layer popover', async () => {
  await page.setContent(`
    <style>
      [popover] { position: fixed; inset: auto; margin: 0; padding: 0; border: 0; }
      #outer { left: 0; top: 0; width: 40px; height: 24px; }
      #inner { left: 80px; top: 0; }
      progress { display: block; appearance: none; width: 100px; height: 12px; }
      progress::-webkit-progress-value { background: rgb(34 103 175); }
      @scope (#outer) {
        :scope:popover-open #inner progress::-webkit-progress-value { background: rgb(165 92 68); }
      }
    </style>
    <section id="outer" popover="manual">
      <section id="inner" popover="manual"><progress value="0.5"></progress></section>
    </section>`);
  await page.evaluate(() => {
    for (const popover of document.querySelectorAll<HTMLElement>('[popover]')) popover.showPopover();
  });
  await expect(page.locator(':popover-open').count()).resolves.toBe(2);
  await installCapture(page);
  await expectCapturedPixels(page, [{ x: 92, y: 6, rgb: [165, 92, 68] }]);
});

test('resolves nesting selectors in scope starts and limits inside a style rule and another scope', async () => {
  const progress = '<progress value="0.5"></progress>';
  await page.setContent(`
    <style>
      body { margin: 0; }
      progress { display: block; appearance: none; width: 100px; height: 12px; }
      progress::-webkit-progress-value { background: rgb(34 103 175); }
      #style-parent {
        @scope (& > .inner) to (& > .stop) {
          & progress::-webkit-progress-value { background: rgb(165 92 68); }
        }
      }
      @scope (#scope-parent) {
        @scope (& > .inner) to (& > .stop) {
          :scope progress::-webkit-progress-value { background: rgb(129 127 124); }
        }
      }
    </style>
    <div id="style-parent"><div class="inner">${progress}<div class="stop">${progress}</div></div></div>
    <div id="scope-parent">
      <div class="inner">${progress}<div class="stop">${progress}</div></div>
      <div><div class="inner">${progress}</div></div>
    </div>`);
  await installCapture(page);
  await expectCapturedPixels(page, [
    { x: 12, y: 6, rgb: [165, 92, 68] },
    { x: 12, y: 18, rgb: [34, 103, 175] },
    { x: 12, y: 30, rgb: [129, 127, 124] },
    { x: 12, y: 42, rgb: [34, 103, 175] },
    { x: 12, y: 54, rgb: [34, 103, 175] },
  ]);
});

test('uses each var consumer stylesheet base and keeps nested fallbacks and pseudo overrides', async () => {
  const tileColors = new Map([
    ['/strong/tile.png', [165, 92, 68]], ['/weak/tile.png', [34, 103, 175]],
    ['/strong/fallback.png', [129, 127, 124]], ['/override.png', [73, 121, 69]],
  ]);
  await page.route('http://preview.example.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const color = tileColors.get(path);
    if (color) {
      const body = await sharp({ create: { width: 8, height: 8, channels: 3, background: `rgb(${color.join(' ')})` } }).png().toBuffer();
      return route.fulfill({ contentType: 'image/png', body });
    }
    if (path.endsWith('/style.css')) {
      const body = path.startsWith('/strong/')
        ? '#panel progress::-webkit-progress-value { background-image: var(--img, var(--fallback, url("./fallback.png"))); } #panel .override::-webkit-progress-value { --img: url("/override.png"); }'
        : 'progress::-webkit-progress-value { background-image: var(--img, none); }';
      return route.fulfill({ contentType: 'text/css', body });
    }
    return route.fulfill({ contentType: 'text/html', body: `
      <link rel="stylesheet" href="/strong/style.css"><link rel="stylesheet" href="/weak/style.css">
      <style>body { margin: 0; } progress { display: block; appearance: none; width: 100px; height: 12px; }</style>
      <div id="panel">
        <progress value="0.5" style="--img:url(./tile.png)"></progress>
        <progress value="0.5"></progress>
        <progress class="override" value="0.5" style="--img:url(./tile.png)"></progress>
      </div>
      <progress value="0.5" style="--img:url(./tile.png)"></progress>` });
  });
  await page.goto('http://preview.example.test/frame');
  await installCapture(page);
  await expectCapturedPixels(page, [
    { x: 12, y: 6, rgb: [165, 92, 68] },
    { x: 12, y: 18, rgb: [129, 127, 124] },
    { x: 12, y: 30, rgb: [73, 121, 69] },
    { x: 12, y: 42, rgb: [34, 103, 175] },
  ]);
});

test('retains a single-quoted inline SVG URL containing double quotes', async () => {
  const image = `url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="rgb(165,92,68)"/></svg>')`;
  await page.setContent(`
    <style>
      body { margin: 0; }
      div, progress { display: block; appearance: none; width: 100px; height: 12px; }
      div { background-image: ${image}; }
      progress { --tile: ${image}; }
      progress::-webkit-progress-value { background-image: var(--tile); }
    </style>
    <div></div><progress value="0.5"></progress>`);
  await installCapture(page);
  await expectCapturedPixels(page, [{ x: 12, y: 6, rgb: [165, 92, 68] }, { x: 12, y: 18, rgb: [165, 92, 68] }]);
});

test('serializes native progress scope, container, property and layer rules', async () => {
  await page.setContent(`<style>
    @property --fill { syntax: "<color>"; inherits: false; initial-value: #a55c44; }
    @layer fallback, quota;
    @layer quota {
      @media (min-width: 600px) { @supports (display: grid) {
        @container quota (inline-size > 200px) {
          @scope (.scope) to (.exclude) {
            :scope progress::-webkit-progress-value { background: var(--fill); }
          }
        }
      }}
    }
    @media (min-width: 900px) { progress::-webkit-progress-bar { background: green } }
    @supports (display: nonexistent) { progress::-webkit-progress-bar { background: green } }
  </style><div class="scope"><progress value="0.25"></progress><div class="exclude"></div></div>`);
  await installCapture(page);
  const css = await page.evaluate<string>('stylesheet()');
  expect(css).toContain('@property --fill { syntax: "<color>"; inherits: false; initial-value: #a55c44; }');
  expect(css).toContain('@layer fallback, quota;');
  expect(css).toContain('@layer quota');
  expect(css).toContain('@container quota (inline-size > 200px)');
  expect(css).toContain('@scope (:where([data-helpra-snapshot-scope="0"])) to (:scope:where([data-helpra-snapshot-scope="0"]) :where([data-helpra-snapshot-scope="1"]))');
  expect(css).toContain(':is(*, :scope progress)::-webkit-progress-value{background: var(--fill);');
  expect(css).not.toContain('green');
});

test('keeps an inline scope root and the properties used by a compound container style query', async () => {
  await page.setContent(`
    <style>
      body { margin: 0 }
      progress { display: block; appearance: none; width: 100px; height: 12px; }
      progress::-webkit-progress-value { background: rgb(34 103 175); }
    </style>
    <div style="--intent: quota; --state: ready">
      <div>
        <style>
          @scope {
            @container style(--intent: quota) and style(--state: ready) {
              progress::-webkit-progress-value { background: rgb(165 92 68); }
            }
          }
        </style>
        <progress value="0.5"></progress>
      </div>
      <progress value="0.5"></progress>
    </div>`);
  await page.evaluate(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('@scope { progress::-webkit-progress-value { background: green !important } }');
    document.adoptedStyleSheets = [sheet];
  });
  await installCapture(page);
  const read = async (png: Buffer) => {
    const pixels = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return [12, 36].map(y => [...pixels.data.subarray((y * pixels.info.width + 24) * 3, (y * pixels.info.width + 25) * 3)]);
  };
  const live = await read(await page.screenshot());
  expect(live).toEqual([[165, 92, 68], [34, 103, 175]]);
  expect(await read(Buffer.from(await page.evaluate<number[]>('png()')))).toEqual(live);
});

test('keeps sibling scope roots and limits when an open popover moves to the snapshot top layer', async () => {
  await page.setContent(`
    <style>
      #panel { position: fixed; inset: auto; top: 0; left: 0; padding: 0; margin: 0; border: 0; }
      progress { display: block; appearance: none; width: 100px; height: 12px; }
      progress::-webkit-progress-value { background: rgb(34 103 175); }
      @scope (#trigger + #panel) to (:scope > .boundary) {
        :scope progress::-webkit-progress-value { background: rgb(165 92 68); }
      }
    </style>
    <button id="trigger" popovertarget="panel">Open</button><section id="panel" popover>
      <progress value="0.5"></progress>
      <div class="boundary"><progress value="0.5"></progress></div>
    </section>`);
  await page.locator('#trigger').click();
  await installCapture(page);
  const colors = async (png: Buffer) => {
    const pixels = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return [12, 36].map(y => {
      const offset = (y * pixels.info.width + 24) * 3;
      return [...pixels.data.subarray(offset, offset + 3)];
    });
  };
  const live = await colors(await page.screenshot());
  expect(live).toEqual([[165, 92, 68], [34, 103, 175]]);
  expect(await colors(Buffer.from(await page.evaluate<number[]>('png()')))).toEqual(live);
});

test('follows verified opaque CSS imports in cascade order with local bases and checks conditions', async () => {
  await page.route('http://preview.example.test/**', route => route.fulfill(
    route.request().url().endsWith('/frame')
      ? { contentType: 'text/html', body: '<link rel="stylesheet" href="/view/order.css"><link rel="stylesheet" href="/view/root.css"><progress value="0.25"></progress>' }
      : { contentType: 'text/css', body: '' },
  ));
  await page.goto('http://preview.example.test/view/frame');
  await installCapture(page);
  await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      Object.defineProperty(sheet, 'cssRules', { get() { throw new DOMException('Opaque style', 'SecurityError'); } });
    }
  });
  const css = await page.evaluate<string>(`stylesheet(${JSON.stringify({
    '/view/order.css': '@layer first, second;',
    '/view/root.css': `
      @import "sub/import.css" layer(first) supports(display: grid) screen and (min-width: 500px);
      @import "scope.css" layer(second);
      @import "unavailable.css" supports(display: nonexistent);
      @import "unavailable.css" print;
      @import "unavailable.css" screen and (min-width: 1000px);
      @import "../outside.css";
      @import "https://foreign.example.test/view/scope.css";
    `,
    '/view/sub/import.css': `
      @import "../root.css";
      @font-face { font-family: fixture; src: url("./serif.woff2"); }
      progress::-webkit-progress-value { background: red; }
    `,
    '/view/scope.css': 'progress::-webkit-progress-value { background: blue; }',
    '/view/unavailable.css': 'progress::-webkit-progress-value { background: green; }',
  })})`);
  expect(css).toMatch(/^@layer first, second;/);
  expect(css).toContain('@layer first{');
  expect(css).toContain('@layer second{');
  expect(css).toContain('http://preview.example.test/view/sub/import.css font-family: fixture; src: url("./serif.woff2")');
  expect(css.indexOf('background: red')).toBeLessThan(css.indexOf('background: blue'));
  expect(css.match(/background: blue/g)).toHaveLength(1);
  expect(css.match(/background: red/g)).toHaveLength(1);
  expect(css).not.toContain('background: green');
});

test('bounds UTF-8 input and charges repeated opaque imports against the expansion budget', async () => {
  await page.route('http://preview.example.test/**', route => route.fulfill(
    route.request().url().endsWith('/frame')
      ? { contentType: 'text/html', body: '<link rel="stylesheet" href="./root.css"><progress value="0.25"></progress>' }
      : { contentType: 'text/css', body: '' },
  ));
  await page.goto('http://preview.example.test/frame');
  await installCapture(page);
  await page.evaluate(() => {
    const sheet = document.styleSheets[0];
    if (!sheet) throw new Error('Missing opaque stylesheet');
    Object.defineProperty(sheet, 'cssRules', { get() { throw new DOMException('Opaque style', 'SecurityError'); } });
  });

  const importer = '@import "./oversized.css"; @import "./quota.css" layer(first); @import "./quota.css" layer(second);';
  const quota = 'progress::-webkit-progress-value { background: red; }';
  const fileBytes = Buffer.byteLength(importer);
  const totalBytes = fileBytes + Buffer.byteLength(quota);
  const oversized = '/*' + 'é'.repeat(40) + '*/ progress::-webkit-progress-bar { color: blue; }';
  expect(oversized.length).toBeLessThan(fileBytes);
  expect(Buffer.byteLength(oversized)).toBeGreaterThan(fileBytes);
  const css = await page.evaluate<string>(`stylesheet(${JSON.stringify({
    '/root.css': importer, '/quota.css': quota, '/oversized.css': oversized,
  })}, ${JSON.stringify({ fileBytes, totalBytes })})`);
  expect(css).toContain('@layer first{');
  expect(css.match(/background: red/g)).toHaveLength(1);
  expect(css).not.toContain('color: blue');
});

test('includes the Firefox progress fill selector exposed by browser CSSOM', async () => {
  await page.setContent('<style>progress { background: blue; }</style><progress value="0.25"></progress>');
  await installCapture(page);
  await page.evaluate(() => {
    const rule = document.styleSheets[0]?.cssRules[0];
    // Chromium drops unsupported authored selectors. Supply the selector that Firefox exposes.
    if (!rule) throw new Error('Missing progress selector fixture');
    Object.defineProperty(rule, 'selectorText', { value: 'progress::-moz-progress-bar' });
  });
  expect(await page.evaluate<string>('stylesheet()')).toContain('::-moz-progress-bar{background: blue;');
});

test('XML serialization preserves style closing sequences as text', async () => {
  await page.setContent('<p>Capture text</p>');
  await installCapture(page);
  const markup = await page.evaluate<string>(`(async () => {
    const style = new CSSStyleSheet();
    style.insertRule('p::after { content: "</style>]]><script>ignored</script>"; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, style];
    let markup = '';
    const serialize = XMLSerializer.prototype.serializeToString;
    XMLSerializer.prototype.serializeToString = function(node) {
      markup = serialize.call(this, node);
      return markup;
    };
    try { await png(); } finally { XMLSerializer.prototype.serializeToString = serialize; }
    return markup;
  })()`);
  expect(markup).toContain('&lt;/style&gt;]]&gt;&lt;script&gt;ignored&lt;/script&gt;');
  const result = await page.evaluate(xml => {
    const document = new DOMParser().parseFromString(xml, 'image/svg+xml');
    return {
      valid: !document.querySelector('parsererror'), script: document.querySelector('script') !== null,
      css: document.querySelector('style')?.textContent,
    };
  }, markup);
  expect(result).toMatchObject({ valid: true, script: false });
  expect(result.css).toContain('</style>]]><script>ignored</script>');
});

test.each([
  { name: 'an inline-flex badge', markup: '<span id="label" style="display:inline-flex">👀 1</span>', size: 'auto' },
  { name: 'a native button', markup: '<button id="label">👀 1</button>', size: 'auto' },
  { name: 'a fit-content badge', markup: '<div id="label" style="inline-size:fit-content"><span>👀 1</span></div>', size: 'fit-content' },
  { name: 'a max-content badge', markup: '<div id="label" style="width:max-content">👀 1</div>', size: 'max-content' },
  { name: 'an intrinsic flex label', markup: '<div class="row"><span id="label"><strong>👀 1</strong></span></div>', size: 'auto' },
  { name: 'a badge with raised inline text', markup: '<span id="label" style="display:inline-block"><sup style="vertical-align:14px">★</sup><span>👀 1</span></span>', size: 'auto' },
  { name: 'separate flex text flows', markup: '<span id="label" style="display:inline-flex;align-items:start"><span style="margin-top:18px">★</span><span>👀 1</span></span>', size: 'auto' },
  { name: 'a vertical badge', markup: '<span id="label" style="display:inline-block;writing-mode:vertical-rl">👀 1</span>', size: 'auto' },
  { name: 'a fixed button', markup: '<button id="label" style="width:120px">👀 1</button>' },
  { name: 'a percentage width', markup: '<button id="label" style="width:50%">👀 1</button>' },
  { name: 'a fixed logical size', markup: '<button id="label" style="display:inline-flex;inline-size:5em">👀 1</button>' },
  { name: 'a growing flex button', markup: '<div class="row"><button id="label" style="flex:1">👀 1</button></div>' },
  { name: 'a fixed flex basis', markup: '<div class="row"><button id="label" style="flex-basis:120px">👀 1</button></div>' },
  { name: 'a percentage gap', markup: '<span id="label" style="display:inline-flex;gap:50%"><span>★</span><span>👀 1</span></span>' },
  { name: 'a constrained flexible child', markup: '<span id="label" style="display:inline-flex;max-width:65px"><span style="width:90px;min-width:0;height:10px"></span>👀 1</span>' },
  { name: 'a shrunk auto-sized icon wrapper', markup: '<span id="label" style="display:inline-flex;max-width:48px;white-space:nowrap"><span style="min-width:0"><svg width="24" height="16"></svg></span>👀 1</span>' },
  { name: 'an icon wrapper with noncollapsing space', markup: '<span id="label" style="display:inline-flex;max-width:54px;white-space:nowrap"><span style="min-width:0"><svg width="24" height="16"></svg>&nbsp;</span><span style="min-width:30px;flex:none">1</span></span>' },
  { name: 'an in-flow pseudo-element', markup: '<style>#label::after{content:"!";margin-inline-start:12px}</style><span id="label" style="display:inline-flex">👀 1</span>' },
  { name: 'a boxless wrapper with in-flow generated content', markup: '<style>#boxless::after{content:"!"}</style><span id="label" style="display:inline-flex"><span id="boxless" style="display:contents">👀 1</span></span>' },
  { name: 'an inline child with percentage padding', markup: '<span id="label" style="display:inline-block"><span style="padding-inline:30%">👀 1</span></span>' },
  { name: 'a stretched flex button', markup: '<div class="column"><button id="label">👀 1</button></div>' },
  { name: 'a stretched grid button', markup: '<div class="grid"><button id="label">👀 1</button></div>' },
  { name: 'a max-width wrapped button', markup: '<button id="label" style="max-width:40px">👀 1</button>', wrapped: true },
  { name: 'a parent-constrained inline-flex badge', markup: '<div style="width:40px"><span id="label" style="display:inline-flex">👀 1</span></div>', wrapped: true },
  { name: 'an explicit line break', markup: '<button id="label">👀<br>1</button>', wrapped: true },
])('bakes $name at its authored or live inline size', async ({ markup, size, wrapped }) => {
  await page.setContent(`<!doctype html><style>
    body { margin: 0; width: 240px; }
    .row { display: flex; }
    .column { display: flex; flex-direction: column; }
    .grid { display: grid; }
    #label { font: 16px/1.4 sans-serif; padding: 2px 8px; border: 0; }
  </style>${markup}`);
  const live = await page.locator('#label').evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const style = getComputedStyle(node);
    const horizontal = style.writingMode === 'horizontal-tb';
    return {
      physical: horizontal ? 'width' : 'height',
      size: style.inlineSize, blockSize: style.blockSize, whiteSpace: style.whiteSpace,
      lines: new Set([...range.getClientRects()].map(rect => horizontal ? rect.top : rect.left)).size,
    };
  });
  if (wrapped) expect(live.lines).toBeGreaterThan(1);
  await installCapture(page);
  const baked = await page.evaluate<{ physicalSize: string; inlineSize: string; blockSize: string; whiteSpace: string }>(`(async () => {
    let markup = '';
    const serialize = XMLSerializer.prototype.serializeToString;
    XMLSerializer.prototype.serializeToString = function(node) {
      markup = serialize.call(this, node);
      return markup;
    };
    try { await png(); } finally { XMLSerializer.prototype.serializeToString = serialize; }
    const snapshot = new DOMParser().parseFromString(markup, 'image/svg+xml');
    const label = snapshot.querySelector('#label');
    const selectors = [...label.classList].filter(name => name.startsWith('snapshot-style-')).map(name => '.' + name);
    const styles = new CSSStyleSheet();
    styles.replaceSync(snapshot.querySelector('style').textContent);
    const { style } = [...styles.cssRules].find(rule => selectors.includes(rule.selectorText));
    return { physicalSize: style.${live.physical}, inlineSize: style.inlineSize, blockSize: style.blockSize, whiteSpace: style.whiteSpace };
  })()`);
  expect(baked).toEqual({ physicalSize: size ?? live.size, inlineSize: size ?? live.size, blockSize: live.blockSize, whiteSpace: live.whiteSpace });
});

async function inkPixels(png: Buffer) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const points: { x: number; y: number }[] = [];
  for (let offset = 0; offset < data.length; offset += 3) {
    if (data[offset] === 164 && data[offset + 1] === 72 && data[offset + 2] === 42) {
      const pixel = offset / 3;
      points.push({ x: pixel % info.width, y: Math.floor(pixel / info.width) });
    }
  }
  return points;
}

test('keeps a count inside its exact live crop next to a shrinking flex item and percentage gap', async () => {
  await page.setContent(`<!doctype html><style>
    body { margin: 0 }
    #label { display: inline-flex; align-items: center; gap: 50%; padding: 4px 8px;
      font: 15px/1.4 Arial, sans-serif; background: rgb(5 119 65) }
    #spacer { width: 90px; min-width: 0; height: 14px; background: rgb(27 75 190) }
    #count { flex: none; color: rgb(164 72 42) }
  </style><div id="label"><span id="spacer"></span><span id="count">1</span></div>`);
  const crop = { x: 95, y: 4, width: 16, height: 20 };
  const live = await inkPixels(await page.screenshot({ clip: crop }));
  expect(live.length).toBeGreaterThan(20);
  await installCapture(page);
  const captured = await inkPixels(Buffer.from(await page.evaluate<number[]>(`png({}, ${JSON.stringify(crop)})`)));
  expect(captured.length).toBeGreaterThan(20);
  const xBounds = (points: typeof live) => [Math.min(...points.map(pixel => pixel.x)), Math.max(...points.map(pixel => pixel.x))] as const;
  const [liveLeft, liveRight] = xBounds(live);
  const [capturedLeft, capturedRight] = xBounds(captured);
  expect(Math.abs(capturedLeft - liveLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(capturedRight - liveRight)).toBeLessThanOrEqual(1);
});

async function zoomedCaptureFrame(page: Page, zoom: number) {
  await page.setContent(`<iframe style="zoom:${zoom};width:200px;height:140px;border:0"></iframe>`);
  const frame = page.frames().find(candidate => candidate !== page.mainFrame());
  if (!frame) throw new Error('Missing zoomed preview fixture');
  return frame;
}

test.each([
  { name: 'an absolutely positioned after pseudo-element', rule: '#label::after { content: ""; position: absolute; inset: 0; pointer-events: none; box-shadow: inset 0 2px rgb(27 75 190) }', surface: [27, 75, 190] },
  { name: 'a display-none before pseudo-element', rule: '#label::before { content: ""; display: none; background: rgb(27 75 190) }', surface: [5, 119, 65] },
])('captures the count and paint with $name at 75% preview zoom', async ({ rule, surface }) => {
  const frame = await zoomedCaptureFrame(page, 0.75);
  await frame.setContent(`<!doctype html><style>
    body { margin: 0 }
    #label { position: relative; border: 0; padding: 4px 8px;
      font: 15px/1.4 Arial, sans-serif; background: rgb(5 119 65); color: rgb(164 72 42) }
    ${rule}
  </style><div style="display:flex"><span id="label">👀 1</span></div>`);
  await installCapture(frame);
  const cropped = Buffer.from(await frame.evaluate<number[]>('png({}, { x: 28, y: 4, width: 15, height: 21 })'));
  expect((await inkPixels(cropped)).length).toBeGreaterThan(20);

  const painted = Buffer.from(await frame.evaluate<number[]>('png({}, { x: 0, y: 0, width: 12, height: 5 })'));
  const pixel = await sharp(painted).extract({ left: 4, top: 2, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  expect([...pixel]).toEqual(surface);
});

const fixedIcon = '<svg width="24" height="16" viewBox="0 0 24 16"><rect width="8" height="8"/></svg>';
test.each([
  { name: 'beside an SVG text icon', zoom: 1.25, contents: '<svg width="24" height="30" viewBox="0 0 24 30"><text x="0" y="8" fill="black" font-size="9">SVG</text></svg>👀 1' },
  { name: 'inside a display-contents wrapper', zoom: 0.75, contents: '<span data-reaction style="display:contents">👀 1</span>' },
  { name: 'beside an out-of-flow decoration and a hidden box', zoom: 0.75, contents: '<span style="position:absolute;left:0;top:0;width:14px;height:2px"></span><span hidden>Hidden</span>👀 1' },
  { name: 'beside a fixed decoration with suppressed contents', zoom: 0.75, contents: '<span style="position:fixed;inset:0 auto auto 0;content-visibility:hidden;width:14px;height:2px"></span>👀 1' },
  { name: 'beside an out-of-flow document placeholder', zoom: 0.75, contents: '<iframe style="position:absolute;left:0;top:0;width:14px;height:2px;border:0"></iframe>👀 1' },
  { name: 'beside an auto-sized wrapper for a fixed icon', zoom: 1.25, contents: `<span aria-hidden="true">${fixedIcon}</span>👀 1` },
  { name: 'through an assigned shadow slot', zoom: 0.75, contents: '👀 1', slot: true },
])('paints the reaction on one line $name at $zoom preview zoom', async ({ zoom, contents, slot }) => {
  const frame = await zoomedCaptureFrame(page, zoom);
  await frame.setContent(`<!doctype html><style>
    body { margin: 0; background: white }
    #label { display: inline-flex; position: relative; align-items: center; padding: 4px 8px; border: 0;
      font: 15px/1.4 Arial, sans-serif; color: rgb(164 72 42) }
  </style>${slot ? `<span id="label">${contents}</span>` : `<button id="label">${contents}</button>`}`);
  const label = frame.locator('#label');
  if (slot) await label.evaluate(node => { node.attachShadow({ mode: 'open' }).innerHTML = '<span style="display:contents"><slot></slot></span>'; });
  const live = await label.evaluate(node => {
    const text = (node.querySelector('[data-reaction]') ?? node).lastChild;
    if (!(text instanceof Text)) throw new Error('Missing emoji fixture');
    const range = document.createRange();
    range.setStart(text, 3);
    range.setEnd(text, 4);
    const { left, bottom } = range.getBoundingClientRect();
    return { left, bottom };
  });
  await installCapture(frame);
  const captured = await inkPixels(Buffer.from(await frame.evaluate<number[]>('png({}, { x: 0, y: 0, width: 100, height: 68 })')));
  expect(captured.length).toBeGreaterThan(20);
  expect(Math.min(...captured.map(pixel => pixel.x))).toBeGreaterThanOrEqual((live.left - 3) * 2);
  expect(Math.max(...captured.map(pixel => pixel.y))).toBeLessThanOrEqual((live.bottom + 3) * 2);
});

test('measures text once across nested intrinsic boxes and skips hidden and internal descendants', async () => {
  await page.setContent(`<!doctype html>${'<div style="width:fit-content">'.repeat(180)}
    <span>👀 1</span>
    <div hidden>${'<span>Hidden</span>'.repeat(3000)}</div>
    <span data-helpra-internal>Internal</span>
    ${'</div>'.repeat(180)}`);
  await installCapture(page);
  const reads = await page.evaluate<Record<string, number>>(`(async () => {
    const reads = {};
    const measure = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function() {
      const value = this.startContainer.textContent;
      reads[value] = (reads[value] || 0) + 1;
      return measure.call(this);
    };
    try { await png(); } finally { Range.prototype.getClientRects = measure; }
    return reads;
  })()`);
  expect(reads).toEqual({ '👀 1': 1 });
});

test('caps geometry reads even when a label contains more text nodes than the element budget', async () => {
  await page.setContent('<!doctype html><span style="display:inline-block;white-space:nowrap"></span>');
  await page.locator('span').evaluate(node => {
    for (let index = 0; index < 5100; index++) node.appendChild(document.createTextNode('x'));
  });
  await installCapture(page);
  const reads = await page.evaluate<number>(`(async () => {
    let reads = 0;
    const measure = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function() {
      reads++;
      return measure.call(this);
    };
    try { await png(); } finally { Range.prototype.getClientRects = measure; }
    return reads;
  })()`);
  expect(reads).toBe(5000);
});

test('keeps live inline widths for stretched flex images with and without srcset', async () => {
  const pngData = await sharp({ create: { width: 160, height: 40, channels: 3, background: 'rgb(52 142 105)' } }).png().toBuffer();
  const asset = 'data:image/png;base64,' + pngData.toString('base64');
  await page.setContent(`
    <style>body { margin: 0 } .row { display: flex }
      .neighbor { width: 40px; height: 72px; background: rgb(34 103 175) }</style>
    <div class="row"><img src="${asset}"><div class="neighbor"></div></div>
    <div class="row"><img srcset="${asset} 2x"><div class="neighbor"></div></div>`);
  await page.locator('img').evaluateAll(async nodes => {
    await Promise.all(nodes.map(node => node instanceof HTMLImageElement && node.decode()));
  });
  expect(await page.locator('.neighbor').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x))).toEqual([160, 80]);
  await installCapture(page);
  const bytes = Buffer.from(await page.evaluate<number[]>('png()'));
  const output = await sharp(bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  for (const [x, y] of [[160, 24], [80, 96]] as const) {
    const offset = (y * 2 * output.info.width + x * 2) * 3;
    expect([...output.data.subarray(offset - 3, offset + 3)]).toEqual([52, 142, 105, 34, 103, 175]);
  }
});

test('keeps inert layout boxes for nested documents in a flex row', async () => {
  const embeddedSvg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"/>');
  await page.setContent(`
    <style>
      body { margin: 0 }
      div { display: flex; }
      iframe, object, embed { height: 30px; border: 0; }
      b { width: 40px; background: rgb(34 103 175); }
    </style>
    <div>
      <iframe width="40" srcdoc="<p>Nested preview</p>"></iframe>
      <object width="60"></object>
      <embed width="80" src="data:image/svg+xml,${embeddedSvg}">
      <b></b>
    </div>`);
  const neighbor = await page.locator('b').evaluate(node => node.getBoundingClientRect().x);
  expect(neighbor).toBe(180);
  await installCapture(page);
  const pixels = await sharp(Buffer.from(await page.evaluate<number[]>('png()')))
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const edge = (24 * pixels.info.width + neighbor * 2) * 4;
  expect([...pixels.data.subarray(edge - 4, edge + 4)]).toEqual([0, 0, 0, 0, 34, 103, 175, 255]);
});
