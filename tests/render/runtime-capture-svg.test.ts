import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { iconMarkup, iconStyle, iconThemes } from '../fixtures/svg-capture.js';
import { expectCapturedPixels, installCapture } from './preview-capture-test-page.js';

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

async function check(reproduce: (page: Page) => Promise<void>) {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 2 });
  try { await reproduce(page); } finally { await page.close(); }
}

test.each(Object.entries(iconThemes))('keeps the %s colors inherited by an SVG use instance', async (theme, { ink, surface }) => {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 2 });
  try {
    await page.setContent(`<html data-theme="${theme}">${iconStyle}<body>${iconMarkup}</body></html>`);
    const computed = await page.locator('.fixture-button').evaluate(button => {
      const use = button.querySelector('use');
      const circle = button.ownerDocument.querySelector('#fixture-focus circle');
      if (!use || !circle) throw new Error('Missing SVG use or its definition');
      return { useColor: getComputedStyle(use).color, spriteColor: getComputedStyle(circle).color };
    });
    expect(computed).toEqual({ useColor: `rgb(${ink.join(', ')})`, spriteColor: 'rgb(0, 0, 0)' });
    await installCapture(page);
    await expectCapturedPixels(page, [
      { x: 64, y: 44, rgb: ink },
      { x: 57, y: 35, rgb: ink },
      { x: 44, y: 28, rgb: surface },
    ]);
  } finally {
    await page.close();
  }
});

test('keeps authored SVG paint while each use instance supplies its own inherited values', async () => {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 2 });
  try {
    await page.setContent(`<!doctype html><style>
      body { margin: 0; background: white }
      .sprite { display: none; color: black }
      #swatch .outline { stroke: var(--edge); stroke-width: 4 }
      @media (min-width: 400px) { #swatch .center { fill: black !important } }
      .instance { color: rgb(160 84 60); --edge: rgb(37 100 201); --overlay: 0.5 }
      .instance + .instance { color: rgb(43 151 85); --edge: rgb(181 43 127) }
    </style><svg class="sprite" aria-hidden="true">
      <g id="swatch">
        <rect width="48" height="48" fill="currentColor"/>
        <circle class="center" cx="24" cy="24" r="4" style="fill: currentColor"/>
        <polyline class="outline" points="8,38 20,38 20,32" fill="none"/>
        <line x1="8" x2="40" y1="6" y2="6" stroke="white" stroke-width="4" opacity="var(--overlay)"/>
      </g>
    </svg><svg class="instance" width="48" height="48"><use href="#swatch"/></svg><svg class="instance" width="48" height="48">
      <use href="#swatch"/>
    </svg>`);
    await installCapture(page);
    await expectCapturedPixels(page, [
      { x: 8, y: 20, rgb: [160, 84, 60] },
      { x: 56, y: 20, rgb: [43, 151, 85] },
      { x: 24, y: 24, rgb: [0, 0, 0] },
      { x: 14, y: 38, rgb: [37, 100, 201] },
      { x: 62, y: 38, rgb: [181, 43, 127] },
      { x: 18, y: 6, rgb: [207, 170, 158] },
    ]);
  } finally {
    await page.close();
  }
});

test('keeps inline SVG shape paint, including theme-dependent gradient stops', async () => {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 2 });
  try {
    await page.setContent(`<!doctype html><html data-theme="dark"><head>${iconStyle}<style>
      body { margin: 0; background: var(--icon-surface); color: var(--icon-ink) }
      polygon { stroke: var(--icon-ink); stroke-width: 4 }
    </style></head><body><svg width="84" height="42">
      <defs><linearGradient id="ink">
        <stop offset="0" stop-color="currentColor"/><stop offset="1" stop-color="currentColor"/>
      </linearGradient></defs>
      <rect width="36" height="40" fill="url(#ink)"/>
      <polygon points="42,39 58,7 74,39" fill="none"/>
    </svg></body></html>`);
    await installCapture(page);
    const { ink, surface } = iconThemes.dark;
    await expectCapturedPixels(page, [
      { x: 18, y: 20, rgb: ink },
      { x: 50, y: 23, rgb: ink },
      { x: 58, y: 28, rgb: surface },
    ]);
  } finally {
    await page.close();
  }
});

const blue = [67, 161, 219];
const terra = [201, 90, 68];

