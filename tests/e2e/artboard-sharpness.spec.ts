import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Locator, type Page, type TestInfo } from '@playwright/test';
import { artboardSchema } from '../../src/contracts/project.js';
import { artboardZoomSettleMs } from '../../src/ui/useArtboardRenderZoom.js';
import { board, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { wheelDeltaForZoom } from '../ui/wheel-zoom.js';
import { declaredPreviewViewport, edgeContrast, readPreviewViewport } from './artboard-compositor.js';
import { expect, test, type DesignScenario } from './fixture.js';

const artboards = [
  { file: 'desktop', id: 'artboard-landing-desktop', theme: 'dark', width: 1440, height: 810 },
  { file: 'mobile', id: 'artboard-landing-mobile', theme: 'light', width: 391, height: 811 },
] as const;
const playArtboards = [{ ...artboards[0], width: 390, height: 844 }, artboards[1]];
const detailArtboards = [{ ...artboards[0], width: 913, height: 591 }, artboards[1]];
const detailDesktop = { ...artboards[0], id: 'artboard-app-desktop', canvas: 'app' };
const scales = [0.5, 0.75, 0.85, 1, 1.25, 1.5, 2];
const viewport = { width: 1344, height: 896 };
const probe = `<!doctype html><meta charset="utf-8">
  <style>html,body{margin:0;background:black;color:white}svg{display:block;margin:32px}</style>
  <svg width="128" height="128" xmlns="http://www.w3.org/2000/svg" aria-label="Contrast probe">
    <rect width="128" height="128" fill="white"/>
    ${Array.from({ length: 16 }, (_, index) =>
      `<rect x="${index * 8}" width="4" height="128" fill="black"/>`).join('')}
  </svg>
  <p>Live preview text</p>`;

interface ContrastArtboard {
  id: string;
  file: string;
  width: number;
  height: number;
  theme: 'dark' | 'light';
  canvas?: string;
  approved?: boolean;
}

async function seedContrastArtboards(design: DesignScenario, boards: readonly ContrastArtboard[] = artboards, html = probe) {
  await design.stop();
  for (const { canvas = 'landing', file, theme, width, height, approved } of boards) {
    const path = join(design.projectRoot, 'canvases', canvas, 'pages/main/artboards', file, 'artboard.json');
    const artboard = artboardSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    await writeFile(path, JSON.stringify({
      ...artboard, theme, viewport: { width, height }, borderRadius: 16,
      ...(approved && { approval: { status: 'approved', updatedAt: '2026-01-01T00:00:00.000Z' } }),
      entrypoint: { kind: 'html', path: 'src/contrast.html' },
    }));
  }
  await writeFile(join(design.projectRoot, 'src/contrast.html'), html);
  await design.restart();
}

function readCamera(page: Page) {
  return page.locator('.canvas-space').evaluate(element => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(element).transform);
    return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
}

async function bounds(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error('Missing preview bounds');
  return rect;
}

async function panTo(page: Page, frame: Locator, x: number, y: number, zoom: number) {
  const surface = page.locator('.workspace');
  const origin = await bounds(surface);
  const before = await readCamera(page);
  await surface.dispatchEvent('wheel', {
    ctrlKey: true, deltaY: wheelDeltaForZoom(before.zoom, zoom),
    clientX: origin.x, clientY: origin.y,
  });
  await expect.poll(async () => (await readCamera(page)).zoom).toBeCloseTo(zoom, 4);
  const actual = await bounds(frame);
  const camera = await readCamera(page);
  const deltaX = actual.x - x;
  const deltaY = actual.y - y;
  await surface.dispatchEvent('wheel', { deltaX, deltaY });
  await expect.poll(async () => {
    const after = await readCamera(page);
    return Math.hypot(after.x - camera.x + deltaX, after.y - camera.y + deltaY);
  }).toBeLessThan(0.01);
}

function artboardContrast(page: Page, x: number, y: number, zoom: number) {
  return edgeContrast(page, {
    x: Math.round(x + 32 * zoom) + 2,
    y: Math.round(y + 48 * zoom),
    width: Math.round(128 * zoom) - 4,
    height: Math.round(16 * zoom),
  });
}

function contrastVerifier(page: Page, reference: Page, dpr: number) {
  const references = new Map<number, Awaited<ReturnType<typeof artboardContrast>>>();
  return async (frame: Locator, zoom: number, layoutZoom?: number) => {
    const density = () => frame.contentFrame().locator('body').evaluate(() => devicePixelRatio);
    if (layoutZoom === undefined && zoom !== 1) {
      await expect.poll(async () => Math.abs(await density() / dpr - zoom)).toBeLessThan(0.004);
    } else {
      await expect.poll(density).toBeCloseTo(dpr * (layoutZoom ?? zoom), 4);
    }
    let expected = references.get(zoom);
    if (!expected) {
      // Compare with direct rasterization of the same SVG at the same scale.
      await reference.locator('html').evaluate((element, value) => { element.style.zoom = String(value); }, zoom);
      expected = await artboardContrast(reference, 0, 0, zoom);
      references.set(zoom, expected);
    }
    const rect = await bounds(frame);
    const nativeContrast = expected;
    // The child reports its new DPR before the surface reaches the compositor.
    await expect(async () => {
      const contrast = await artboardContrast(page, rect.x, rect.y, zoom);
      expect(contrast.laplacian).toBeGreaterThan(nativeContrast.laplacian * 0.9);
      expect(contrast.flat).toBeGreaterThan(nativeContrast.flat - 0.08);
    }).toPass({ timeout: 1500 });
    return rect;
  };
}

async function selectCanvas(page: Page, name: string) {
  const navigation = page.getByTestId('canvas-nav-panel');
  if (!await navigation.isVisible()) await page.locator('.canvas-breadcrumb-trigger').click();
  await navigation.locator('.canvas-nav-switch').click();
  await navigation.getByRole('button', { name, exact: true }).click();
}

async function previewWheelDrift(page: Page, frame: Locator) {
  const body = frame.contentFrame().locator('body');
  await body.evaluate(element => {
    window.addEventListener('wheel', event => {
      element.dataset.physicalCtrlWheel = String(event.isTrusted && event.ctrlKey);
    }, { capture: true, once: true });
  });
  const preview = await bounds(frame);
  const point = { x: Math.round(preview.x + preview.width * 0.6), y: Math.round(preview.y + preview.height * 0.6) };
  expect(await frame.evaluate((element, { x, y }) => document.elementFromPoint(x, y) === element, point)).toBe(true);
  const origin = await bounds(page.locator('.workspace'));
  const before = await readCamera(page);
  const logical = { x: (point.x - origin.x - before.x) / before.zoom, y: (point.y - origin.y - before.y) / before.zoom };
  await page.mouse.move(point.x, point.y);
  await page.keyboard.down('Control');
  try {
    await page.mouse.wheel(0, -40);
    await expect(body).toHaveAttribute('data-physical-ctrl-wheel', 'true');
    await expect.poll(async () => (await readCamera(page)).zoom).toBeGreaterThan(before.zoom);
  } finally {
    await page.keyboard.up('Control');
  }
  const after = await readCamera(page);
  return {
    before: before.zoom,
    after: after.zoom,
    x: origin.x + after.x + logical.x * after.zoom - point.x,
    y: origin.y + after.y + logical.y * after.zoom - point.y,
  };
}

for (const dpr of [1, 1.25, 1.5, 2]) {
  test(`live artboards retain native edge contrast after camera changes at DPR ${dpr}`, async ({ design }) => {
    await seedContrastArtboards(design);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      const context = await browser.newContext({ viewport, deviceScaleFactor: dpr });
      const page = await context.newPage();
      const reference = await context.newPage();
      await reference.setContent(probe);
      const verifyContrast = contrastVerifier(page, reference, dpr);
      const expectAligned = (rect: { x: number; y: number }) => {
        for (const origin of [rect.x, rect.y]) expect(origin * dpr).toBeCloseTo(Math.round(origin * dpr), 2);
      };
      await setCanvasPreferences(page, dpr <= 1.25 ? 'dark' : 'light', 'ru');
      for (const { id, width, height } of artboards) {
        await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: id })}`);
        const artboard = board(page, id);
        const frame = artboard.locator('iframe');
        const content = frame.contentFrame().getByText('Live preview text');
        const workspace = page.locator('.workspace');
        await expect(content).toBeVisible();
        await expect(workspace).not.toHaveAttribute('data-canvas-opening');
        await expect(artboard.locator('.preview-host')).toHaveAttribute('data-preview-layer', 'current');
        await expect(artboard.locator('.preview-host')).not.toHaveAttribute('data-preview-entering');
        const initial = await verifyContrast(frame, (await readCamera(page)).zoom);
        await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
        await page.getByRole('button', { name: 'Уместить макет', exact: true }).click();
        const fitted = await verifyContrast(frame, (await readCamera(page)).zoom);
        await expect(artboard.locator('.artboard-paper')).toHaveCSS('border-top-left-radius', '16px');
        await expect(artboard.locator('.preview-host')).toHaveCSS('opacity', '1');
        await expect(artboard.locator('.preview-host')).toHaveCSS('will-change', 'auto');
        await expect(page.locator('.canvas-space')).toHaveCSS('will-change', 'auto');
        await expect(frame).toHaveCount(1);
        await expect(artboard.locator('.preview-stack img')).toHaveCount(0);
        const layout = await content.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }));
        expect(Math.abs(layout.width - width)).toBeLessThanOrEqual(Math.ceil(1 / layout.dpr));
        expect(Math.abs(layout.height - height)).toBeLessThanOrEqual(Math.ceil(1 / layout.dpr));
        await content.evaluate(element => element.setAttribute('data-same-document', ''));
        for (const zoom of scales) {
          for (const fraction of [0, 0.375]) {
            await test.step(`${id} at zoom ${zoom}, device pixel offset ${fraction}`, async () => {
              await panTo(page, frame, 64 + fraction / dpr, 160 + fraction / dpr, zoom);
              expectAligned(await verifyContrast(frame, zoom));
            });
          }
        }
        expectAligned(initial);
        expectAligned(fitted);
        await expect(content).toHaveAttribute('data-same-document', '');
        expect(await workspace.evaluate(element => [element.scrollLeft, element.scrollTop])).toEqual([0, 0]);
      }
      await selectCanvas(page, 'Administration');
      await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-admin');
      await selectCanvas(page, 'Landing');
      await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-landing');
      await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
      const desktop = board(page, artboards[0].id);
      const frame = desktop.locator('iframe');
      await expect(desktop.locator('.preview-host[data-preview-layer="current"]')).not.toHaveAttribute('data-preview-entering');
      const navigation = page.getByTestId('canvas-nav-panel');
      if (await navigation.isVisible()) await page.locator('.canvas-breadcrumb-trigger').click();
      await expect(navigation).toBeHidden();
      await panTo(page, frame, 64.25, 160.25, 0.85);
      expectAligned(await verifyContrast(frame, 0.85));
    } finally {
      await browser.close();
    }
  });
}

const interactiveProbe = `${probe}
  <style>html { scrollbar-width: none; } button:hover { outline: 1px solid white; }</style>
  <button onclick="document.querySelector('output').textContent = 'Clicked'">Set status</button><output></output>
  <label>Notes <input></label>
  <a href="#destination">Open destination</a>
  <section id="destination" style="margin-top: 1300px">Destination</section>`;

async function expectCanvasInteraction(page: Page, iframe: Locator) {
  const preview = iframe.contentFrame();
  const action = preview.getByRole('button', { name: 'Set status' });
  await action.hover();
  await expect(action).toHaveCSS('outline-style', 'solid');
  await action.click();
  await expect(preview.locator('output')).toHaveText('Clicked');
  const input = preview.getByRole('textbox', { name: 'Notes' });
  await input.click();
  await input.pressSequentially('Live notes');
  await expect(input).toHaveValue('Live notes');
  const camera = await readCamera(page);
  const body = preview.locator('body');
  await page.mouse.wheel(0, 36);
  await expect.poll(() => body.evaluate(() => scrollY)).toBeGreaterThan(0);
  await preview.getByRole('link', { name: 'Open destination' }).click();
  await expect.poll(() => body.evaluate(() => location.hash)).toBe('#destination');
  expect(await readCamera(page)).toEqual(camera);
}

for (const dpr of [1, 1.25, 2]) {
  test(`toolbar Play keeps every rendered frame at the Design geometry and contrast at DPR ${dpr}`, async ({ design }, info) => {
    await seedContrastArtboards(design, artboards, interactiveProbe);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      for (const theme of ['dark', 'light'] as const) {
        const context = await browser.newContext({ deviceScaleFactor: dpr, viewport });
        const page = await context.newPage();
        const reference = await context.newPage();
        await reference.setContent(probe);
        const verifyContrast = contrastVerifier(page, reference, dpr);
        await setCanvasPreferences(page, theme, 'ru');
        const { id, width, height } = artboards[0];
        await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: id })}`);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const artboard = board(page, id);
        const iframe = artboard.locator('[data-preview-layer="current"]:not([data-preview-entering]) iframe');
        await expect(iframe).toBeVisible();
        await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
        const play = page.getByRole('button', { name: 'Просмотр', exact: true });
        for (const [zoom, windowSize] of [
          [0.66, viewport],
          [1, { width: 1120, height: 760 }],
        ] as const) {
          await page.setViewportSize(windowSize);
          await panTo(page, iframe, 64, 160, zoom);
          await expect.poll(async () => Math.abs(await iframe.evaluate(element => element.currentCSSZoom) - zoom)).toBeLessThan(0.004);
          const before = await readPreviewViewport(iframe, { width, height });
          const { x, y } = await verifyContrast(iframe, zoom);
          await page.bringToFront();
          const clip = { x: Math.round(x) + 24, y: Math.round(y) + 20, width: 180, height: 170 };
          const designRaster = await page.screenshot({ clip });
          for (const pressed of ['true', 'false']) {
            const samples = await artboard.evaluateHandle((element, pressed) => {
              const frame = element.querySelector('iframe');
              const toggle = document.querySelector('.zoom-control [aria-pressed]');
              if (!frame || !toggle) throw new Error('Missing artboard or toolbar preview');
              const read = () => ({
                sameFrame: frame.isConnected && element.querySelector('iframe') === frame,
                bounds: ['.artboard-label', '.frame-title', '.artboard-paper', 'iframe']
                  .map(selector => element.querySelector(selector)?.getBoundingClientRect().toJSON()),
                raster: ['zoom', 'width', 'height', 'scale', 'transform', 'filter', 'will-change']
                  .map(property => getComputedStyle(frame).getPropertyValue(property)),
                camera: document.querySelector<HTMLElement>('.canvas-space')?.style.transform,
                scroll: [element.closest('.workspace')?.scrollTop, document.scrollingElement?.scrollTop],
              });
              const before = read();
              const frames: ReturnType<typeof read>[] = [];
              const next = () => {
                frames.push(read());
                if (frames.length < 16) requestAnimationFrame(next);
              };
              const observer = new MutationObserver(() => {
                if (toggle.getAttribute('aria-pressed') !== pressed) return;
                observer.disconnect();
                next();
              });
              observer.observe(toggle, { attributes: true, attributeFilter: ['aria-pressed'] });
              return { before, frames };
            }, pressed);
            await play.click();
            await expect(play).toHaveAttribute('aria-pressed', pressed);
            await expect.poll(() => samples.evaluate(value => value.frames.length)).toBe(16);
            const { before: initial, frames } = await samples.jsonValue();
            await samples.dispose();
            await info.attach(`${theme} ${zoom} Play=${pressed}`, { body: JSON.stringify(frames), contentType: 'application/json' });
            expect(initial.sameFrame).toBe(true);
            for (const frame of frames) expect(frame).toEqual(initial);
            await expect.poll(() => readPreviewViewport(iframe, { width, height })).toEqual(before);
            expect((await page.screenshot({ clip })).equals(designRaster)).toBe(true);
            const controls = page.locator('.zoom-design-actions');
            const breadcrumb = page.getByTestId('canvas-breadcrumb');
            if (pressed === 'true') {
              await expect(controls).toHaveCSS('inline-size', '0px');
              await expect(breadcrumb).toBeHidden();
            } else {
              await expect(controls).toBeVisible();
              await expect(breadcrumb).toBeVisible();
            }
          }
        }
        await play.click();
        await expect(play).toHaveAttribute('aria-pressed', 'true');
        await expectCanvasInteraction(page, iframe);
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
}

