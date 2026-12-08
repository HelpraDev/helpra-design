import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import { artboardSchema } from '../../src/contracts/project.js';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { wheelDeltaForZoom } from '../ui/wheel-zoom.js';
import { bounds, camera } from './artboard-camera-fixture.js';
import { expect, test, type DesignScenario } from './fixture.js';

const artboardId = 'artboard-landing-desktop';
const viewport = { width: 1365, height: 910 };
const size = { width: 1440, height: 810 };
const scrollAreaWidth = 1200;
const bands = [
  { id: 'copper', y: 275, color: '#c17a58' },
  { id: 'charcoal', y: 347, color: '#201c1a' },
] as const;

async function seedArtboard(design: DesignScenario) {
  await design.stop();
  const descriptor = join(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const artboard = artboardSchema.parse(JSON.parse(await readFile(descriptor, 'utf8')));
  await writeFile(descriptor, JSON.stringify({
    ...artboard, viewport: size, borderRadius: 17, entrypoint: { kind: 'html', path: 'src/seam.html' },
  }));
  await writeFile(join(design.projectRoot, 'src/seam.html'), `<!doctype html><meta charset="utf-8">
    <style>
      html { background: #f9f9f9; } body { margin: 0; } svg { display: block; }
      .helpra-scroll-edges {
        width: ${scrollAreaWidth}px; height: 420px; overflow: auto; scrollbar-width: none;
        --helpra-fade-gutter: 8px;
        mask-image: linear-gradient(black 400px, transparent), linear-gradient(black, black);
        mask-size: calc(100% - var(--helpra-fade-gutter)) 100%, var(--helpra-fade-gutter) 100%;
        mask-position: left center, right center;
        mask-repeat: no-repeat;
      }
    </style>
    <main class="helpra-scroll-edges"><svg width="${scrollAreaWidth}" height="600" aria-label="Live rendering probe">
      <text x="40" y="75">Live preview text</text>
      ${bands.map(({ id, y, color }) => `<rect id="${id}" y="${y}" width="${scrollAreaWidth}" height="72" fill="${color}"/>`).join('')}
      ${[256, 512, 1024, 1132].map(x => `<circle cx="${x}" cy="443" r="12" fill="#c17a58"/>`).join('')}
    </svg></main>`);
  await design.restart();
}

async function panTo(page: Page, host: Locator, position: { x: number; y: number }) {
  const origin = await bounds(host);
  const before = await camera(page);
  const deltaX = origin.x - position.x;
  const deltaY = origin.y - position.y;
  await page.locator('.workspace').dispatchEvent('wheel', { deltaX, deltaY });
  await expect.poll(async () => {
    const after = await camera(page);
    return Math.hypot(after.x - before.x + deltaX, after.y - before.y + deltaY);
  }).toBeLessThan(0.01);
}

async function inspectBands(page: Page, host: Locator, zoom: number) {
  const frame = await bounds(host);
  const x = Math.max(8, Math.ceil(frame.x) + 8);
  const right = Math.min(viewport.width - 8, Math.floor(frame.x + scrollAreaWidth * zoom) - 2);
  const results = [];
  for (const band of bands) {
    const clip = { x, y: Math.ceil(frame.y + (band.y + 24) * zoom), width: right - x, height: 8 };
    const png = await page.screenshot({ clip });
    const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const fill = Buffer.from(band.color.slice(1), 'hex');
    const columns = new Set<number>();
    for (let offset = 0; offset < data.length; offset += info.channels) {
      if (!data.subarray(offset, offset + info.channels).equals(fill)) {
        columns.add((offset / info.channels) % info.width);
      }
    }
    results.push({ band, columns: [...columns], width: info.width, png });
  }
  return results;
}

async function expectFadeAndGutter(page: Page, host: Locator, zoom: number) {
  const frame = await bounds(host);
  const y = Math.round(frame.y + 414 * zoom);
  const faded = Math.round(frame.x + 40 * zoom);
  const gutter = Math.floor(frame.x + (scrollAreaWidth - 4) * zoom);
  const png = await page.screenshot({ clip: { x: faded, y, width: gutter - faded + 1, height: 1 } });
  const pixels = await sharp(png).removeAlpha().raw().toBuffer();
  expect(pixels[0]).toBeGreaterThan(100);
  expect([...pixels.subarray(-3)]).toEqual([32, 28, 26]);
}

for (const dpr of [1, 1.25, 1.5, 2]) {
  test(`live bands have continuous coverage after canvas zoom and pan at DPR ${dpr}`, async ({ design }, info) => {
    await seedArtboard(design);
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      const page = await browser.newPage({ viewport, deviceScaleFactor: dpr });
      await setCanvasPreferences(page, dpr <= 1.25 ? 'dark' : 'light', 'ru');
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
      const host = page.locator(`[data-artboard-id="${artboardId}"] [data-preview-layer="current"]:not([data-preview-entering])`);
      const iframe = host.locator('iframe');
      const preview = iframe.contentFrame();
      const text = preview.getByText('Live preview text');
      const workspace = page.locator('.workspace');
      await expect(text).toBeVisible();
      await expect(workspace).not.toHaveAttribute('data-canvas-opening');
      await text.evaluate(element => element.setAttribute('data-document-marker', ''));
      await expect(iframe).toHaveCSS('border-left-width', '0px');
      await expect(host).toHaveCSS('border-radius', '17px');
      await expect(host).toHaveCSS('overflow', 'clip');

      const scanAt = async (zoom: number) => {
        await expect.poll(async () => Math.abs(await text.evaluate(() => devicePixelRatio) / dpr - zoom)).toBeLessThan(0.004);
        let bands: Awaited<ReturnType<typeof inspectBands>> = [];
        try {
          // The preview can report a new DPR before Chromium presents that raster.
          await expect(async () => {
            bands = await inspectBands(page, host, zoom);
            for (const result of bands) {
              expect(result.width).toBeGreaterThan(700 * zoom * dpr);
              expect(result.columns.slice(0, 12), `columns outside ${result.band.color} at zoom ${zoom}`).toEqual([]);
            }
          }).toPass({ timeout: 2500 });
        } catch (error) {
          for (const { band, png } of bands) {
            await info.attach(`${zoom}-${band.id}`, { body: png, contentType: 'image/png' });
          }
          throw error;
        }
      };

      await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
      await page.getByRole('button', { name: 'Уместить макет', exact: true }).click();
      const fit = (await camera(page)).zoom;
      expect(fit).toBeGreaterThan(0.5);
      expect(fit).toBeLessThan(1);
      await scanAt(fit);
      const area = await bounds(workspace);
      for (const zoom of [0.5, 0.795, 0.95, 1.233, 1.5]) {
        const before = await camera(page);
        await workspace.dispatchEvent('wheel', {
          ctrlKey: true, deltaY: wheelDeltaForZoom(before.zoom, zoom),
          clientX: area.x + 96, clientY: area.y + 72,
        });
        await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(zoom, 4);
        for (const x of [40.375, -172.625]) {
          await panTo(page, host, { x, y: 100.375 });
          await scanAt(zoom);
          if (zoom === 0.795 && x > 0) await expectFadeAndGutter(page, host, zoom);
        }
      }
      const unchanged = await bounds(iframe);
      const scroll = await host.evaluate(element => {
        element.scrollTo(25, 25);
        return [element.scrollLeft, element.scrollTop];
      });
      expect(scroll).toEqual([0, 0]);
      expect(await bounds(iframe)).toEqual(unchanged);
      await expect(text).toHaveAttribute('data-document-marker', '');
    } finally {
      await browser.close();
    }
  });
}

