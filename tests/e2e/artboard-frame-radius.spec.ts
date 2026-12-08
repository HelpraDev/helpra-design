import type { Locator } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { manifestSchema } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/demo.js';
import { wheelDeltaForZoom } from '../ui/wheel-zoom.js';
import { expect, test } from './fixture.js';

const artboardId = 'artboard-landing-desktop';

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Missing bounds for ${locator}`);
  return box;
}

for (const theme of ['dark', 'light']) {
  test(`artboard corners, selection, resize and comments in ${theme}`, async ({ page, design }) => {
    await page.addInitScript(theme => localStorage.setItem('helpra-design-ui-theme', theme), theme);
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
    const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
    const paper = frame.locator('.artboard-paper');
    const host = frame.locator('.preview-host[data-preview-layer="current"]');
    const title = frame.locator('.frame-title');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(host.locator('iframe')).toBeVisible();
    await expect(frame).toHaveClass(/\bactive\b/);
    await expect(paper).toHaveCSS('outline-width', '2px');
    for (const surface of [paper, host]) {
      await expect(surface).toHaveCSS('border-radius', '17px', { timeout: 2500 });
    }
    await expect(paper).toHaveCSS('overflow', 'hidden');
    await expect(host).toHaveCSS('overflow', 'clip');

    // The title sits above the clipped surface and still selects the frame.
    await expect(frame).toHaveCSS('overflow', 'visible');
    expect((await bounds(title)).y).toBeLessThan((await bounds(paper)).y);
    await title.click();
    await page.getByRole('button', { name: 'Свойства', exact: true }).click();
    const inspector = page.getByTestId('minimal-inspector');
    await expect(inspector.locator('[data-radius="17"]')).toHaveAttribute('aria-pressed', 'true');
    const width = inspector.getByTestId('inspector-width');
    const height = inspector.getByTestId('inspector-height');
    await width.fill('680');
    await width.press('Enter');
    await height.fill('460');
    await height.press('Enter');
    await expect(host).toHaveCSS('width', '680px');
    await expect(host).toHaveCSS('height', '460px');
    await expect(host).toHaveCSS('border-radius', '17px');
    await page.getByRole('button', { name: 'Свойства', exact: true }).click();

    await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
    await page.locator('.zoom-presets').getByRole('button', { name: '100%', exact: true }).click();
    await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
    const pick = host.locator('.region-overlay');
    await expect(pick).toHaveCSS('border-radius', '17px');
    const surface = await bounds(host);
    const corner = { x: surface.x + 2, y: surface.y + 2 };
    const start = { x: surface.x + 22, y: surface.y + 5 };
    const isPickSurface = (point: { x: number; y: number }) => page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.matches('.region-overlay') ?? false, point,
    );
    expect(await isPickSurface(corner)).toBe(false);
    expect(await isPickSurface(start)).toBe(true);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(surface.x - 8, surface.y + 90, { steps: 8 });
    await expect(host.locator('.region-rect')).toBeVisible();
    await page.mouse.up();

    const draft = page.getByRole('region', { name: 'Новый комментарий' });
    const outline = page.locator('.comment-outline-clip');
    await expect(outline).toHaveCSS('border-radius', '17px');
    await expect(outline).toHaveCSS('overflow', 'hidden');
    expect(await bounds(outline)).toEqual(surface);
    await expect(outline.locator('.comment-area-outline')).toBeVisible();
    const body = draft.getByRole('textbox', { name: 'Текст комментария' });
    await body.fill('Проверить угол макета');
    await expect(draft.getByRole('button', { name: 'Добавить комментарий', exact: true })).toBeEnabled();
    await body.press('Enter');
    await expect(draft).toHaveCount(0);

    const pin = page.locator('.comment-pin[data-thread-id]');
    await expect(pin).toBeVisible();
    expect((await bounds(pin)).y).toBeLessThan(surface.y);
    await pin.click();
    await expect(page.getByRole('region', { name: 'Обсуждение комментария' })).toBeVisible();
    await expect(outline.locator('.comment-area-outline')).toBeVisible();
  });
}

test('A portable project persists explicit 0px and 17px radii across reload and fullscreen preview', async ({ page, design }) => {
  const rootPath = join(design.root, 'works-radius-fixture');
  await createDemoProject(rootPath);
  const path = join(rootPath, 'design.manifest.json');
  const manifest = manifestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  await writeFile(path, JSON.stringify({ ...manifest, projectId: 'sample-radius-project' }));
  const { workingCopyId } = await design.workspace.openProject({ rootPath });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  const paper = frame.locator('.artboard-paper');
  const host = frame.locator('.preview-host[data-preview-layer="current"]');
  const properties = page.getByRole('button', { name: 'Свойства', exact: true });
  const inspector = page.getByTestId('minimal-inspector');
  for (const radius of [0, 17]) {
    await expect(host.locator('iframe')).toBeVisible();
    await properties.click();
    const saved = page.waitForResponse('**/api/operations/design_set_artboard_appearance');
    await inspector.locator(`[data-radius="${radius}"]`).click();
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await expect(paper).toHaveCSS('border-radius', `${radius}px`);
    await expect(host).toHaveCSS('border-radius', `${radius}px`);
    await paper.hover();
    await frame.getByRole('button', { name: 'Открыть макет в просмотре', exact: true }).click();
    const fullscreen = page.locator('.fullscreen-play-frame:not([inert]) .fullscreen-play-paper');
    await expect(fullscreen).toHaveCSS('border-radius', `${radius}px`);
    await expect(fullscreen).toHaveCSS('overflow', 'clip');
    await expect(fullscreen).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(fullscreen.locator('.preview-host')).toHaveCSS('border-radius', `${radius}px`);
    await page.keyboard.press('Escape');
    await expect(fullscreen).toHaveCount(0);
  }
});

test('the preview host cannot scroll out of alignment at 150% zoom', async ({ page, design }) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  const paper = frame.locator('.artboard-paper');
  const host = frame.locator('.preview-host[data-preview-layer="current"]');
  const iframe = host.locator('iframe');
  await expect(iframe).toBeVisible();
  const zoom = page.getByRole('button', { name: 'Масштаб', exact: true });
  await zoom.click();
  await page.locator('.zoom-presets').getByRole('button', { name: '100%', exact: true }).click();
  await expect(zoom).toHaveText('100%');
  const workspace = page.locator('.workspace');
  const origin = await bounds(workspace);
  await workspace.dispatchEvent('wheel', { ctrlKey: true, deltaY: wheelDeltaForZoom(1, 1.5),
    clientX: origin.x + origin.width / 2, clientY: origin.y + origin.height / 2 });
  await expect(zoom).toHaveText('150%');
  await expect.poll(() => host.evaluate(element => element.querySelector('iframe')?.currentCSSZoom)).toBeGreaterThan(1.4);

  const before = await bounds(iframe);
  const scroll = await host.evaluate(element => {
    element.scrollTo(120, 120);
    return { left: element.scrollLeft, top: element.scrollTop };
  });
  expect(scroll).toEqual({ left: 0, top: 0 });
  const after = await bounds(iframe);
  const surface = await bounds(paper);
  expect(after).toEqual(before);
  expect(after.x).toBeCloseTo(surface.x, 2);
  expect(after.y).toBeCloseTo(surface.y, 2);
});
