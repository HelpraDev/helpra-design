import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { expect, test, type DesignScenario } from './fixture.js';
import { applySchema } from './schemas.js';

const viewports = [
  { width: 1440, height: 960 },
  { width: 768, height: 880 },
  { width: 360, height: 700 },
  { width: 320, height: 568 },
];
const copy = {
  ru: ['На холсте пока нет макетов', 'В выбранном холсте или странице нет макетов для просмотра.'],
  en: ['No artboards on this canvas yet', 'The selected canvas or page has no artboards to view.'],
} as const;

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`No bounds for ${locator}`);
  return { left: box.x, right: box.x + box.width, top: box.y, bottom: box.y + box.height };
}

async function expectFullCopy(status: Locator) {
  const clipped = await status.evaluate(state => {
    const clip = state.parentElement?.getBoundingClientRect();
    if (!clip) throw new Error('Missing empty-state area');
    const parts = state.querySelectorAll('.helpra-state__title, .helpra-state__description, .helpra-state__icon');
    return [...parts].flatMap(part => {
      if (part.matches('.helpra-state__icon') && getComputedStyle(part).display === 'none') return [];
      const range = document.createRange();
      range.selectNodeContents(part);
      const boxes = part.matches('.helpra-state__icon') ? part.getClientRects() : range.getClientRects();
      const cut = !boxes.length || [...boxes].some(box => box.width <= 0 || box.height <= 0 ||
        box.left < clip.left - 1 || box.right > clip.right + 1 || box.top < clip.top - 1 || box.bottom > clip.bottom + 1);
      return cut ? [part.className] : [];
    });
  });
  expect(clipped).toEqual([]);
}

async function expectClearStatus(page: Page, status: Locator, drawers: Locator[], belowDrawers: boolean) {
  await settleLayout(page);
  await expectFullCopy(status);
  const workspace = page.locator('.workspace');
  const [area, content, breadcrumb, zoom, tools, ...panels] = await Promise.all([
    bounds(workspace), bounds(status), bounds(page.getByTestId('canvas-breadcrumb')),
    bounds(page.locator('.zoom-control')), bounds(page.locator('.editor-toolbar')), ...drawers.map(bounds),
  ]);
  const obstacles = [['breadcrumb', breadcrumb], ['zoom', zoom], ['tools', tools],
    ...panels.map((panel, index) => [`drawer ${index + 1}`, panel] as const)] as const;
  for (const [label, obstacle] of obstacles) {
    expect(content.right <= obstacle.left || content.left >= obstacle.right ||
      content.bottom <= obstacle.top || content.top >= obstacle.bottom, `status clears ${label}`).toBe(true);
  }
  expect(content.left).toBeGreaterThan(area.left);
  expect(content.right).toBeLessThan(area.right);
  expect(content.top).toBeGreaterThanOrEqual(Math.max(breadcrumb.bottom, zoom.bottom));
  expect(content.bottom).toBeLessThanOrEqual(tools.top);

  let left = area.left;
  let right = area.right;
  let top = Math.max(breadcrumb.bottom, zoom.bottom);
  for (const panel of panels) {
    if (belowDrawers) top = Math.max(top, panel.bottom);
    else if (panel.left - area.left < area.right - panel.right) left = Math.max(left, panel.right);
    else right = Math.min(right, panel.left);
  }
  expect(Math.abs((content.left + content.right - left - right) / 2)).toBeLessThan(16);
  expect(Math.abs((content.top + content.bottom - top - tools.top) / 2)).toBeLessThan(24);
}

