import { chromium, type Browser, type Page } from 'playwright';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { expectCapturedPixels, installCapture } from './preview-capture-test-page.js';

let browser: Browser;
let page: Page;

beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => { page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 2 }); });
afterEach(async () => { await page?.close(); });

const copper = [165, 92, 68];
const gray = [129, 127, 124];
const blue = [34, 103, 175];
const meter = 'body { margin: 0; } progress { display: block; appearance: none; width: 100px; height: 12px; }';
const tile = `url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="rgb(${copper.join(',')})"/></svg>')`;

async function loadPaintFixture(html: string, styles: Record<string, string>, images: Record<string, number[]>) {
  await page.route('http://preview.example.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/frame') return route.fulfill({ body: html, contentType: 'text/html' });
    const stylesheet = styles[path];
    if (stylesheet) return route.fulfill({ body: stylesheet, contentType: 'text/css' });
    const color = images[path];
    if (!color) return route.fulfill({ status: 404 });
    const body = await sharp({ create: { width: 8, height: 8, channels: 3, background: `rgb(${color.join(' ')})` } }).png().toBuffer();
    return route.fulfill({ body, contentType: 'image/png' });
  });
  await page.goto('http://preview.example.test/frame');
  await installCapture(page);
}

test('keeps the modal and nested popover above their own backdrops', async () => {
  await page.setContent(`
    <style>
      html { background: white; }
      dialog, [popover] { position: fixed; inset: auto; top: 0; margin: 0; padding: 0; border: 0; height: 24px; }
      dialog { left: 0; width: 60px; background: rgb(160 88 64); }
      dialog::backdrop { background: rgb(0 0 0 / 50%); }
      [popover] { left: 72px; width: 60px; background: rgb(207 137 104); }
      [popover]::backdrop { background: rgb(0 0 0 / 25%); }
    </style>
    <dialog><section popover="manual"></section></dialog>`);
  await installCapture(page);
  await page.evaluate(() => {
    document.querySelector('dialog')?.showModal();
    document.querySelector<HTMLElement>('[popover]')?.showPopover();
  });
  await expectCapturedPixels(page, [
    { x: 20, y: 6, rgb: [120, 66, 48] },
    { x: 92, y: 6, rgb: [207, 137, 104] },
    { x: 150, y: 6, rgb: [95, 95, 95] },
  ]);
});

test('paints sibling popovers in opening order when their DOM order is reversed', async () => {
  await page.setContent(`
    <style>
      [popover] { position: fixed; inset: auto; left: 0; top: 0; margin: 0; padding: 0; border: 0; width: 60px; height: 24px; }
      #later { background: rgb(${copper.join(' ')}); }
      #earlier { background: rgb(${blue.join(' ')}); }
    </style>
    <div id="later" popover="manual"></div><div id="earlier" popover="manual"></div>`);
  await installCapture(page);
  await page.evaluate(async () => {
    const first = document.getElementById('earlier');
    const second = document.getElementById('later');
    if (!first || !second) throw new Error('Missing layers');
    const opened = new Promise<void>(resolve => second.addEventListener('toggle', () => resolve(), { once: true }));
    first.showPopover();
    second.showPopover();
    await opened;
  });
  await expectCapturedPixels(page, [{ x: 12, y: 6, rgb: copper }]);
});

