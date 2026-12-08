import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Locator, type Page } from '@playwright/test';
import { artboardSchema } from '../../src/contracts/project.js';
import { artboardZoomSettleMs } from '../../src/ui/useArtboardRenderZoom.js';
import { board } from '../ui/canvas-multiselect-browser.js';
import { wheelDeltaForZoom } from '../ui/wheel-zoom.js';
import { observeArtboardLayer } from './artboard-compositor.js';
import { expect, test, type DesignScenario } from './fixture.js';

const artboardId = 'artboard-landing-desktop';
const width = 1440;
const height = 810;

async function seedResponsiveArtboard(design: DesignScenario) {
  await design.stop();
  const path = join(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const artboard = artboardSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  await writeFile(path, JSON.stringify({
    ...artboard, viewport: { width, height }, borderRadius: 16,
    entrypoint: { kind: 'html', path: 'src/responsive.html' },
  }));
  await writeFile(join(design.projectRoot, 'src/responsive.html'), `<!doctype html><meta charset="utf-8">
    <style>
      html, body { margin: 0; }
      header { position: absolute; left: 67px; }
      @media (min-width: ${width}px) and (min-height: ${height}px) { header { left: 0; } }
    </style>
    <header>Responsive header</header>`);
  await design.restart();
}

function cameraZoom(page: Page) {
  return page.locator('.canvas-space').evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform).a);
}

async function beginZoom(page: Page, zoom: number) {
  if (zoom === 1) {
    await page.locator('.zoom-readout button').dispatchEvent('click');
    await page.locator('.zoom-presets').getByRole('button', { name: '100%', exact: true }).dispatchEvent('click');
    await expect.poll(() => cameraZoom(page)).toBe(1);
    return;
  }
  const previous = await cameraZoom(page);
  const workspace = page.locator('.workspace');
  const rect = await workspace.boundingBox();
  if (!rect) throw new Error('Missing editor viewport');
  await workspace.dispatchEvent('wheel', {
    ctrlKey: true, deltaY: wheelDeltaForZoom(previous, zoom),
    clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2,
  });
  await expect.poll(() => cameraZoom(page)).toBeCloseTo(zoom, 4);
}

function viewportSample(header: Locator) {
  return header.evaluate((element, { width, height }) => ({
    dpr: devicePixelRatio,
    width: innerWidth,
    height: innerHeight,
    minWidth: matchMedia(`(min-width: ${width}px)`).matches,
    minHeight: matchMedia(`(min-height: ${height}px)`).matches,
    headerX: element.getBoundingClientRect().x,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    overflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }), { width, height });
}

for (const dpr of [1, 1.25, 1.5, 2]) {
  test(`responsive minimums survive active and settled camera zoom at DPR ${dpr}`, async ({ design }, info) => {
    await seedResponsiveArtboard(design);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: dpr });
      await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId })}`);
      const artboard = board(page, artboardId);
      const host = artboard.locator('[data-preview-layer="current"]:not([data-preview-entering])');
      const header = host.locator('iframe').contentFrame().getByText('Responsive header');
      await expect(header).toBeVisible();
      await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
      const readLayer = await observeArtboardLayer(page);
      // Move the zoom settle timer explicitly so the active sample cannot race it.
      await page.clock.install();
      await page.clock.pauseAt(Date.now() + 2000);
      const expectedLayout = { minWidth: true, minHeight: true, headerX: 0, overflowX: 0, overflowY: 0 };
      for (const [start, end] of [[0.5, 0.75], [1, 0.75], [1, 0.85]] as const) {
        await beginZoom(page, start);
        await page.clock.runFor(artboardZoomSettleMs + 16);
        await expect.poll(() => viewportSample(header)).toMatchObject(expectedLayout);
        const startDensity = (await viewportSample(header)).dpr;
        expect(Math.abs(startDensity / dpr - start)).toBeLessThan(0.004);
        await beginZoom(page, end);
        const active = await viewportSample(header);
        expect(active).toMatchObject(expectedLayout);
        expect(active.dpr).toBe(startDensity);

        await page.clock.runFor(artboardZoomSettleMs + 16);
        await expect.poll(async () => Math.abs((await viewportSample(header)).dpr / dpr - end)).toBeLessThan(0.004);
        const settled = await viewportSample(header);
        expect(settled).toMatchObject(expectedLayout);
        const clip = await host.evaluate(element => {
          element.scrollLeft = 10;
          element.scrollTop = 10;
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height, scroll: [element.scrollLeft, element.scrollTop] };
        });
        expect(clip.width).toBeCloseTo(width * end, 2);
        expect(clip.height).toBeCloseTo(height * end, 2);
        expect(clip.scroll).toEqual([0, 0]);
        await expect.poll(() => {
          const layer = readLayer();
          return layer && {
            scale: Math.round(layer.scale * 1e6) / 1e6,
            x: Math.round(layer.x * 100) / 100,
            y: Math.round(layer.y * 100) / 100,
          };
        }).toEqual({
          scale: Math.round(end * dpr / settled.dpr * 1e6) / 1e6,
          x: Math.round(clip.x * dpr), y: Math.round(clip.y * dpr),
        });
        await info.attach(`zoom-${start}-${end}`, {
          body: JSON.stringify({ active, settled, layer: readLayer() }), contentType: 'application/json',
        });
      }

      await beginZoom(page, 0.1);
      await page.clock.runFor(artboardZoomSettleMs + 16);
      await expect.poll(() => viewportSample(header)).toMatchObject({ ...expectedLayout, width, height, dpr });
      await info.attach('overview-10-percent', {
        body: JSON.stringify(await viewportSample(header)), contentType: 'application/json',
      });
    } finally {
      await browser.close();
    }
  });
}
