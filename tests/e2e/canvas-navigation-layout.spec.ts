import { randomUUID } from 'node:crypto';
import type { Locator } from '@playwright/test';
import { z } from 'zod';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { captureCanvasNavigation, expectCanvasNavigationLayout, expectCanvasNavigationStates, expectCanvasSelectorLayout } from '../ui/canvas-navigation-layout.js';
import { expect, test } from './fixture.js';
import { applySchema } from './schemas.js';

const canvasId = 'canvas-landing';
const langCases = {
  ru: { page: '20 · Дизайн', empty: 'На холсте пока нет макетов', long: 'Название для проверки обрезки текста'.repeat(3) },
  en: { page: '20 · Design', empty: 'No artboards on this canvas yet', long: 'A long title to check text truncation'.repeat(3) },
} as const;

async function expectTruncation(label: Locator, truncated: boolean) {
  await expect(label).toHaveCSS('text-overflow', 'ellipsis');
  await expect(label).toHaveCSS('white-space', 'nowrap');
  expect(await label.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(truncated);
}

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`aligns the canvas navigation and prioritizes the page in ${theme}/${language}`, async ({ page, design }) => {
      const { page: pageName, empty, long } = langCases[language];
      const { workingCopyId, contentRevision } = design;
      const { contentRevision: pageRevision, steps: [[created]] } = await design.client.operation('design_batch_topology', {
        workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(),
        steps: [
          { kind: 'create', entity: 'page', parentId: canvasId, value: { name: pageName } },
          { kind: 'rename', entity: 'canvas', id: canvasId, value: { name: 'Helpra Design' } },
        ],
      }, applySchema.extend({ steps: z.tuple([z.tuple([z.object({ id: z.string() })]), z.unknown()]) }));
      const { contentRevision: revision } = await design.client.operation('design_update_project', {
        workingCopyId, expectedRevision: pageRevision, name: 'Sample Project',
      }, applySchema.pick({ contentRevision: true }));
      const url = `${design.controlOrigin}/?${new URLSearchParams({ workingCopyId, canvasId, pageId: created.id })}`;
      await setCanvasPreferences(page, theme, language);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.goto(url);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const status = page.getByRole('heading', { name: empty, exact: true });
      await expect(status).toBeVisible();
      await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
      await page.evaluate(() => document.fonts.ready);
      await expectCanvasNavigationLayout(page);
      await captureCanvasNavigation(page, `local-${theme}-${language}-desktop`);

      const trigger = page.getByTestId('canvas-breadcrumb').getByRole('button');
      await trigger.click();
      await page.setViewportSize({ width: 300, height: 600 });
      await expectCanvasNavigationLayout(page, false);
      await expect(status).toBeInViewport();
      await expect.poll(async () => {
        const [copy, panel, toolbar] = await Promise.all([
          status.boundingBox(), page.getByTestId('canvas-nav-panel').boundingBox(), page.locator('.editor-toolbar').boundingBox(),
        ]);
        return copy && panel && toolbar && copy.y >= panel.y + panel.height && copy.y + copy.height <= toolbar.y;
      }).toBe(true);
      await captureCanvasNavigation(page, `local-${theme}-${language}-narrow`);

      const { contentRevision: longCanvasRevision } = await design.client.operation('design_batch_topology', {
        workingCopyId, expectedRevision: revision, operationId: randomUUID(),
        steps: [{ kind: 'rename', entity: 'canvas', id: canvasId, value: { name: long } }],
      }, applySchema);
      const { contentRevision: longParentRevision } = await design.client.operation('design_update_project', {
        workingCopyId, expectedRevision: longCanvasRevision, name: long,
      }, applySchema.pick({ contentRevision: true }));
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.reload();
      const breadcrumb = page.getByTestId('canvas-breadcrumb');
      const canvasLabel = breadcrumb.locator('.breadcrumb-canvas');
      await expect(canvasLabel).toHaveText(long);
      await expectCanvasNavigationLayout(page);
      await expectTruncation(breadcrumb.locator('.breadcrumb-project'), true);
      await expectTruncation(canvasLabel, true);
      await expectTruncation(breadcrumb.locator('.breadcrumb-page'), false);
      const canvasTitle = page.getByTestId('canvas-nav-panel').locator('.canvas-nav-switch .truncate');
      await expect(canvasTitle).toHaveText(long);
      await expectTruncation(canvasTitle, true);
      await expectCanvasSelectorLayout(page);
      await expectCanvasNavigationStates(page);

      await design.client.operation('design_batch_topology', {
        workingCopyId, expectedRevision: longParentRevision, operationId: randomUUID(),
        steps: [{ kind: 'rename', entity: 'page', id: created.id, value: { name: long } }],
      }, applySchema);
      await page.reload();
      const currentPage = breadcrumb.locator('.breadcrumb-page');
      await expect(currentPage).toHaveText(long);
      await expectTruncation(currentPage, true);
      await expectCanvasNavigationLayout(page);
    });
  }
}
