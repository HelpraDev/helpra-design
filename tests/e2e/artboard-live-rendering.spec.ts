import { chromium } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { board, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { wheelTick120Factor } from '../ui/wheel-zoom.js';
import { expect, test } from './fixture.js';

const artboardId = 'artboard-landing-desktop';
const viewport = { width: 1341, height: 815 };

async function chooseZoom(page: Page, name: string) {
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

async function canvasScale(page: Page): Promise<number> {
  return page.locator('.canvas-space').evaluate(element => new DOMMatrix(getComputedStyle(element).transform).a);
}

async function previewBounds(frame: Locator, target: Locator) {
  const box = await frame.boundingBox();
  if (!box) throw new Error('Missing live artboard bounds');
  // A child-process DOM rectangle is in artboard coordinates.
  const rect = await target.evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height, viewportWidth: innerWidth };
  });
  const scale = box.width / rect.viewportWidth;
  return { x: box.x + rect.x * scale, y: box.y + rect.y * scale, width: rect.width * scale, height: rect.height * scale };
}

async function zoomFromPreview(page: Page, frame: Locator, deltaY: number, factor: number) {
  const box = await frame.boundingBox();
  if (!box) throw new Error('Missing live artboard bounds');
  const previousZoom = await canvasScale(page);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.keyboard.down('Control');
  try {
    await page.mouse.wheel(0, deltaY);
    await expect.poll(() => canvasScale(page)).toBeCloseTo(previousZoom * factor, 4);
  } finally {
    await page.keyboard.up('Control');
  }
}

for (const dpr of [1, 1.25, 1.5, 2]) {
  test(`artboard stays live and keeps its layout viewport across camera zoom at DPR ${dpr}`, async ({ design }, info) => {
    // Emulating DPR on the editor alone leaves out-of-process frames at the browser's original DPR.
    const browser = await chromium.launch({ args: [`--force-device-scale-factor=${dpr}`] });
    try {
      const page = await browser.newPage({ viewport, deviceScaleFactor: dpr });
      await setCanvasPreferences(page, 'dark', 'ru');
      await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId })}`);
      const frame = board(page, artboardId).locator('iframe');
      const preview = frame.contentFrame();
      const lead = preview.locator('.lead');
      await expect(lead).toBeVisible();
      await lead.evaluate(element => { element.setAttribute('data-test-live-preview', ''); });

      const verify = async (label: string) => {
        await expect(board(page, artboardId)).toHaveAttribute('data-preview-status', 'live');
        await expect(frame).toHaveCount(1);
        await expect(lead).toHaveAttribute('data-test-live-preview', '');
        await expect(frame).toHaveCSS('filter', 'opacity(1)');
        await expect(page.locator('.canvas-space')).toHaveCSS('will-change', 'auto');
        const zoom = await canvasScale(page);
        await expect.poll(async () => Math.abs(await lead.evaluate(() => devicePixelRatio) / dpr - zoom)).toBeLessThan(0.004);
        const size = await lead.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }));
        // Chromium rounds the raster bounds to device pixels before exposing the layout viewport.
        const tolerance = Math.ceil(1 / size.dpr);
        expect(Math.abs(size.width - 1120)).toBeLessThanOrEqual(tolerance);
        expect(Math.abs(size.height - 800)).toBeLessThanOrEqual(tolerance);
        expect(await frame.evaluate(element => {
          const workspace = element.closest('.workspace');
          if (!workspace) throw new Error('Preview is outside the canvas');
          return [workspace.scrollLeft, workspace.scrollTop];
        })).toEqual([0, 0]);
        await lead.evaluate(async () => { await document.fonts.ready; });
        const text = await previewBounds(frame, lead);
        await page.screenshot({ path: info.outputPath(`${label}.png`), clip: {
          x: Math.floor(text.x) - 4,
          y: Math.floor(text.y) - 4,
          width: Math.min(Math.ceil(text.width) + 8, 660),
          height: Math.ceil(text.height) + 8,
        } });
      };

      await chooseZoom(page, '100%');
      await expect.poll(() => canvasScale(page)).toBe(1);
      await verify('100-percent');
      await chooseZoom(page, 'Уместить макет');
      await expect.poll(() => canvasScale(page)).toBeCloseTo(0.78, 2);
      await verify('fit-artboard');
      // Restore the original visual checkpoints near 107% and 60%.
      await zoomFromPreview(page, frame, -360, wheelTick120Factor ** 3);
      await zoomFromPreview(page, frame, -5, Math.exp(0.03));
      await verify('zoomed-in');
      await zoomFromPreview(page, frame, 720, wheelTick120Factor ** -6);
      await verify('zoomed-out');

      await frame.evaluate(element => {
        const previewWindow = (element as HTMLIFrameElement).contentWindow;
        const listener = (event: MessageEvent) => {
          if (event.source !== previewWindow || event.data?.type !== 'interaction-state' || event.data?.payload?.mode !== 'view') return;
          element.setAttribute('data-test-view-ready', '');
          window.removeEventListener('message', listener);
        };
        window.addEventListener('message', listener);
      });
      await page.getByRole('button', { name: 'Просмотр', exact: true }).click();
      await expect(frame).toHaveAttribute('data-test-view-ready', '');
      const button = await previewBounds(frame, preview.getByRole('button', { name: 'Start your workspace' }));
      await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
      await expect(preview.locator('#notice')).toHaveText('Your workspace is ready to begin.');
    } finally {
      await browser.close();
    }
  });
}