for (const dpr of [1, 1.25, 2]) {
  test(`Canvas Play preserves the 914px breakpoint and accessible approval at DPR ${dpr}`, async ({ design }) => {
    const viewport = { width: 914, height: 591 };
    const fixture = { ...artboards[0], ...viewport, approved: true };
    await seedContrastArtboards(design, [fixture]);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      for (const theme of ['dark', 'light'] as const) {
        const context = await browser.newContext({ viewport: { width: 1344, height: 896 }, deviceScaleFactor: dpr });
        const page = await context.newPage();
        await setCanvasPreferences(page, theme, 'ru');
        await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${fixture.id}`);
        const artboard = board(page, fixture.id);
        const frame = artboard.locator('[data-preview-layer="current"]:not([data-preview-entering]) iframe');
        await expect(frame).toBeVisible();
        await panTo(page, frame, 64, 160, 0.66);
        await expect.poll(() => frame.evaluate(element => element.currentCSSZoom)).toBeCloseTo(0.66, 2);
        await expect(artboard.getByRole('button', { name: 'Одобрено' })).toBeVisible();
        const bounds = () => artboard.evaluate(element =>
          ['.artboard-label', '.frame-title', '.artboard-approval-chip', '.artboard-paper', 'iframe']
            .map(selector => element.querySelector(selector)?.getBoundingClientRect().toJSON()));
        const readViewport = () => readPreviewViewport(frame, viewport);
        const designViewport = await readViewport();
        expect(designViewport).toMatchObject({ width: 914, height: 591, minWidth: true, wider: false, minHeight: true, taller: false });
        const reference = await context.newPage();
        await reference.setContent(probe);
        await contrastVerifier(page, reference, dpr)(frame, 0.66);
        await reference.close();
        const initial = await bounds();
        const viewportRect = await frame.boundingBox();
        if (!viewportRect) throw new Error('Missing preview');
        const clip = { x: Math.round(viewportRect.x) + 12, y: Math.round(viewportRect.y) + 24, width: 110, height: 34 };
        const designPixels = await page.screenshot({ clip });

        await page.getByRole('button', { name: 'Просмотр', exact: true }).click();
        await expect(artboard.getByRole('status', { name: 'Одобрено' })).toBeVisible();
        await expect(artboard.getByRole('button', { name: 'Одобрено' })).toHaveCount(0);
        const cdp = await page.context().newCDPSession(page);
        const { nodes } = await cdp.send('Accessibility.getFullAXTree');
        expect(nodes.some(node => !node.ignored && node.role?.value === 'status' && node.name?.value === 'Одобрено')).toBe(true);
        expect(await bounds()).toEqual(initial);
        expect(await readViewport()).toEqual(designViewport);
        expect((await page.screenshot({ clip })).equals(designPixels)).toBe(true);

        await page.getByRole('button', { name: 'Просмотр', exact: true }).click();
        await expect(artboard.getByRole('button', { name: 'Одобрено' })).toBeVisible();
        expect(await bounds()).toEqual(initial);
        expect(await readViewport()).toEqual(designViewport);
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
}

for (const { width, height, dpr, zooms, maxDensityDrift, resolutionThreshold = 0.95, crossesAt } of [
  { width: 390, height: 844, dpr: 1.25, zooms: [0.69, 0.7, 0.72] },
  { width: 375, height: 812, dpr: 1, zooms: [0.51] },
  { width: 375, height: 812, dpr: 1.25, zooms: [0.5, 0.51, 0.55, 0.6] },
  { width: 391, height: 811, dpr: 1, zooms: [0.51] },
  { width: 390, height: 844, dpr: 1.1, zooms: [0.51] },
  { width: 915, height: 591, dpr: 1.1, zooms: [0.66] },
  { width: 375, height: 5000, dpr: 1, zooms: [0.5, 0.509, 0.51, 0.511, 0.52], maxDensityDrift: 0.001 },
  { width: 376, height: 862, dpr: 2.5, zooms: [0.56, 0.57, 0.58], maxDensityDrift: 5 / 862, resolutionThreshold: 2 },
  { width: 375, height: 812, dpr: 1.1, zooms: [0.908, 0.909, 0.91, 0.911], resolutionThreshold: 1, crossesAt: 0.91 },
  { width: 360, height: 800, dpr: 2.5, zooms: [0.599, 0.6, 0.601, 0.602], resolutionThreshold: 1.5, crossesAt: 0.6 },
  { width: 391, height: 811, dpr: 1.25, zooms: [0.797, 0.7999, 0.8, 0.804], resolutionThreshold: 1, crossesAt: 0.8 },
  { width: 390, height: 844, dpr: 1.1, zooms: [1.103, 1.104], resolutionThreshold: 1.5 },
  { width: 914, height: 591, dpr: 1.1, zooms: [1.084], resolutionThreshold: 1.5 },
  { width: 320, height: 568, dpr: 1.25, zooms: [1.001], resolutionThreshold: 1.5 },
  { width: 414, height: 896, dpr: 1.1, zooms: [1.04], resolutionThreshold: 1.5 },
  { width: 390, height: 844, dpr: 1.5, zooms: [1.0667, 1.0668], resolutionThreshold: 1.6, crossesAt: 1.6 / 1.5 },
]) {
  const sweep = zooms.some(zoom => zoom > 1) ? 'exact viewport above 100%'
    : crossesAt === undefined ? 'bounded density' : `one crossing of ${resolutionThreshold}dppx`;
  test(`Canvas Play preserves both breakpoints and ${sweep} for ${width}×${height} at DPR ${dpr}`, async ({ design }, info) => {
    const fixture = { ...artboards[0], width, height };
    await seedContrastArtboards(design, [fixture]);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      const page = await browser.newPage({ viewport, deviceScaleFactor: dpr });
      await setCanvasPreferences(page, 'dark', 'ru');
      await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: fixture.id })}`);
      const frame = board(page, fixture.id).locator('[data-preview-layer="current"]:not([data-preview-entering]) iframe');
      await expect(frame).toBeVisible();
      await page.clock.install();
      const play = page.getByRole('button', { name: 'Просмотр', exact: true });
      const readMedia = () => frame.contentFrame().locator('body').evaluate((_, { width, height, resolutionThreshold }) => ({
        dpr: devicePixelRatio,
        width: innerWidth,
        height: innerHeight,
        minWidth: matchMedia(`(min-width: ${width}px)`).matches,
        minHeight: matchMedia(`(min-height: ${height}px)`).matches,
        wider: matchMedia(`(min-width: ${width + 1}px)`).matches,
        taller: matchMedia(`(min-height: ${height + 1}px)`).matches,
        highDensity: matchMedia(`(min-resolution: ${resolutionThreshold}dppx)`).matches,
      }), { width, height, resolutionThreshold });
      const density: number[] = [];
      for (const zoom of zooms) {
        await panTo(page, frame, 64, 160, zoom);
        await page.clock.runFor(artboardZoomSettleMs + 16);
        const layoutDpr = await frame.evaluate(element => Math.fround(element.currentCSSZoom * devicePixelRatio));
        await expect.poll(async () => (await readMedia()).dpr).toBeCloseTo(layoutDpr, 6);
        await expect.poll(async () => Math.abs((await readMedia()).dpr - dpr * zoom))
          .toBeLessThanOrEqual(maxDensityDrift ?? (crossesAt === undefined ? 3 / Math.max(width, height) : dpr * zoom * 0.01));
        const design = await readMedia();
        expect(design, `preview at ${zoom * 100}%`).toMatchObject({
          width, height, minWidth: true, wider: false, minHeight: true, taller: false,
          highDensity: crossesAt !== undefined && zoom >= crossesAt,
        });
        density.push(design.dpr);
        for (const pressed of ['true', 'false']) {
          await play.click();
          await expect(play).toHaveAttribute('aria-pressed', pressed);
          expect(await readMedia()).toEqual(design);
        }
      }
      if (crossesAt === undefined) expect(density).toEqual(density.toSorted((a, b) => a - b));
      await info.attach('iframe density', { body: JSON.stringify(density), contentType: 'application/json' });
    } finally {
      await browser.close();
    }
  });
}