test('the bright preview stays inside the 17px dark fullscreen corners', async ({ design, page }) => {
  await seedArtboard(design);
  await page.setViewportSize({ width: 1540, height: 980 });
  await setCanvasPreferences(page, 'dark', 'ru');
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const article = page.locator(`[data-artboard-id="${artboardId}"].artboard`);
  await expect(article.frameLocator('iframe').getByText('Live preview text')).toBeVisible();
  await article.getByRole('button', { name: 'Открыть макет в просмотре', exact: true }).press('Enter');
  const paper = page.locator('.fullscreen-play-frame:not([inert]) .fullscreen-play-paper');
  await expect(paper.frameLocator('iframe').getByText('Live preview text')).toBeVisible();
  await expect(paper).toHaveCSS('border-radius', '17px');
  await expect(paper).toHaveCSS('overflow', 'clip');
  await expect(paper.locator('.preview-host')).toHaveCSS('overflow', 'clip');
  const rect = await bounds(paper);
  const left = Math.ceil(rect.x) + 1;
  const right = Math.floor(rect.x + rect.width) - 3;
  const top = Math.ceil(rect.y) + 1;
  const bottom = Math.floor(rect.y + rect.height) - 3;
  for (const x of [left, right]) {
    for (const y of [top, bottom]) {
      const png = await page.screenshot({ clip: { x, y, width: 2, height: 2 } });
      const pixels = await sharp(png).removeAlpha().raw().toBuffer();
      expect(Math.max(...pixels), `fullscreen corner at ${x}, ${y}`).toBeLessThan(100);
    }
  }
  const png = await page.screenshot({ clip: { x: left + 28, y: top, width: 1, height: 1 } });
  expect(Math.min(...await sharp(png).removeAlpha().raw().toBuffer())).toBeGreaterThan(230);
});
