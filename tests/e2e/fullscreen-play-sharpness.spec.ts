import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import { z } from 'zod';
import { artboardSchema } from '../../src/contracts/project.js';
import { restoreEntityResultSchema, trashListSchema } from '../../src/contracts/trash.js';
import { fullscreenPlayLoadTimeoutMs } from '../../src/ui/fullscreenPlayState.js';
import { board, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { commentTargetPoint } from '../ui/comment-target.js';
import { declaredPreviewViewport, edgeContrast, readPreviewViewport } from './artboard-compositor.js';
import { expect, test, type DesignScenario } from './fixture.js';
import { applySchema, contextSchema } from './schemas.js';

const artboardId = 'artboard-landing-desktop';
const targetId = 'artboard-landing-mobile';
const crossCanvasTarget = 'artboard-app-desktop';
const width = 911;
const height = 591;
const fittedWindow = { width: 801, height: 665 };
const actualSizeWindow = { width: 1007, height: 761 };
const probe = `<svg width="128" height="32" style="position:absolute;left:32px;top:150px" aria-label="Contrast probe">
  <rect width="128" height="32" fill="white"/>
  ${Array.from({ length: 16 }, (_, index) => `<rect x="${index * 8}" width="4" height="32" fill="black"/>`).join('')}
</svg>`;

async function seedArtboard(design: DesignScenario, size = { width, height }, destination = targetId, fill = 'Canvas') {
  await design.stop();
  const path = join(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const artboard = artboardSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  await writeFile(path, JSON.stringify({
    ...artboard, viewport: size, borderRadius: 16,
    entrypoint: { kind: 'html', path: 'src/fullscreen.html' },
  }));
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#b36a48' } })
    .webp().toFile(join(design.projectRoot, 'src/preview-avatar.webp'));
  await writeFile(join(design.projectRoot, 'src/fullscreen.html'), `<!doctype html><meta charset="utf-8">
    <style>
      html { scrollbar-width: none; color-scheme: light dark; background: ${fill}; }
      body { margin: 20px; min-height: 1600px; }
      h1 { margin: 0 0 10px; border-bottom: 1px solid currentColor; }
      button:hover { outline: 1px solid currentColor; }
      #breakpoint { display: none; }
      @media (min-width: ${size.width}px) and (min-height: ${size.height}px) { #breakpoint { display: block; } }
    </style>
    <h1>Prototype
      <svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 8h12M8 2v12" stroke="currentColor"/></svg>
    </h1>
    <div id="breakpoint">Full artboard viewport</div>
    <button id="action">Set status</button><output id="status"></output>
    <label>Notes <input></label>
    <img src="preview-avatar.webp" alt="Avatar" width="32" height="32">
    <section style="margin-top: 400px"><a href="#artboard:${destination}">Open next screen</a>
      <a href="#artboard:artboard-app-desktop">Open another canvas</a></section>
    ${probe}
    <script>document.querySelector('#action').onclick = () => { document.querySelector('#status').textContent = 'Clicked'; };</script>`);
  if (destination === crossCanvasTarget) {
    const path = join(design.projectRoot, 'canvases/app/pages/main/artboards/desktop/artboard.json');
    const target = artboardSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    await writeFile(path, JSON.stringify({
      ...target, viewport: { width: 640, height: 460 },
      entrypoint: { kind: 'html', path: 'src/fullscreen-next.html' },
    }));
    await writeFile(join(design.projectRoot, 'src/fullscreen-next.html'),
      `<!doctype html><meta charset="utf-8"><style>body { margin: 20px; }</style><h1>Next screen</h1>${probe}`);
  }
  await design.restart();
}

async function openArtboard(page: Page, design: DesignScenario) {
  await page.bringToFront();
  await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId })}`);
  const artboard = board(page, artboardId);
  await expect(artboard.locator('[data-preview-layer="current"]:not([data-preview-entering])')).toBeVisible();
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  return artboard;
}

async function openFullscreen(page: Page, artboard: Locator) {
  await artboard.locator('.artboard-paper').hover();
  await artboard.getByRole('button', { name: 'Открыть макет в просмотре', exact: true }).click();
  const overlay = page.getByTestId('fullscreen-play-overlay');
  await expect(overlay.locator('.preview-loading')).toHaveCount(0);
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  return overlay;
}

async function readNativeViewport(iframe: Locator, size: { width: number; height: number }, dpr: number) {
  await iframe.evaluate((element, { width, height }) => {
    const control = element.cloneNode() as HTMLIFrameElement;
    const { x, y } = element.getBoundingClientRect();
    control.dataset.nativeViewport = 'control';
    control.style.cssText = `position:fixed; left:${x}px; top:${y}px; width:${width}px; height:${height}px;
      border:0; opacity:0; pointer-events:none;`;
    document.body.append(control);
  }, size);
  const control = iframe.page().locator('[data-native-viewport="control"]');
  try {
    await expect(control.contentFrame().getByRole('heading', { name: 'Prototype' })).toBeAttached();
    await expect.poll(async () => (await readPreviewViewport(control, size)).dpr).toBe(Math.fround(dpr));
    return await readPreviewViewport(control, size);
  } finally {
    await control.evaluate(element => element.remove());
  }
}

async function expectNativeLayout(overlay: Locator, dpr: number, atActualSize: boolean, size: { width: number; height: number }) {
  const stage = await overlay.locator('.fullscreen-play-stage').evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  });
  const fitAxis = (length: number) => Math.min(length - 8, Math.max(120, length - 48));
  const zoom = Math.min(1, fitAxis(stage.width) / size.width, fitAxis(stage.height) / size.height);
  if (atActualSize) expect(zoom).toBe(1);
  else expect(zoom).toBeLessThan(1);
  const iframe = overlay.locator('iframe');
  await expect(iframe).toHaveCSS('--fullscreen-preview-width', `${size.width}px`);
  await expect(iframe).toHaveCSS('--fullscreen-preview-height', `${size.height}px`);
  const sample = await iframe.evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const host = element.parentElement;
    if (!host) throw new Error('Missing preview host');
    const transform = new DOMMatrixReadOnly(getComputedStyle(host).transform);
    const layout = getComputedStyle(element);
    return { x, y, width, height, cssWidth: parseFloat(layout.width), cssHeight: parseFloat(layout.height),
      layoutZoom: element.currentCSSZoom, identity: transform.isIdentity,
      zoom: element.currentCSSZoom * transform.a };
  });
  expect(Math.abs(sample.cssWidth - size.width)).toBeLessThan(0.025);
  expect(Math.abs(sample.cssHeight - size.height)).toBeLessThan(0.025);
  expect(sample.layoutZoom).toBeLessThanOrEqual(1);
  if (atActualSize) {
    expect(sample.layoutZoom).toBe(1);
    expect(sample.identity).toBe(true);
  }
  // Some fractional DPRs cannot express both viewport dimensions in
  // Chromium's integer frame bounds. A fallback must match an unscaled frame.
  const expected = sample.layoutZoom === 1 && dpr % 1 !== 0
    ? await readNativeViewport(iframe, size, dpr)
    : declaredPreviewViewport(size, dpr * sample.layoutZoom);
  await expect.poll(() => readPreviewViewport(iframe, size)).toEqual(expected);
  if (sample.layoutZoom === 1) {
    expect(expected.dpr).toBe(Math.fround(dpr));
    expect(expected.dense).toBe(dpr >= 2);
  }
  const breakpoint = iframe.contentFrame().getByText('Full artboard viewport');
  if (expected.minWidth && expected.minHeight) await expect(breakpoint).toBeVisible();
  else await expect(breakpoint).toBeHidden();
  expect(sample.zoom).toBeCloseTo(zoom, 4);
  expect(sample.width).toBeCloseTo(size.width * zoom, 1);
  expect(sample.height).toBeCloseTo(size.height * zoom, 1);
  for (const position of [sample.x, sample.y]) {
    expect(Math.abs(position * dpr - Math.round(position * dpr))).toBeLessThan(0.035);
  }
  const paper = await overlay.locator('.fullscreen-play-paper').evaluate(element => {
    const { width, height } = element.getBoundingClientRect();
    return { width, height };
  });
  for (const dimension of [paper.width, paper.height]) {
    expect(Math.abs(dimension * dpr - Math.round(dimension * dpr))).toBeLessThan(0.035);
  }
  expect(Math.round(paper.width * dpr)).toBe(Math.round(size.width * zoom * dpr));
  expect(Math.round(paper.height * dpr)).toBe(Math.round(size.height * zoom * dpr));
  expect(Math.abs(sample.x + paper.width / 2 - stage.x - stage.width / 2)).toBeLessThan(0.55 / dpr);
  expect(Math.abs(sample.y + paper.height / 2 - stage.y - stage.height / 2)).toBeLessThan(0.55 / dpr);
  return { ...sample, viewport: await readPreviewViewport(iframe, size) };
}

async function expectNativeContrast(page: Page, reference: Page, sample: { x: number; y: number; zoom: number }) {
  const { zoom } = sample;
  await reference.locator('html').evaluate((element, value) => { element.style.zoom = String(value); }, zoom);
  const contrast = (target: Page, x: number, y: number) => edgeContrast(target, {
    x: Math.round(x + 32 * zoom) + 2,
    y: Math.round(y + 156 * zoom),
    width: Math.round(128 * zoom) - 4,
    height: Math.round(18 * zoom),
  });
  const expected = await contrast(reference, 0, 0);
  // The child receives its new DPR before the compositor presents the raster.
  await expect(async () => {
    const actual = await contrast(page, sample.x, sample.y);
    expect(actual.laplacian).toBeGreaterThan(expected.laplacian * 0.9);
    expect(actual.flat).toBeGreaterThan(expected.flat - 0.08);
  }).toPass({ timeout: 2000 });
}

for (const dpr of [1, 1.25, 1.5, 2]) {
  test(`fullscreen play uses native rasterization at fit and 100% at DPR ${dpr}`, async ({ design }, info) => {
    const size = { width: dpr === 1.25 ? 913 : width, height };
    await seedArtboard(design, size);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      const context = await browser.newContext({ viewport: fittedWindow, deviceScaleFactor: dpr });
      const page = await context.newPage();
      const reference = await context.newPage();
      await reference.setContent(probe);
      await setCanvasPreferences(page, dpr === 1 || dpr === 1.5 ? 'light' : 'dark', 'ru');
      const overlay = await openFullscreen(page, await openArtboard(page, design));
      const fit = await expectNativeLayout(overlay, dpr, false, size);
      await expectNativeContrast(page, reference, fit);
      await page.setViewportSize(actualSizeWindow);
      const native = await expectNativeLayout(overlay, dpr, true, size);
      await expectNativeContrast(page, reference, native);
      await page.setViewportSize({ width: 499, height: 359 });
      const small = await expectNativeLayout(overlay, dpr, false, size);
      await expectNativeContrast(page, reference, small);
      if (dpr === 1.25) {
        await page.setViewportSize({ width: 600, height: 115 });
        const stage = overlay.locator('.fullscreen-play-stage');
        const frame = overlay.locator('.fullscreen-play-frame');
        await expect.poll(async () => {
          const parent = await stage.boundingBox();
          const child = await frame.boundingBox();
          if (!parent || !child) throw new Error('Missing fullscreen layout');
          return { top: child.y - parent.y, bottom: parent.y + parent.height - child.y - child.height };
        }).toMatchObject({ top: expect.closeTo(4, 0), bottom: expect.closeTo(4, 0) });
        await expectNativeLayout(overlay, dpr, false, size);
      }
      await info.attach('layout samples', { body: JSON.stringify({ dpr, fit, native, small }), contentType: 'application/json' });
    } finally {
      await browser.close();
    }
  });
}

const fallbackCases = [
  { dpr: 1.1, size: { width: 1366, height: 768 }, viewport: fittedWindow, actualSize: false },
  { dpr: 1.2, size: { width: 911, height: 591 }, viewport: { width: 499, height: 359 }, actualSize: false },
  { dpr: 1.33, size: { width: 911, height: 591 }, viewport: actualSizeWindow, actualSize: true },
  { dpr: 1.875, size: { width: 913, height: 591 }, viewport: actualSizeWindow, actualSize: true },
  { dpr: 2.625, size: { width: 937, height: 591 }, viewport: actualSizeWindow, actualSize: true },
];
for (const { dpr, size, viewport, actualSize } of fallbackCases) {
  test(`fullscreen play keeps a native viewport at DPR ${dpr} with ${size.width} × ${size.height}`, async ({ design }, info) => {
    await seedArtboard(design, size);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      const page = await browser.newPage({ viewport, deviceScaleFactor: dpr });
      await setCanvasPreferences(page, 'light', 'ru');
      const overlay = await openFullscreen(page, await openArtboard(page, design));
      const actual = await expectNativeLayout(overlay, dpr, actualSize, size);
      expect(actual.layoutZoom).toBe(1);
      await info.attach('native layout', { body: JSON.stringify(actual), contentType: 'application/json' });
    } finally {
      await browser.close();
    }
  });
}

test('fullscreen play keeps native input, scroll and prototype navigation after resize', async ({ design, page }) => {
  await seedArtboard(design);
  await page.setViewportSize(fittedWindow);
  await setCanvasPreferences(page, 'dark', 'ru');
  const original = await openArtboard(page, design);
  const overlay = await openFullscreen(page, original);
  const close = overlay.getByRole('button', { name: 'Закрыть полноэкранный просмотр' });
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(overlay.getByRole('button', { name: 'Следующий экран' })).toBeFocused();
  const preview = overlay.frameLocator('iframe');
  const action = preview.getByRole('button', { name: 'Set status' });
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(action).toBeFocused();
  await action.hover();
  await expect(action).toHaveCSS('outline-style', 'solid');
  await action.click();
  await expect(preview.locator('#status')).toHaveText('Clicked');
  const input = preview.getByRole('textbox', { name: 'Notes' });
  await input.click();
  await input.pressSequentially('A live note');
  await input.press('Tab');
  const body = preview.locator('body');
  const scrollPosition = () => body.evaluate(() => scrollY);
  await body.hover();
  const beforeWheel = await scrollPosition();
  await page.mouse.wheel(0, 180);
  await expect.poll(scrollPosition).toBeGreaterThan(beforeWheel);
  await page.setViewportSize(actualSizeWindow);
  await expect(overlay.locator('.fullscreen-play-paper')).toHaveAttribute('data-actual-size', 'true');
  await expect(input).toHaveValue('A live note');
  await expect(preview.locator('#status')).toHaveText('Clicked');
  await expect.poll(scrollPosition).toBeGreaterThan(0);
  const transform = () => page.locator('.canvas-space').evaluate(element => getComputedStyle(element).transform);
  const beforeNavigation = await transform();

  await preview.getByRole('link', { name: 'Open next screen' }).click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  await expect(close).toBeFocused();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await preview.getByRole('link', { name: 'Open next screen' }).click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  const nextBody = preview.locator('body');
  await nextBody.click({ position: { x: 24, y: 24 } });
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await preview.getByRole('link', { name: 'Open another canvas' }).click();
  await expect(overlay).toHaveAttribute('data-artboard-id', 'artboard-app-desktop');
  await preview.getByRole('button', { name: 'Settings', exact: true }).focus();
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-landing');
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
  await expect(original.getByRole('button', { name: 'Открыть макет в просмотре', exact: true })).toBeFocused();
  expect(await transform()).toBe(beforeNavigation);
});

test('fullscreen next follows hotspot history before the page order', async ({ design, page }) => {
  await seedArtboard(design, { width, height }, crossCanvasTarget);
  const original = await openArtboard(page, design);
  const overlay = await openFullscreen(page, original);
  const next = overlay.getByRole('button', { name: 'Следующий экран', exact: true });
  const previous = overlay.getByRole('button', { name: 'Предыдущий экран', exact: true });
  const back = overlay.getByRole('button', { name: 'Назад', exact: true });
  const heading = overlay.locator('.fullscreen-play-heading');
  const hotspot = overlay.frameLocator('iframe').getByRole('link', { name: 'Open next screen' });
  await next.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  await expect(heading).toContainText('2 / 2');
  await previous.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await hotspot.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', crossCanvasTarget);
  await back.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await expect(heading).toContainText('1 / 2');
  await next.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', crossCanvasTarget);
  await back.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await hotspot.focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(overlay).toHaveAttribute('data-artboard-id', crossCanvasTarget);
  await back.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await previous.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  await next.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await hotspot.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', crossCanvasTarget);
  await back.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
  await openFullscreen(page, original);
  await next.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
});

test('ready fullscreen Play wraps Tab and Shift+Tab within the dialog and its preview', async ({ design, page }) => {
  await seedArtboard(design);
  await setCanvasPreferences(page, 'dark', 'ru');
  const artboard = await openArtboard(page, design);
  const backgroundNotes = artboard.frameLocator('iframe').getByRole('textbox', { name: 'Notes' });
  await expect(backgroundNotes).toHaveValue('');
  const overlay = await openFullscreen(page, artboard);
  const close = overlay.getByRole('button', { name: 'Закрыть полноэкранный просмотр' });
  const preview = overlay.frameLocator('iframe');
  const action = preview.getByRole('button', { name: 'Set status' });
  const notes = preview.getByRole('textbox', { name: 'Notes' });
  const lastLink = preview.getByRole('link', { name: 'Open another canvas' });
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(action).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(notes).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(action).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(close).toBeFocused();

  for (const key of ['Shift+Tab', 'Tab']) {
    for (let step = 0; step < 6; step++) {
      await page.keyboard.press(key);
      expect(await overlay.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
    }
  }
  await lastLink.focus();
  await page.keyboard.press('Tab');
  await expect(overlay.getByRole('button', { name: 'Назад к холсту' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(overlay.locator('iframe')).toBeFocused();
  await expect(backgroundNotes).toHaveValue('');
  await close.click();
  await expect(artboard.getByRole('button', { name: 'Открыть макет в просмотре', exact: true })).toBeFocused();
});

async function watchPresentedLayout(page: Page, id: string) {
  await page.bringToFront();
  const samples = await page.evaluateHandle(id => {
    const frames: unknown[] = [];
    const onFrame = () => {
      const overlay = document.querySelector('[data-testid="fullscreen-play-overlay"]');
      if (overlay?.getAttribute('data-artboard-id') === id && getComputedStyle(overlay).visibility === 'visible') {
        const frame = Array.from(overlay.querySelectorAll('iframe'))
          .find(element => !element.closest('[inert], [hidden]'));
        const stage = overlay.querySelector('.fullscreen-play-stage');
        frames.push({
          rect: frame?.getBoundingClientRect().toJSON(),
          zoom: frame?.currentCSSZoom,
          scale: frame?.parentElement && getComputedStyle(frame.parentElement).transform,
          scroll: stage && [stage.scrollLeft, stage.scrollTop],
          hasLoading: Boolean(overlay.querySelector('.preview-loading')),
        });
      }
      if (frames.length < 16) requestAnimationFrame(onFrame);
    };
    requestAnimationFrame(onFrame);
    return frames;
  }, id);
  return async () => {
    await expect.poll(() => samples.evaluate(frames => frames.length)).toBe(16);
    const frames = await samples.jsonValue();
    await samples.dispose();
    expect(frames[0]).toMatchObject({ rect: { width: expect.any(Number) }, zoom: expect.any(Number), scroll: [0, 0], hasLoading: false });
    for (const frame of frames) expect(frame).toEqual(frames[0]);
    return frames[0];
  };
}

async function holdPreviewRequest(page: Page, path: string, response?: { body: Buffer; contentType: string }) {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(path, async route => {
    await held;
    if (response) await route.fulfill(response);
    else await route.continue();
  }, { times: 1 });
  return { request: () => page.waitForRequest(path, { timeout: 10_000 }), release };
}

async function insertFullscreenContent(page: Page, markup: string) {
  await page.route('**/renders/**/src/fullscreen.html', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('<h1>Prototype', markup + '<h1>Prototype') });
  }, { times: 1 });
}

async function expectSolidPixels(page: Page, clip: { x: number; y: number; width: number; height: number }, rgb: number[]) {
  const png = await page.screenshot({ clip, scale: 'css' });
  const { channels } = await sharp(png).removeAlpha().stats();
  expect(channels.map(channel => [channel.min, channel.max])).toEqual(rgb.map(value => [value, value]));
}

for (const theme of ['light', 'dark'] as const) {
  test(`pending fullscreen header controls keep separate bounds in ${theme} at 390px and 320px`, async ({ design, page }) => {
    await seedArtboard(design);
    await setCanvasPreferences(page, theme, 'ru');
    const artboard = await openArtboard(page, design);
    const held = await holdPreviewRequest(page, '**/renders/**/src/fullscreen.html');
    const overlay = page.getByTestId('fullscreen-play-overlay');
    try {
      await artboard.locator('.artboard-paper').hover();
      await Promise.all([held.request(), artboard.getByRole('button', { name: 'Открыть макет в просмотре' }).click()]);
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 740 });
        await expect(overlay.getByRole('status')).toHaveText('Загрузка предпросмотра…');
        const boxes = await overlay.locator('header button, header strong, header small:not([role]), .fullscreen-play-status, [role="status"]').evaluateAll(elements =>
          elements.map(element => {
            const { left, right, top, bottom, width } = element.getBoundingClientRect();
            return { label: element.textContent || element.getAttribute('aria-label'), left, right, top, bottom, width };
          }));
        expect(boxes).toHaveLength(8);
        for (const [index, box] of boxes.entries()) {
          expect(box.width, box.label ?? '').toBeGreaterThan(0);
          expect(box.left).toBeGreaterThanOrEqual(0);
          expect(box.right).toBeLessThanOrEqual(width);
          for (const other of boxes.slice(index + 1)) {
            expect(box.right <= other.left || other.right <= box.left || box.bottom <= other.top || other.bottom <= box.top,
              `${width}px: ${box.label} overlaps ${other.label}`).toBe(true);
          }
        }
      }
    } finally { held.release(); }
  });
}

const startupError = "throw new Error('Test initialization error');";
const throwingHandler = `() => { ${startupError} }`;
for (const [failure, event, handler] of [
  ['a DOMContentLoaded script error', 'DOMContentLoaded', throwingHandler],
  ['a click script error', 'click', throwingHandler],
  ['a load script error', 'load', throwingHandler],
  ['an immediate async load rejection', 'load', `async ${throwingHandler}`],
  ['an async load rejection after a resolved await', 'load', `async () => { await Promise.resolve(); ${startupError} }`],
] as const) {
  test(`fullscreen Play surfaces ${failure} during startup with an eager WebP`, async ({ design, page }) => {
    await seedArtboard(design);
    const artboard = await openArtboard(page, design);
    const asset = '**/preview-avatar.webp?held';
    const held = await holdPreviewRequest(page, asset, {
      contentType: 'image/webp', body: await readFile(join(design.projectRoot, 'src/preview-avatar.webp')),
    });
    await insertFullscreenContent(page, `
      <img src="preview-avatar.webp?held" loading="eager" alt="Held image">
      <script>${event === 'load' ? 'window' : 'document'}.addEventListener('${event}', ${handler}, {once:true});</script>`);
    const overlay = page.getByTestId('fullscreen-play-overlay');
    const wasPresented = await page.evaluateHandle(() => {
      let presented = false;
      const observer = new MutationObserver(() => {
        presented ||= Boolean(document.querySelector('.fullscreen-play-frame:not([inert]) iframe'));
      });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['inert'] });
      return () => { observer.disconnect(); return presented; };
    });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await artboard.locator('.artboard-paper').hover();
      await Promise.all([held.request(), artboard.getByRole('button', { name: 'Открыть макет в просмотре' }).click()]);
      if (event !== 'DOMContentLoaded') {
        const live = overlay.frameLocator('[data-preview-layer="current"] iframe');
        await expect(live.getByAltText('Held image')).toHaveJSProperty('complete', false);
        const action = live.getByRole('button', { name: 'Set status' });
        await action.focus();
        await expect(overlay.locator('iframe')).toBeFocused();
        if (event === 'load') held.release();
        else await action.click();
      }
      await expect(overlay.getByText('Превью недоступно', { exact: true })).toBeVisible({ timeout: 5000 });
      await expect(overlay.locator('iframe')).toHaveCount(0);
      await expect(overlay.getByRole('button', { name: 'Закрыть полноэкранный просмотр' })).toBeFocused();
      expect(await wasPresented.evaluate(read => read())).toBe(event !== 'DOMContentLoaded');
      expect(errors).toEqual(['Test initialization error']);
    } finally { held.release(); }
  });
}

test('fullscreen Play keeps a rejected scenario interactive while an eager WebP is pending', async ({ design, page }) => {
  await seedArtboard(design);
  const artboard = await openArtboard(page, design);
  const held = await holdPreviewRequest(page, '**/preview-avatar.webp?held', {
    contentType: 'image/webp', body: await readFile(join(design.projectRoot, 'src/preview-avatar.webp')),
  });
  await insertFullscreenContent(page, `
    <img src="preview-avatar.webp?held" loading="eager" alt="Held image">
    <output id="scenario-state"></output>
    <button onclick="window.__HELPRA_SCENARIO_READY__ = Promise.reject(new Error('Test late scenario'))">Replace scenario</button>
    <script>
      const state = document.querySelector('#scenario-state');
      const initial = window.__HELPRA_SCENARIO_READY__ = new Promise((_, reject) => setTimeout(() => {
        state.textContent = 'Rejected';
        reject(new Error('Test scenario rejection'));
      }, 2000));
      addEventListener('unhandledrejection', event => { if (event.promise === initial) state.textContent = 'Unhandled'; });
    </script>`);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  try {
    const [, overlay] = await Promise.all([held.request(), openFullscreen(page, artboard)]);
    const live = overlay.frameLocator('[data-preview-layer="current"] iframe');
    await expect(live.locator('#scenario-state')).toHaveText('Rejected', { timeout: 5000 });
    await expect(live.getByAltText('Held image')).toHaveJSProperty('complete', false);
    const notes = live.getByRole('textbox', { name: 'Notes' });
    await notes.fill('Still interactive', { timeout: 3000 });
    await live.getByRole('button', { name: 'Replace scenario' }).click();
    await live.getByRole('button', { name: 'Set status' }).click();
    await expect(live.locator('#status')).toHaveText('Clicked');
    held.release();
    await expect(live.getByAltText('Held image')).toHaveJSProperty('naturalWidth', 32);
    await expect(notes).toHaveValue('Still interactive');
    await expect(live.locator('#scenario-state')).toHaveText('Rejected');
    await expect(overlay.getByText('Превью недоступно', { exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { held.release(); }
});

const actionError = "throw new Error('Test action error');";
for (const [failure, action, diagnostic] of [
  ['a post-load action error', actionError, 'Preview script error.'],
  ['an async post-load action error', `(async () => { await Promise.resolve(); ${actionError} })()`, 'Unhandled promise rejection in preview.'],
] as const) {
  test(`fullscreen Play keeps Notes and reports ${failure}`, async ({ design, page }) => {
    await seedArtboard(design);
    const artboard = await openArtboard(page, design);
    await insertFullscreenContent(page, `<button onclick="${action}">Fail action</button>`);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const overlay = await openFullscreen(page, artboard);
    const live = overlay.frameLocator('[data-preview-layer="current"] iframe');
    const notes = live.getByRole('textbox', { name: 'Notes' });
    await expect.poll(() => notes.evaluate(input => input.ownerDocument.readyState)).toBe('complete');
    await notes.fill('Keep these notes');
    await live.getByRole('button', { name: 'Fail action' }).click();
    await expect(overlay.getByRole('status')).toHaveText(diagnostic);
    await expect(notes).toHaveValue('Keep these notes', { timeout: 3000 });
    await live.getByRole('button', { name: 'Set status' }).click();
    await expect(live.locator('#status')).toHaveText('Clicked');
    await expect(overlay.getByText('Превью недоступно', { exact: true })).toHaveCount(0);
    expect(errors).toEqual(['Test action error']);
  });
}

for (const loading of ['lazy', 'eager'] as const) {
  test(`fullscreen Play stays interactive while ${loading} WebP remains pending`, async ({ design, page }) => {
    await seedArtboard(design);
    const errors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', error => errors.push(error.message));
    const artboard = await openArtboard(page, design);
    // Add a second image to the fullscreen response after the canvas has loaded its own document.
    const asset = '**/preview-avatar.webp?deferred';
    let requests = 0;
    page.on('request', request => { if (request.url().endsWith('preview-avatar.webp?deferred')) requests++; });
    const held = await holdPreviewRequest(page, asset, {
      contentType: 'image/webp', body: await readFile(join(design.projectRoot, 'src/preview-avatar.webp')),
    });
    const style = `position:absolute;right:2px;top:${loading === 'lazy' ? 100000 : 2}px`;
    await insertFullscreenContent(page, `<img id="deferred" loading="${loading}" src="preview-avatar.webp?deferred" style="${style}" width="32" height="32">`);
    const overlay = page.getByTestId('fullscreen-play-overlay');
    const preview = overlay.frameLocator('iframe');
    try {
      await artboard.locator('.artboard-paper').hover();
      await artboard.getByRole('button', { name: 'Открыть макет в просмотре' }).click();
      const image = preview.locator('#deferred');
      await expect(image).toBeAttached();
      await expect(overlay).toHaveAttribute('data-artboard-id', artboardId, { timeout: 4000 });
      await expect(image).toHaveJSProperty('complete', false);
      expect(requests).toBe(loading === 'lazy' ? 0 : 1);
      await preview.getByRole('button', { name: 'Set status' }).click();
      await expect(preview.locator('#status')).toHaveText('Clicked');
      await preview.getByRole('textbox').fill('Live');
      await expect(preview.getByRole('textbox')).toHaveValue('Live');
      if (loading === 'lazy') {
        await image.scrollIntoViewIfNeeded();
        held.release();
        await expect(image).toHaveJSProperty('naturalWidth', 32);
      }
      await preview.getByRole('link', { name: 'Open next screen' }).click();
      await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
      expect(errors).toEqual([]);
    } finally { held.release(); }
  });
}

for (const dpr of [1, 1.25, 2]) {
  test(`fullscreen Play presents only ready frames at their final layout at DPR ${dpr}`, async ({ design }, info) => {
    await seedArtboard(design, { width, height }, crossCanvasTarget, '#339977');
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      for (const [theme, viewport] of [['dark', fittedWindow], ['light', actualSizeWindow]] as const) {
        const context = await browser.newContext({ deviceScaleFactor: dpr, viewport });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
        page.on('pageerror', error => errors.push(error.message));
        const reference = await context.newPage();
        await reference.setContent(probe);
        await setCanvasPreferences(page, theme, 'ru');
        const artboard = await openArtboard(page, design);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const camera = page.locator('.canvas-space');
        const before = await camera.getAttribute('style');
        const overlay = page.getByTestId('fullscreen-play-overlay');
        const first = await watchPresentedLayout(page, artboardId);
        const open = await holdPreviewRequest(page, '**/renders/**/src/fullscreen.html');
        try {
          await artboard.locator('.artboard-paper').hover();
          await Promise.all([
            open.request(),
            artboard.getByRole('button', { name: 'Открыть макет в просмотре', exact: true }).click(),
          ]);
          await expect(overlay.getByRole('status')).toHaveText('Загрузка предпросмотра…');
          await expect(overlay.getByRole('button', { name: 'Закрыть полноэкранный просмотр' })).toBeVisible();
          const staging = overlay.locator('[data-preview-layer="staging"]');
          await expect(staging).toHaveAttribute('inert', '');
          await expect(staging).toHaveCSS('opacity', '0');
          const backdrop = theme === 'dark' ? 'rgb(29, 29, 29)' : 'rgb(232, 227, 218)';
          await expect(overlay).toHaveCSS('background-color', backdrop);
          await expect(overlay).toHaveCSS('border-width', '0px');
          const stage = await overlay.locator('.fullscreen-play-stage').boundingBox();
          const header = await overlay.locator('.fullscreen-play-bar').boundingBox();
          const dialog = await overlay.boundingBox();
          if (!stage || !header || !dialog) throw new Error('Missing fullscreen geometry');
          expect(stage.y).toBeCloseTo(header.y + header.height, 2);
          expect(stage.y + stage.height).toBeCloseTo(dialog.y + dialog.height, 2);
          expect(stage.width).toBeCloseTo(dialog.width, 2);
          // Sample the entire stage below the loading caption, including the staged paper and its shadow.
          await expectSolidPixels(page, { x: 0, y: Math.ceil(stage.y) + 60, width: Math.floor(stage.width),
            height: Math.floor(stage.height) - 61 }, theme === 'dark' ? [29, 29, 29] : [232, 227, 218]);
          await expect(artboard).toBeVisible();
        } finally {
          open.release();
        }
        await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
        await expect(overlay.getByText('Загрузка предпросмотра…', { exact: true })).toHaveCount(0);
        const frame = overlay.frameLocator('iframe');
        await expect(frame.getByRole('heading', { name: 'Prototype' })).toBeVisible();
        await expect(frame.getByRole('img', { name: 'Avatar' })).toHaveJSProperty('naturalWidth', 32);
        const entry = await first();
        const atActualSize = theme === 'light';
        await expectNativeContrast(page, reference, await expectNativeLayout(overlay, dpr, atActualSize, { width, height }));

        const action = frame.getByRole('button', { name: 'Set status' });
        await action.hover();
        await expect(action).toHaveCSS('outline-style', 'solid');
        await action.click();
        await expect(frame.locator('#status')).toHaveText('Clicked');
        await frame.getByRole('textbox', { name: 'Notes' }).fill('Draft');
        await expect(frame.getByRole('textbox', { name: 'Notes' })).toHaveValue('Draft');
        await expectNativeLayout(overlay, dpr, atActualSize, { width, height });

        const next = await watchPresentedLayout(page, crossCanvasTarget);
        const change = await holdPreviewRequest(page, '**/renders/**/src/fullscreen-next.html');
        const link = overlay.frameLocator('iframe').getByRole('link', { name: 'Open next screen' });
        try {
          const point = await commentTargetPoint(link);
          await Promise.all([change.request(), page.mouse.click(point.x, point.y)]);
          await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
          const paper = await overlay.locator('.fullscreen-play-frame[inert] .fullscreen-play-paper').boundingBox();
          if (!paper) throw new Error('Missing staged destination');
          await expectSolidPixels(page, { x: Math.floor(paper.x + paper.width / 2), y: Math.floor(paper.y + paper.height / 2),
            width: 12, height: 12 }, [51, 153, 119]);
          await expect(overlay.locator('iframe:not([tabindex="-1"])').contentFrame().getByRole('heading', { name: 'Prototype' })).toBeVisible();
        } finally {
          change.release();
        }
        await expect(overlay).toHaveAttribute('data-artboard-id', crossCanvasTarget);
        const destination = await next();
        await expect(overlay.frameLocator('iframe').getByRole('heading', { name: 'Next screen' })).toBeVisible();
        const stage = await overlay.locator('.fullscreen-play-stage').boundingBox();
        const iframe = await overlay.locator('iframe').boundingBox();
        if (!stage || !iframe) throw new Error('Missing destination layout');
        const expectedZoom = Math.min(1, (stage.width - 48) / 640, (stage.height - 48) / 460);
        expect(iframe.width).toBeCloseTo(640 * expectedZoom, 1);
        expect(iframe.height).toBeCloseTo(460 * expectedZoom, 1);
        await expectNativeContrast(page, reference, { ...iframe, zoom: expectedZoom });
        await page.keyboard.press('Escape');
        await expect(overlay).toHaveCount(0);
        await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-landing');
        expect(await camera.getAttribute('style')).toBe(before);
        expect(errors).toEqual([]);
        await info.attach(theme, { body: JSON.stringify({ entry, destination }), contentType: 'application/json' });
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
}

test('fullscreen Play allows pointer cancel and times out before the iframe loads', async ({ design, page }) => {
  await seedArtboard(design);
  await setCanvasPreferences(page, 'dark', 'ru');
  const artboard = await openArtboard(page, design);
  const overlay = page.getByRole('dialog', { name: /^Полноэкранный просмотр/ });
  const close = overlay.getByRole('button', { name: 'Закрыть полноэкранный просмотр' });
  const trigger = artboard.getByRole('button', { name: 'Открыть макет в просмотре', exact: true });
  await page.clock.install();
  for (const cancel of [true, false]) {
    const held = await holdPreviewRequest(page, '**/renders/**/src/fullscreen.html');
    try {
      await artboard.locator('.artboard-paper').hover();
      await Promise.all([held.request(), trigger.click()]);
      await expect(overlay.getByRole('status')).toHaveText('Загрузка предпросмотра…');
      await expect(overlay.locator('[data-preview-layer="staging"]')).toHaveCSS('opacity', '0');
      await expect(overlay).toHaveCSS('background-color', 'rgb(29, 29, 29)');
      await expect(close).toBeFocused();
      if (!cancel) {
        await page.clock.fastForward(fullscreenPlayLoadTimeoutMs);
        await expect(overlay.getByText('Превью недоступно', { exact: true })).toBeVisible();
        await expect(overlay.locator('iframe')).toHaveCount(0);
        await page.keyboard.press('Shift+Tab');
        await expect(overlay.getByRole('button', { name: 'Следующий экран' })).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(close).toBeFocused();
      }
      await close.click();
      await expect(overlay).toHaveCount(0);
      await expect(artboard).toBeVisible();
    } finally {
      held.release();
    }
  }
});

test('pending fullscreen Play keeps Shift+Tab and Enter away from editor actions', async ({ design, page }) => {
  await seedArtboard(design);
  await setCanvasPreferences(page, 'dark', 'ru');
  const artboard = await openArtboard(page, design);
  const held = await holdPreviewRequest(page, '**/renders/**/src/fullscreen.html');
  const overlay = page.getByTestId('fullscreen-play-overlay');
  const close = overlay.getByRole('button', { name: 'Закрыть полноэкранный просмотр' });
  try {
    await artboard.locator('.artboard-paper').hover();
    await Promise.all([
      held.request(),
      artboard.getByRole('button', { name: 'Открыть макет в просмотре', exact: true }).click(),
    ]);
    await expect(close).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(overlay.getByRole('button', { name: 'Назад к холсту' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(overlay).toHaveCount(0);
    await expect(page.getByTestId('ghost-placement-catcher')).toHaveCount(0);
  } finally {
    held.release();
  }
});

async function removeArtboard(design: DesignScenario, id: string) {
  const { client, workingCopyId } = design;
  const current = await client.operation('design_get_context', { workingCopyId }, contextSchema);
  const receipt = await client.operation('design_mutate_topology', {
    workingCopyId, operationId: randomUUID(), expectedRevision: current.contentRevision,
    kind: 'delete', entity: 'artboard', id,
  }, applySchema);
  const trash = await client.operation('design_list_trash', { workingCopyId }, trashListSchema);
  const entry = trash.items.find(item => item.entityId === id);
  if (!entry) throw new Error('Deleted artboard is missing from trash');
  return () => client.operation('design_restore_entity', {
    workingCopyId, operationId: randomUUID(), expectedRevision: receipt.contentRevision,
    expectedVisibilityVersion: trash.visibilityVersion, expectedVersion: entry.version, trashId: entry.trashId,
  }, restoreEntityResultSchema);
}

test('fullscreen Play skips deleted history and clears a deleted current screen', async ({ design, page }) => {
  await seedArtboard(design);
  await setCanvasPreferences(page, 'light', 'ru');
  const artboard = await openArtboard(page, design);
  const overlay = await openFullscreen(page, artboard);
  const link = overlay.frameLocator('iframe').getByRole('link', { name: 'Open next screen' });
  await link.click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);

  const restoreHistory = await removeArtboard(design, artboardId);
  await expect(artboard).toHaveCount(0);
  const back = overlay.getByRole('button', { name: 'Назад', exact: true });
  await back.click();
  await expect(back).toHaveCount(0);
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  const diagnostic = overlay.getByRole('status').filter({ hasText: 'больше не найден' });
  await expect(diagnostic).toBeVisible();
  expect(await diagnostic.evaluate(element => {
    const dialog = element.closest('dialog:modal');
    const { x, y, width, height } = element.getBoundingClientRect();
    return Boolean(dialog && element.contains(document.elementFromPoint(x + width / 2, y + height / 2)));
  })).toBe(true);
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const message = nodes.find(node => !node.ignored && node.role?.value === 'StaticText'
    && String(node.name?.value).includes('больше не найден'));
  expect(message).toBeDefined();
  function insideStatus(parentId: string | undefined): boolean {
    const parent = nodes.find(node => node.nodeId === parentId);
    if (!parent) return false;
    return (parent.role?.value === 'status' && !parent.ignored) || insideStatus(parent.parentId);
  }
  expect(insideStatus(message?.parentId)).toBe(true);
  await cdp.detach();
  await restoreHistory();
  await expect(artboard).toBeVisible();

  const restoreCurrent = await removeArtboard(design, targetId);
  await expect(overlay).toHaveCount(0);
  await restoreCurrent();
  await expect(board(page, targetId)).toBeVisible();
  await expect(overlay).toHaveCount(0);
  await openFullscreen(page, artboard);
});

async function watchResizePaint(page: Page, rate: number) {
  const session = await page.context().newCDPSession(page);
  const frames: Array<{ width: number; png: Buffer }> = [];
  session.on('Page.screencastFrame', ({ data, sessionId, metadata }) => {
    void session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    if (!frames[0] || metadata.deviceWidth < frames[0].width / 2) {
      frames.push({ width: metadata.deviceWidth, png: Buffer.from(data, 'base64') });
    }
  });
  await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  await expect.poll(() => frames.length).toBeGreaterThan(0);
  if (rate > 1) await session.send('Emulation.setCPUThrottlingRate', { rate });
  return async () => {
    await expect.poll(() => frames.length).toBeGreaterThan(1);
    await session.send('Page.stopScreencast');
    if (rate > 1) await session.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await session.detach();
    const resized = frames[1];
    if (!resized) throw new Error('Missing first resized paint');
    return resized.png;
  };
}

for (const { dpr, rate } of [{ dpr: 1, rate: 1 }, { dpr: 1, rate: 4 }, { dpr: 1.25, rate: 1 }, { dpr: 2, rate: 1 }]) {
  test(`fullscreen Play resizes before its first narrow frame at DPR ${dpr}, CPU throttle ${rate}×`, async ({ design }, info) => {
    const size = { width: 914, height: 591 };
    await seedArtboard(design, size, targetId, '#339977');
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      for (const theme of ['dark', 'light'] as const) {
        // Resize the browser window itself and capture its native compositor surface.
        const page = await browser.newPage({ viewport: null });
        const windowSession = await page.context().newCDPSession(page);
        const { windowId } = await windowSession.send('Browser.getWindowForTarget');
        await windowSession.send('Browser.setContentsSize', { windowId, width: 1440, height: 900 });
        // Fractional display scaling can round the starting native window bounds.
        await expect.poll(async () => Math.abs(await page.evaluate(() => innerWidth) - 1440))
          .toBeLessThanOrEqual(dpr % 1 ? 2 : 0);
        await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBe(dpr);
        await setCanvasPreferences(page, theme, 'ru');
        const overlay = await openFullscreen(page, await openArtboard(page, design));
        const iframe = overlay.locator('iframe');
        await expect(iframe.contentFrame().getByRole('heading', { name: 'Prototype' })).toBeVisible();
        expect((await iframe.boundingBox())?.width).toBeCloseTo(size.width);
        const samples = await overlay.evaluateHandle(element => {
          const frames: Array<{ stage: number; width: number; x: number; zoom: number }> = [];
          const stage = element.querySelector('.fullscreen-play-stage');
          const frame = element.querySelector('iframe');
          if (!stage || !frame) throw new Error('Missing fullscreen frame');
          const sample = () => {
            const stageWidth = stage.getBoundingClientRect().width;
            if (stageWidth <= 500) {
              const { width, x } = frame.getBoundingClientRect();
              frames.push({ stage: stageWidth, width, x, zoom: frame.currentCSSZoom });
            }
            if (frames.length < 8) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
          return frames;
        });
        const readFirstPaint = await watchResizePaint(page, rate);
        await windowSession.send('Browser.setContentsSize', { windowId, width: 500 });
        await expect.poll(() => samples.evaluate(frames => frames.length)).toBe(8);
        const frames = await samples.jsonValue();
        await samples.dispose();
        expect(frames[0]?.stage).toBe(500);
        expect(frames[0]?.width).toBeCloseTo(452, 1);
        expect(frames[0]?.x).toBeCloseTo(24, 1);
        for (const frame of frames) expect(frame).toEqual(frames[0]);
        const firstPaint = await readFirstPaint();
        const { data, info: raster } = await sharp(firstPaint).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        const row = Math.floor(raster.height * 0.57) * raster.width * raster.channels;
        const painted: number[] = [];
        for (let pixel = row; pixel < row + raster.width * raster.channels; pixel += raster.channels) {
          if (data[pixel] === 0x33 && data[pixel + 1] === 0x99 && data[pixel + 2] === 0x77) {
            painted.push((pixel - row) / raster.channels);
          }
        }
        const physical = raster.width / 500;
        const sample = { frames, rasterWidth: raster.width, color: [painted[0], painted.at(-1)], pixels: painted.length };
        await info.attach(theme, { body: JSON.stringify(sample), contentType: 'application/json' });
        try {
          expect(Math.abs(painted.length - 452 * physical)).toBeLessThan(2);
          expect(painted[0]).toBeCloseTo(24 * physical, 0);
          expect(painted.at(-1)).toBeCloseTo(476 * physical - 1, 0);
        } catch (error) {
          await info.attach(`${theme} first resized paint`, { body: firstPaint, contentType: 'image/png' });
          throw error;
        }
        await windowSession.detach();
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
}

test('fullscreen Back works from the document and ignores repeated iframe keydown', async ({ design, page }) => {
  await seedArtboard(design);
  await design.stop();
  const landing = join(design.projectRoot, 'src/landing.html');
  await writeFile(landing, (await readFile(landing, 'utf8')).replace('</body>',
    '<a href="#artboard:artboard-app-desktop">Open third screen</a></body>'));
  await design.restart();
  const overlay = await openFullscreen(page, await openArtboard(page, design));
  const preview = overlay.frameLocator('iframe');
  await preview.getByRole('link', { name: 'Open next screen' }).click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  await expect(overlay.getByRole('button', { name: 'Закрыть полноэкранный просмотр' })).toBeFocused();

  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    document.body.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true,
    }));
  });
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
  await preview.getByRole('link', { name: 'Open next screen' }).click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  await preview.getByRole('link', { name: 'Open third screen' }).click();
  await expect(overlay).toHaveAttribute('data-artboard-id', 'artboard-app-desktop');
  await preview.getByRole('button', { name: 'Settings', exact: true }).evaluate(button => {
    const key = { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true };
    button.dispatchEvent(new KeyboardEvent('keydown', key));
    button.dispatchEvent(new KeyboardEvent('keydown', { ...key, repeat: true }));
  });
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  await overlay.getByRole('button', { name: 'Назад', exact: true }).click();
  await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
});

test('fullscreen history shortcuts leave plaintext and shadow editors focused', async ({ design, page }) => {
  await seedArtboard(design);
  const overlay = await openFullscreen(page, await openArtboard(page, design));
  const preview = overlay.frameLocator('iframe');
  await preview.getByRole('link', { name: 'Open next screen' }).click();
  await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
  await expect(overlay.getByRole('button', { name: 'Назад', exact: true })).toBeVisible();
  await preview.locator('body').evaluate(body => {
    const plaintext = document.createElement('div');
    plaintext.contentEditable = 'plaintext-only';
    plaintext.id = 'plaintext-editor';
    const host = document.createElement('div');
    const nested = document.createElement('div');
    nested.contentEditable = 'true';
    nested.id = 'shadow-editor';
    host.attachShadow({ mode: 'open' }).append(nested);
    body.append(plaintext, host);
  });
  for (const id of ['plaintext-editor', 'shadow-editor']) {
    const editor = preview.locator('#' + id);
    await editor.evaluate(element => element.addEventListener('keydown', event => {
      if (event instanceof KeyboardEvent && event.altKey) {
        element.setAttribute('data-last-shortcut', `${event.key}:${event.defaultPrevented}`);
      }
    }));
    await editor.focus();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(editor).toHaveAttribute('data-last-shortcut', 'ArrowLeft:false');
    await page.keyboard.press('Alt+ArrowRight');
    await expect(editor).toHaveAttribute('data-last-shortcut', 'ArrowRight:false');
    await page.keyboard.type('Editable text');
    await expect(editor).toHaveText('Editable text');
    await expect(editor).toBeFocused();
    await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
    await expect(overlay.locator('.fullscreen-play-frame[inert]')).toHaveCount(0);
  }
});

for (const language of ['ru', 'en'] as const) {
  for (const theme of ['dark', 'light'] as const) {
    test(`fullscreen header rings stay 1px in normal and forced colors in ${theme} ${language}`, async ({ design, page }) => {
      await setCanvasPreferences(page, theme, language);
      await seedArtboard(design);
      const frame = await openArtboard(page, design);
      const play = frame.getByRole('button', { name: /Открыть макет в просмотре|Play artboard/ });
      await play.press('Enter');
      const overlay = page.getByTestId('fullscreen-play-overlay');
      await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
      await overlay.frameLocator('iframe').getByRole('link', { name: 'Open next screen' }).press('Enter');
      await expect(overlay).toHaveAttribute('data-artboard-id', targetId);
      const buttons = overlay.locator('.fullscreen-play-bar button');
      await expect(buttons).toHaveCount(5);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 800 });
        await page.emulateMedia({ forcedColors: 'none' });
        for (const button of await buttons.all()) {
          await button.focus();
          await expect(button).toHaveCSS('box-shadow', /^rgba?\([^)]+\) 0px 0px 0px 1px$/);
          await expect(button).toHaveCSS('outline-color', 'rgba(0, 0, 0, 0)');
        }
        await page.emulateMedia({ forcedColors: 'active' });
        for (const button of await buttons.all()) {
          await button.focus();
          await expect(button).toHaveCSS('outline-width', '1px');
          await expect(button).toHaveCSS('outline-style', 'solid');
        }
      }
    });

    test(`fullscreen C01 header and live focus cycle in ${theme} ${language}`, async ({ design, page }, info) => {
      await setCanvasPreferences(page, theme, language);
      await design.client.operation('design_set_artboard_approval', {
        workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
        artboardIds: [artboardId], status: 'approved',
      }, z.object({ reviewSequence: z.number() }));
      await openArtboard(page, design);
      const overlay = page.getByTestId('fullscreen-play-overlay');
      const next = overlay.getByRole('button', { name: /Следующий экран|Next screen/ });
      const previous = overlay.getByRole('button', { name: /Предыдущий экран|Previous screen/ });
      const close = overlay.getByRole('button', { name: /Закрыть полноэкранный просмотр|Exit fullscreen play/ });
      const back = overlay.getByRole('button', { name: /Назад к холсту|Back to canvas/ });
      const nav = page.getByTestId('canvas-nav-panel');
      const opener = nav.locator('.canvas-nav-artboard-btn').first();
      for (const width of [1440, 640, 390]) {
        await page.setViewportSize({ width, height: 800 });
        if (!await nav.isVisible()) await page.locator('.canvas-breadcrumb-trigger').click();
        await opener.click({ button: 'right' });
        await page.getByRole('menuitem', { name: /Просмотр макета|Play artboard/ }).click();
        await expect(overlay).toHaveAttribute('data-artboard-id', artboardId);
        await expect(overlay.getByTestId('fullscreen-play-status')).toHaveText(language === 'ru' ? 'Одобрено' : 'Approved');
        await expect(back).toBeVisible();
        await expect(overlay.locator('.fullscreen-play-heading small')).toHaveText('1 / 2');
        await next.click();
        await expect(overlay.getByText('2 / 2', { exact: true })).toBeVisible();
        await previous.click();
        await expect(overlay.getByText('1 / 2', { exact: true })).toBeVisible();
        await expect(overlay.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
        const heading = overlay.locator('.fullscreen-play-heading');
        const [title, counter, header] = await Promise.all([
          heading.locator('strong').boundingBox(), heading.locator('small').boundingBox(),
          overlay.locator('header').boundingBox(),
        ]);
        if (!title || !counter || !header) throw new Error('Missing fullscreen header geometry');
        expect(Math.abs(title.y + title.height / 2 - counter.y - counter.height / 2)).toBeLessThan(1);
        expect(counter.x).toBeGreaterThan(title.x);
        expect(await overlay.locator('header').evaluate(bar => bar.scrollWidth <= bar.clientWidth)).toBe(true);
        await overlay.screenshot({ path: info.outputPath(`fullscreen-${width}.png`) });

        await close.focus();
        for (const key of ['Tab', 'Shift+Tab']) {
          let visitedPreview = false;
          for (let i = 0; i < 12; i++) {
            await page.keyboard.press(key);
            const focus = await overlay.evaluate(dialog => ({
              contained: dialog.contains(document.activeElement),
              preview: document.activeElement instanceof HTMLIFrameElement,
            }));
            expect(focus.contained, `${width} ${key} ${i + 1}`).toBe(true);
            visitedPreview ||= focus.preview;
          }
          expect(visitedPreview, key).toBe(true);
        }
        if (width === 1440) await back.click();
        else if (width === 640) await close.click();
        else await page.keyboard.press('Escape');
        await expect(overlay).toHaveCount(0);
        await expect(opener).toBeFocused();
      }
    });
  }
}