for (const dpr of [1, 1.25]) {
  test(`toolbar Play preserves overview rendering at 40% and 25% at DPR ${dpr}`, async ({ design }, info) => {
    await seedContrastArtboards(design, playArtboards);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      const context = await browser.newContext({ viewport, deviceScaleFactor: dpr });
      const page = await context.newPage();
      const reference = await context.newPage();
      await reference.setContent(probe);
      const verifyContrast = contrastVerifier(page, reference, dpr);
      await setCanvasPreferences(page, 'dark', 'ru');
      for (const { id, width, height } of playArtboards) {
        await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: id })}`);
        const artboard = board(page, id);
        const frame = artboard.locator('[data-preview-layer="current"] iframe');
        const content = frame.contentFrame().getByText('Live preview text');
        await expect(content).toBeVisible();
        await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
        await expect(artboard.locator('.preview-host')).not.toHaveAttribute('data-preview-entering');
        await content.evaluate(element => element.setAttribute('data-same-document', ''));

        const size = { width, height };
        const readViewport = () => readPreviewViewport(frame, size);
        await panTo(page, frame, 64, 160, 0.4);
        await expect.poll(async () => (await readViewport()).dpr).toBe(dpr);
        const editing = await readViewport();
        const play = page.getByRole('button', { name: 'Просмотр', exact: true });
        await play.click();
        await expect(play).toHaveAttribute('aria-pressed', 'true');
        for (const zoom of [0.4, 0.25]) {
          await panTo(page, frame, 80, 170, zoom);
          await expect(frame).toHaveCSS('width', `${width}px`);
          await expect(frame).toHaveCSS('height', `${height}px`);
          await verifyContrast(frame, zoom, 1);
          await expect.poll(readViewport).toEqual(editing);
          await expect(content).toHaveAttribute('data-same-document', '');
          await info.attach(`Play ${width}×${height} at ${zoom}`, { body: JSON.stringify(await readViewport()), contentType: 'application/json' });
          if (dpr === 1 && width === 390 && zoom === 0.4) {
            const drift = await previewWheelDrift(page, frame);
            await info.attach('physical preview Ctrl+wheel drift in CSS pixels', { body: JSON.stringify(drift), contentType: 'application/json' });
            expect(Math.hypot(drift.x, drift.y)).toBeLessThanOrEqual(2);
          }
        }
        await play.click();
        await expect(play).toHaveAttribute('aria-pressed', 'false');
        await panTo(page, frame, 96, 180, 0.25);
        await expect.poll(readViewport).toEqual(editing);
        await expect(content).toHaveAttribute('data-same-document', '');
      }
    } finally {
      await browser.close();
    }
  });
}

test('toolbar Play centers the pending preview label at 25%', async ({ design, page }, info) => {
  await seedContrastArtboards(design);
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${design.previewOrigin}/renders/**/src/contrast.html`, async route => {
    await pending;
    await route.continue();
  });
  try {
    await setCanvasPreferences(page, 'dark', 'ru');
    const { id } = artboards[0];
    await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: id })}`,
      { waitUntil: 'domcontentloaded' });
    const artboard = board(page, id);
    const play = page.getByRole('button', { name: 'Просмотр', exact: true });
    await play.click();
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
    await page.getByRole('button', { name: '25%', exact: true }).click();
    const paper = artboard.locator('.artboard-paper');
    const host = paper.locator('.preview-host[data-preview-layer="pending"]');
    const loading = host.locator('.preview-loading');
    await expect(loading).toBeVisible();
    await panTo(page, paper, 80, 170, 0.25);
    await expect(host.locator('iframe')).toHaveCSS('zoom', '1');
    await expect(host).toHaveCSS('transform', 'none');
    const [paperBox, hostBox, loadingBox, icon, label] = await Promise.all([
      bounds(paper), bounds(host), bounds(loading), bounds(loading.locator('svg')), bounds(loading.locator('span')),
    ]);
    expect(paperBox).toEqual(hostBox);
    expect(loadingBox).toEqual(paperBox);
    expect(label.x + label.width).toBeLessThan(paperBox.x + paperBox.width);
    expect(Math.abs((icon.x + label.x + label.width) / 2 - (paperBox.x + paperBox.width / 2))).toBeLessThan(1);
    expect(Math.abs(label.y + label.height / 2 - (paperBox.y + paperBox.height / 2))).toBeLessThan(1);
    await info.attach('pending preview geometry', { body: JSON.stringify({ paperBox, hostBox, loadingBox, icon, label }), contentType: 'application/json' });
  } finally {
    release();
  }
  await expect(board(page, artboards[0].id).frameLocator('iframe').getByText('Live preview text')).toBeVisible();
});

test('toolbar Play retains native detail density at 200% on DPR 1.25', async ({ design }, info) => {
  await seedContrastArtboards(design);
  const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', '--force-device-scale-factor=1.25'] });
  try {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1.25 });
    const page = await context.newPage();
    const reference = await context.newPage();
    await reference.setContent(probe);
    await setCanvasPreferences(page, 'dark', 'ru');
    const { id, width, height } = artboards[0];
    await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: id })}`);
    const frame = board(page, id).locator('[data-preview-layer="current"]:not([data-preview-entering]) iframe');
    await expect(frame).toBeVisible();
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    await panTo(page, frame, 64, 160, 2);
    const verifyContrast = contrastVerifier(page, reference, 1.25);
    const verifyDetail = async (mode: string) => {
      await expect(frame).toHaveCSS('zoom', '2');
      await verifyContrast(frame, 2, 2);
      const detail = await readPreviewViewport(frame, { width, height });
      expect(detail.dense).toBe(true);
      if (mode === 'Play') expect(detail).toMatchObject(declaredPreviewViewport({ width, height }, detail.dpr));
      await info.attach(`200% ${mode} viewport`, { body: JSON.stringify(detail), contentType: 'application/json' });
    };
    await verifyDetail('editing');
    const play = page.getByRole('button', { name: 'Просмотр', exact: true });
    await play.click();
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    await verifyDetail('Play');
  } finally {
    await browser.close();
  }
});