test('paints manually opened Shadow DOM popovers in opening order', async () => {
  await page.setContent('<div id="clicked"></div><div id="scripted"></div>');
  const attachPopovers = (id: string, left: number) => page.evaluate(({ id, left, copper, blue }) => {
    const host = document.getElementById(id);
    if (!host) throw new Error('Missing shadow host');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        [popover] {
          position: fixed; inset: auto; left: ${left}px; top: 0;
          margin: 0; padding: 0; border: 0; width: 60px; height: 24px;
        }
        #later { background: rgb(${copper.join(' ')}); }
        #earlier { background: rgb(${blue.join(' ')}); }
      </style>
      <div id="later" popover="manual"></div><div id="earlier" popover="manual"></div>
      <button popovertarget="earlier">Open ${id} first</button>
      <button popovertarget="later">Open ${id} second</button>`;
  }, { id, left, copper, blue });

  await attachPopovers('clicked', 0);
  await installCapture(page);
  await attachPopovers('scripted', 80);
  await page.getByRole('button', { name: 'Open clicked first' }).click();
  await page.getByRole('button', { name: 'Open clicked second' }).click();
  const composed = await page.evaluate(async () => {
    const root = document.getElementById('scripted')?.shadowRoot;
    const first = root?.querySelector<HTMLElement>('#earlier');
    const second = root?.querySelector<HTMLElement>('#later');
    if (!first || !second) throw new Error('Missing shadow popovers');
    const opened = new Promise<boolean>(resolve =>
      second.addEventListener('toggle', event => resolve(event.composed), { once: true }));
    first.showPopover();
    second.showPopover();
    return opened;
  });
  expect(composed).toBe(false);
  await expectCapturedPixels(page, [{ x: 12, y: 6, rgb: copper }, { x: 92, y: 6, rgb: copper }]);
});

test('preserves named popover containers across nested shadow roots and slots', async () => {
  const layers = `
    ${meter}
    [popover] { position: fixed; inset: auto; top: 0; margin: 0; padding: 0; border: 0; }
    progress::-webkit-progress-value { background: green; }
  `;
  const fill = `progress::-webkit-progress-value { background: rgb(${copper.join(' ')}); }`;
  await page.setContent(`
    <style>
      ${layers}
      #outer { container: host-meter / inline-size; width: 150px; }
      #slotted { left: 120px; }
      @container slot-meter (width > 120px) { ${fill} }
    </style>
    <div id="outer"></div>
    <div id="slot-host">
      <section id="slotted" slot="meter" popover="manual"><progress value="0.5"></progress></section>
    </div>`);
  await installCapture(page);
  await page.evaluate(({ layers, fill }) => {
    const outer = document.getElementById('outer');
    const slotHost = document.getElementById('slot-host');
    const slotted = document.getElementById('slotted');
    if (!outer || !slotHost || !slotted) throw new Error('Missing container fixture');
    const inner = document.createElement('div');
    outer.attachShadow({ mode: 'open' }).append(inner);
    const shadow = inner.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        ${layers}
        [popover] { left: 0; }
        @container host-meter (width > 120px) { ${fill} }
      </style>
      <section popover="manual"><progress value="0.5"></progress></section>`;
    slotHost.attachShadow({ mode: 'open' }).innerHTML = `
      <div style="container: slot-meter / inline-size; width: 150px"><slot name="meter"></slot></div>`;
    shadow.querySelector<HTMLElement>('[popover]')?.showPopover();
    slotted.showPopover();
  }, { layers, fill });
  await expectCapturedPixels(page, [{ x: 12, y: 6, rgb: copper }, { x: 132, y: 6, rgb: copper }]);
});

test('matches light DOM selectors and composed container queries on the same slotted popover', async () => {
  const fill = '::-webkit-progress-value { background: rgb(165 92 68); }';
  await page.setContent(`
    <style>
      ${meter}
      progress::-webkit-progress-value { background: green; }
      #slot-host { container: host-meter / inline-size; width: 160px; }
      .limits { position: fixed; inset: auto; top: 0; left: 0; margin: 0; padding: 0; border: 0; }
      @scope (#slot-host) {
        :scope > .limits:popover-open .scoped${fill}
        :scope > .trigger + .limits:popover-open .adjacent${fill}
        :scope > .first ~ .limits:popover-open .sibling${fill}
      }
      #slot-host > .limits:popover-open .child${fill}
      @container slot-meter (width > 120px) { .slot-container${fill} }
      @container host-meter (width > 120px) { .host-container${fill} }
    </style>
    <div id="slot-host">
      <span class="first"></span><span class="trigger"></span>
      <section class="limits" slot="meter" popover="manual">
        ${['scoped', 'adjacent', 'sibling', 'child', 'slot-container', 'host-container']
          .map(name => `<progress class="${name}" value="0.5"></progress>`).join('')}
      </section>
    </div>`);
  await installCapture(page);
  await page.evaluate(() => {
    const host = document.getElementById('slot-host');
    const popover = host?.querySelector<HTMLElement>('[popover]');
    if (!host || !popover) throw new Error('Missing slotted popover');
    host.attachShadow({ mode: 'open' }).innerHTML = `
      <div style="container: slot-meter / inline-size; width: 150px"><slot name="meter"></slot></div>`;
    popover.showPopover();
  });
  await expectCapturedPixels(page, [6, 18, 30, 42, 54, 66].map(y => ({ x: 12, y, rgb: copper })));
});

test('keeps implicit scope selectors from matching the popover root or its ancestors', async () => {
  await page.setContent(`
    <style>
      ${meter}
      #limits { position: fixed; inset: auto; top: 0; left: 0; margin: 0; padding: 0; border: 0; }
      progress::-webkit-progress-value { background: #2267af; }
      @scope (#limits) {
        .warning progress::-webkit-progress-value { background: #a55c44; }
      }
    </style>
    <div class="warning">
      <section id="limits" class="warning" popover="manual">
        <div class="warning"><progress aria-label="Hourly quota" value="0.5"></progress></div>
        <div><progress aria-label="Weekly quota" value="0.5"></progress></div>
      </section>
    </div>`);
  await installCapture(page);
  await page.evaluate(() => document.getElementById('limits')?.showPopover());
  await expectCapturedPixels(page, [{ x: 12, y: 6, rgb: copper }, { x: 12, y: 18, rgb: blue }]);
});