async function openEmptyPage(page: Page, design: DesignScenario, theme: 'dark' | 'light', language: 'ru' | 'en',
  reducedMotion: 'reduce' | 'no-preference' = 'reduce') {
  const { workingCopyId, contentRevision } = design;
  const { steps: [[created]] } = await design.client.operation('design_batch_topology', {
    workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(),
    steps: [{ kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Empty page' } }],
  }, applySchema.extend({ steps: z.tuple([z.tuple([z.object({ id: z.string() })])]) }));
  await setCanvasPreferences(page, theme, language);
  await page.emulateMedia({ colorScheme: theme, reducedMotion });
  await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId, canvasId: 'canvas-landing', pageId: created.id })}`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(page.locator('html')).toHaveAttribute('lang', language);
  await expect(page.getByRole('heading', { name: copy[language][0], exact: true })).toBeVisible();
  await expect(page.getByText(copy[language][1], { exact: true })).toBeVisible();
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  return created.id;
}

async function capture(page: Page, name: string) {
  const directory = process.env.HELPRA_CANVAS_STATUS_SCREENSHOT_DIR;
  if (directory) await page.screenshot({ path: join(directory, `${name}.png`) });
}

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`empty page clears floating canvas controls in ${theme}/${language}`, async ({ page, design }) => {
      await openEmptyPage(page, design, theme, language);

      const status = page.locator('.workspace .empty-state');
      const navigation = page.getByTestId('canvas-nav-panel');
      const navTrigger = page.getByTestId('canvas-breadcrumb').getByRole('button');
      const discussions = page.getByTestId('discussions-panel');
      const discussionTrigger = page.locator('.comment-list-toggle');
      const inspector = page.locator('.minimal-inspector');
      const inspectorTrigger = page.locator('.zoom-properties-toggle');
      const workspace = page.locator('.workspace');
      const camera = page.locator('.canvas-space');
      const zoom = page.locator('.zoom-readout button');
      await zoom.click();
      await page.getByRole('button', { name: '100%', exact: true }).click();
      await expect(zoom).toHaveText('100%');

      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        const surfaceBefore = await bounds(workspace);
        const cameraBefore = await camera.getAttribute('style');
        for (const open of [false, true]) {
          if (open) await navTrigger.click();
          await expect(navigation).toHaveCount(open ? 1 : 0);
          await expectClearStatus(page, status, open ? [navigation] : [], open && viewport.width <= 360);
          expect(await bounds(workspace)).toEqual(surfaceBefore);
          expect(await camera.getAttribute('style')).toEqual(cameraBefore);
          await capture(page, `${theme}-${language}-${viewport.width}-nav-${open ? 'open' : 'closed'}`);
        }

        for (const [trigger, drawer] of [[discussionTrigger, discussions], [inspectorTrigger, inspector]] as const) {
          await trigger.click();
          await expect(drawer).toBeVisible();
          await expectClearStatus(page, status, [navigation, drawer], viewport.width !== 1440);
          expect(await bounds(workspace)).toEqual(surfaceBefore);
          expect(await camera.getAttribute('style')).toEqual(cameraBefore);
          await trigger.click();
          await expect(drawer).toHaveCount(0);
        }
        await navTrigger.click();
        await expect(navigation).toHaveCount(0);
        await expectClearStatus(page, status, [], false);
        expect(await bounds(workspace)).toEqual(surfaceBefore);
        expect(await camera.getAttribute('style')).toEqual(cameraBefore);
      }
    });
  }
}

test('short canvases keep the whole empty message visible with drawers and a notification', async ({ page, design }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const pageId = await openEmptyPage(page, design, 'light', 'en');
  const status = page.locator('.workspace .empty-state');
  const navigation = page.getByTestId('canvas-nav-panel');
  const camera = page.locator('.canvas-space');
  const workspace = page.locator('.workspace');
  const initialSurface = await bounds(workspace);
  const initialCamera = await camera.getAttribute('style');
  await page.getByTestId('canvas-breadcrumb').getByRole('button').click();
  const toolbar = page.locator('.editor-toolbar');
  const toolbarTop = (await bounds(toolbar)).top;
  await navigation.locator(`[data-nav-page-menu="${pageId}"]`).click();
  await page.getByRole('menuitem', { name: 'Copy link', exact: true }).click();
  const notice = page.locator('.global-notice');
  await expect(notice).toContainText('Page link copied');
  await expect.poll(async () => (await bounds(toolbar)).top).toBeLessThan(toolbarTop);
  await expectClearStatus(page, status, [navigation], true);
  expect(await bounds(workspace)).toEqual(initialSurface);
  expect(await camera.getAttribute('style')).toEqual(initialCamera);
  await capture(page, '320x568-copy-link');
  await notice.getByRole('button').click();
  await expect(notice).toHaveCount(0);
  await expect.poll(async () => (await bounds(toolbar)).top).toBe(toolbarTop);

  const approvalsTrigger = page.locator('.header-approvals-btn');
  const approvals = page.locator('.approvals-panel');
  await approvalsTrigger.click();
  await expect(approvals).toBeVisible();
  await expectClearStatus(page, status, [navigation, approvals], true);
  const approvalsScroll = approvals.locator('.approvals-scroll');
  await approvalsScroll.hover();
  await page.mouse.wheel(0, 160);
  await expect.poll(() => approvalsScroll.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  expect(await bounds(workspace)).toEqual(initialSurface);
  expect(await camera.getAttribute('style')).toEqual(initialCamera);
  await capture(page, '320x568-approvals');
  await approvalsTrigger.click();
  await expect(approvals).toHaveCount(0);

  await page.setViewportSize({ width: 320, height: 480 });
  await expectClearStatus(page, status, [navigation], true);
  await capture(page, '320x480-nav');
  const navScroll = navigation.locator('.canvas-nav-scroll');
  await navScroll.hover();
  await page.mouse.wheel(0, 80);
  await expect.poll(() => navScroll.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await page.mouse.wheel(0, -80);
  await expect.poll(() => navScroll.evaluate(node => node.scrollTop)).toBe(0);

  await page.setViewportSize({ width: 360, height: 400 });
  await expectClearStatus(page, status, [navigation], true);
  await capture(page, '360x400-nav-compact');

  await page.setViewportSize({ width: 768, height: 390 });
  await page.locator('.comment-list-toggle').click();
  const discussions = page.getByTestId('discussions-panel');
  await expect(discussions).toBeVisible();
  await expectClearStatus(page, status, [navigation, discussions], true);
  await capture(page, '768x390-nav-discussions');

  await page.setViewportSize({ width: 768, height: 360 });
  await expectClearStatus(page, status, [navigation, discussions], true);
  await capture(page, '768x360-nav-discussions-compact');
});

async function settleLayout(page: Page, drawer?: Locator) {
  if (drawer) await drawer.evaluate(async element => {
    await Promise.allSettled(element.getAnimations().map(animation => animation.finished));
  });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test('the empty message settles to the same position before and after resizing', async ({ page, design }) => {
  await page.setViewportSize({ width: 880, height: 880 });
  await openEmptyPage(page, design, 'dark', 'en', 'no-preference');
  const navigation = page.getByTestId('canvas-nav-panel');
  const discussions = page.getByTestId('discussions-panel');
  const status = page.locator('.workspace .empty-state');
  await page.getByTestId('canvas-breadcrumb').getByRole('button').click();
  await settleLayout(page, navigation);
  await page.locator('.comment-list-toggle').click();
  await expect(discussions).toHaveCSS('animation-name', 'canvas-panel-in');
  await settleLayout(page, discussions);
  const settled = await bounds(status);
  await capture(page, '880x880-settled');
  await page.setViewportSize({ width: 880, height: 881 });
  await settleLayout(page);
  await page.setViewportSize({ width: 880, height: 880 });
  await settleLayout(page);
  expect(await bounds(status)).toEqual(settled);
  await expectClearStatus(page, status, [navigation, discussions], true);
  await capture(page, '880x880-after-resize');
});