test('checks theme selectors against the use instance ancestry', () => check(async page => {
  await page.setContent(`<!doctype html><style>
    body { margin: 0; color: black }
    #glyph .paint, #theme-glyph .paint { fill: rgb(67 161 219) }
    [data-theme="dark"] #glyph .paint { fill: currentColor }
    #theme-glyph[data-theme="dark"] .paint { fill: currentColor }
  </style><div data-theme="dark" style="display:none;color:rgb(67 161 219)">
    <svg><g id="glyph"><rect class="paint" width="30" height="30"/></g>
    <g id="theme-glyph" data-theme="dark"><rect class="paint" width="30" height="30"/></g></svg>
  </div><svg width="60" height="30"><use href="#glyph"/><use href="#theme-glyph" x="30" style="color:rgb(201 90 68)"/></svg>`);
  await installCapture(page);
  await expectCapturedPixels(page, [{ x: 12, y: 12, rgb: blue }, { x: 42, y: 12, rgb: terra }]);
}));

test('prunes unrelated hidden nodes while following nested use and paint-server references', () => check(async page => {
  await page.setContent(`<!doctype html><style>body { margin: 0 }</style><div style="display:none">
    ${'<span></span>'.repeat(5100)}
    <section><svg><g id="glyph"><use href="#face"/></g></svg></section>
    <article><svg><g id="face"><rect width="30" height="30" fill="url(#shade)"/></g></svg></article>
  </div><svg width="40" height="40"><defs><linearGradient id="shade" href="#base"/>
    <linearGradient id="base"><stop stop-color="rgb(67 161 219)"/></linearGradient></defs><use href="#glyph"/></svg>`);
  await installCapture(page);
  await expectCapturedPixels(page, [{ x: 12, y: 12, rgb: blue }], { x: 0, y: 0, width: 40, height: 40 });
}));

test('keeps href, xlink:href and local paint servers in their own shadow roots', () => check(async page => {
  await page.setContent('<!doctype html><style>body { margin: 0; display: flex }</style><div></div><div></div>');
  await page.locator('body > div').evaluateAll((hosts, colors) => {
    hosts.forEach((host, index) => {
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${index ? '[id="glyph"]' : '#glyph'} .paint { fill: url(#shade) }</style>
        <svg style="display:none"><g id="glyph"><rect class="paint" width="30" height="30"/></g></svg>
        <svg width="30" height="30"><defs><linearGradient id="shade" href="#tint"/>
          <linearGradient id="tint"><stop stop-color="rgb(${colors[index]?.join(' ')})"/></linearGradient>
        </defs><use ${index ? 'xlink:href' : 'href'}="#glyph"/></svg>`;
    });
  }, [blue, terra]);
  await installCapture(page);
  await expectCapturedPixels(page, [{ x: 12, y: 12, rgb: blue }, { x: 42, y: 12, rgb: terra }]);
}));

test.each(['/* theme */ --ink', String.raw`--\69 nk`])('binds an authored var(%s) to the instance value', argument => check(async page => {
  await page.setContent(`<!doctype html><style>body { margin: 0 }</style>
    <svg style="display:none"><g id="glyph"><rect width="30" height="30" fill="var(${argument}, red)"/></g></svg>
    <svg width="30" height="30"><use href="#glyph" style="--ink: rgb(67 161 219)"/></svg>`);
  await installCapture(page);
  await expectCapturedPixels(page, [{ x: 12, y: 12, rgb: blue }]);
}));

test('retains the animated paint at capture time and still inherits stroke from use', () => check(async page => {
  await page.setContent(`<!doctype html><style>
    body { margin: 0 }
    @keyframes ink { from { fill: rgb(120 30 50) } to { fill: rgb(19 180 61) } }
    #glyph rect { fill: rgb(120 30 50); animation: ink 2s -2s both paused }
  </style><svg width="0" height="0" style="position:absolute"><g id="glyph"><rect x="4" y="4" width="22" height="22"/></g></svg>
  <svg width="30" height="30"><use href="#glyph" style="stroke:rgb(201 90 68);stroke-width:4"/></svg>`);
  await installCapture(page);
  await expectCapturedPixels(page, [{ x: 12, y: 12, rgb: [19, 180, 61] }, { x: 4, y: 12, rgb: terra }]);
}));

test('retains currentColor as an instance value at an animated endpoint', () => check(async page => {
  await page.setContent(`<!doctype html><style>
    body { margin: 0; color: black }
    @keyframes ink { from { fill: red } to { fill: currentColor } }
    #glyph rect { animation: ink 2s -2s both paused }
  </style><svg width="0" height="0" style="position:absolute"><g id="glyph"><rect width="30" height="30"/></g></svg>
  <svg width="30" height="30"><use href="#glyph" style="color:rgb(67 161 219)"/></svg>`);
  await installCapture(page);
  await expectCapturedPixels(page, [{ x: 12, y: 12, rgb: blue }]);
}));