test('keeps scope proximity tied to the roots that match the live selector', async () => {
  await page.setContent(`
    <style>
      ${meter}
      .limits { position: fixed; inset: auto; top: 0; left: 0; margin: 0; padding: 0; border: 0; }
      @scope (.anchor) {
        :scope > .middle progress::-webkit-progress-value { background: rgb(${blue.join(' ')}); }
      }
      @scope (.middle) {
        :scope .limits progress::-webkit-progress-value { background: rgb(${copper.join(' ')}); }
      }
    </style>
    <div class="anchor"><div class="middle"><div class="anchor">
      <section class="limits" popover="manual"><progress value="0.5"></progress></section>
    </div></div></div>`);
  await installCapture(page);
  await page.evaluate(() => document.querySelector<HTMLElement>('[popover]')?.showPopover());
  await expectCapturedPixels(page, [{ x: 12, y: 6, rgb: copper }]);
});

test('reuses the top-layer tracker and attachShadow wrapper on reinitialization', async () => {
  await installCapture(page);
  const repeated = await page.evaluate(`(() => {
    const attachShadow = Element.prototype.attachShadow;
    const repeatedOrder = trackTopLayer();
    return {
      sameOrder: repeatedOrder === topLayerOrder,
      sameWrapper: attachShadow === Element.prototype.attachShadow,
    };
  })()`);
  expect(repeated).toEqual({ sameOrder: true, sameWrapper: true });
});

test('resolves URLs declared on a progress pseudo-element from the consuming stylesheet', async () => {
  await loadPaintFixture(`
    <style>${meter}</style>
    <link rel="stylesheet" href="/provider/vars.css"><link rel="stylesheet" href="/theme/paint.css">
    <progress value="0.5"></progress><progress value="0.5" class="typed"></progress>
    <progress value="0.5" class="typed-direct"></progress>`, {
    '/provider/vars.css': `
      @property --typed-paint { syntax: "<image>"; inherits: true; initial-value: linear-gradient(red, red); }
      progress::-webkit-progress-value { --tile: url("./tile.png"); --paint: var(--tile); }
      .typed::-webkit-progress-value { --typed-paint: var(--tile); }
      .typed-direct::-webkit-progress-value { --typed-paint: url("./tile.png"); }`,
    '/theme/paint.css': `
      progress::-webkit-progress-value { background-image: var(--paint); }
      :is(.typed, .typed-direct)::-webkit-progress-value { background-image: var(--typed-paint); }`,
  }, { '/provider/tile.png': blue, '/theme/tile.png': copper });
  await expectCapturedPixels(page, [6, 18, 30].map(y => ({ x: 12, y, rgb: copper })));
});

test('preserves fallback when a pseudo-element resets a host variable or makes it cyclic', async () => {
  await page.setContent(`
    <style>
      ${meter}
      progress { --tile: ${tile}; }
      progress::-webkit-progress-value { background: var(--tile, rgb(${gray.join(' ')})); }
      .reset::-webkit-progress-value { --tile: initial !important; }
      #meters .reset::-webkit-progress-value { --tile: ${tile}; }
      .cycle::-webkit-progress-value { --tile: var(--other); --other: var(--tile); }
    </style>
    <div id="meters">
      <progress value="0.5" class="reset"></progress>
      <progress value="0.5" class="cycle"></progress>
      <progress value="0.5"></progress>
    </div>`);
  await installCapture(page);
  await expectCapturedPixels(page, [
    { x: 12, y: 6, rgb: gray }, { x: 12, y: 18, rgb: gray }, { x: 12, y: 30, rgb: copper },
  ]);
});

test('retains an original URL for a container style query while painting with the embedded alias', async () => {
  await loadPaintFixture(`
    <style>${meter}</style><link rel="stylesheet" href="/theme/paint.css">
    <div style="--tile: url(./tile.png)"><progress value="0.5"></progress></div>`, {
    '/theme/paint.css': `
      progress::-webkit-progress-value { background: rgb(${blue.join(' ')}); }
      @container style(--tile: url(./tile.png)) {
        progress::-webkit-progress-value { background: red var(--tile); }
      }`,
  }, { '/theme/tile.png': copper });
  await expectCapturedPixels(page, [{ x: 12, y: 6, rgb: copper }]);
});

test('decodes CSS escapes in quoted and unquoted image URLs before resolving them', async () => {
  await loadPaintFixture(`
    <style>${meter}</style><link rel="stylesheet" href="/theme/paint.css">
    <progress value="0.5" class="space"></progress>
    <progress value="0.5" class="quote"></progress>
    <progress value="0.5" class="slash"></progress>`, {
    '/theme/paint.css': String.raw`
      .space { --tile: url(./tile\20 one.png); }
      .quote { --tile: url("./\22 two.png"); }
      .slash { --tile: url(folder\2f thr\ee.png); }
      progress::-webkit-progress-value { background-image: var(--tile); }`,
  }, {
    '/theme/tile%20one.png': copper, '/theme/%22two.png': gray, '/theme/folder/thr%C3%AE.png': blue,
  });
  await expectCapturedPixels(page, [
    { x: 12, y: 6, rgb: copper }, { x: 12, y: 18, rgb: gray }, { x: 12, y: 30, rgb: blue },
  ]);
});