async function verifyDetailBreakpoints({ page, design, info, boards, scales, dpr, verifyContrast }: {
  page: Page;
  design: DesignScenario;
  info: TestInfo;
  boards: readonly ContrastArtboard[];
  scales: readonly number[];
  dpr: number;
  verifyContrast?: ReturnType<typeof contrastVerifier>;
}) {
  const [initialScale] = scales;
  if (initialScale === undefined) throw new Error('Detail checks need a camera scale');
  for (const { id, width, height } of boards) {
    await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: id })}`);
    await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBeCloseTo(dpr, 4);
    const frame = board(page, id).locator('[data-preview-layer="current"]:not([data-preview-entering]) iframe');
    await expect(frame).toBeVisible();
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    await panTo(page, frame, 64, 160, initialScale);
    const play = page.getByRole('button', { name: 'Просмотр', exact: true });
    await play.click();
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    for (const zoom of scales) {
      const sample = `${width}×${height} at ${Math.round(zoom * 10000) / 100}%`;
      await test.step(sample, async () => {
        await panTo(page, frame, 64, 160, zoom);
        const readLayoutZoom = () => frame.evaluate(element => element.currentCSSZoom);
        const recoveryDrift = Math.min(0.01, 3 / (Math.max(width, height) * dpr * zoom));
        await expect.poll(async () => Math.abs(await readLayoutZoom() / zoom - 1))
          .toBeLessThanOrEqual(Math.max(0.001, recoveryDrift));
        const layoutZoom = await readLayoutZoom();
        const readViewport = () => readPreviewViewport(frame, { width, height });
        await expect.poll(async () => (await readViewport()).dpr).toBeCloseTo(layoutZoom * dpr, 4);
        const detail = await readViewport();
        await info.attach(sample, { body: JSON.stringify({ ...detail, layoutZoom }), contentType: 'application/json' });
        expect.soft(detail).toMatchObject({ minWidth: true, minHeight: true, wider: false, taller: false });
        await verifyContrast?.(frame, zoom, layoutZoom);
      });
    }
  }
}

test.describe('toolbar Play detail viewport', () => {
  test.describe.configure({ mode: 'parallel' });
  for (const dpr of [1, 1.25, 1.5, 2]) {
    test(`preserves adjacent viewport breakpoints with display DPR ${dpr}`, async ({ design }, info) => {
      const boards = [...detailArtboards, detailDesktop];
      await seedContrastArtboards(design, boards);
      const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
      try {
        const context = await browser.newContext({ viewport, deviceScaleFactor: dpr });
        const page = await context.newPage();
        const reference = await context.newPage();
        await reference.setContent(probe);
        await setCanvasPreferences(page, 'dark', 'ru');
        await verifyDetailBreakpoints({ page, design, info, boards, dpr, scales: [1.1, 1.25, 1.5, 2, 2.5, 3],
          verifyContrast: contrastVerifier(page, reference, dpr) });
      } finally {
        await browser.close();
      }
    });
  }

  const tabZoomCases = [
    ...[1.1, 1.25, 1.5].map(zoom => ({ zoom, boards: detailArtboards, scales: [1.25, 1.1, 1.5, 2, 2.5], description: '' })),
    { zoom: 1.1, boards: [{ ...artboards[0], width: 913, height: 10000 }], scales: [1.022], description: ' on long artboard 913×10000' },
    { zoom: 1.125, boards: [{ ...artboards[1], width: 390, height: 4000 }], scales: [1.013], description: ' on long artboard 390×4000' },
  ];
  for (const { zoom, boards, scales, description } of tabZoomCases) {
    test(`preserves adjacent viewport breakpoints with Chromium tab zoom ${Math.round(zoom * 1000) / 10}%${description}`, async ({ design }, info) => {
      await seedContrastArtboards(design, boards);
      const extension = join(design.root, 'tab-zoom-extension');
      await mkdir(extension);
      await writeFile(join(extension, 'manifest.json'), JSON.stringify({
        manifest_version: 3, name: 'Tab zoom test fixture', version: '1.0',
        background: { service_worker: 'worker.js' }, host_permissions: ['http://127.0.0.1/*'],
      }));
      await writeFile(join(extension, 'worker.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
      const context = await chromium.launchPersistentContext(join(design.root, 'chromium-profile'), {
        channel: 'chromium', viewport, deviceScaleFactor: 1,
        args: ['--enable-gpu', '--force-device-scale-factor=1', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
      });
      try {
        const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
        const page = context.pages()[0] ?? await context.newPage();
        await setCanvasPreferences(page, 'dark', 'ru');
        await page.goto(design.controlOrigin);
        expect(await page.evaluate(() => devicePixelRatio)).toBe(1);
        const tabZoom = await worker.evaluate(async factor => {
          const { tabs } = (globalThis as typeof globalThis & { chrome: { tabs: {
            setZoom(tab: undefined, value: number): Promise<void>;
            getZoom(): Promise<number>;
          } } }).chrome;
          await tabs.setZoom(undefined, factor);
          return tabs.getZoom();
        }, zoom);
        expect(tabZoom).toBeCloseTo(zoom, 6);
        await verifyDetailBreakpoints({ page, design, info, boards, dpr: zoom, scales });
      } finally {
        await context.close();
      }
    });
  }
});
