import type { Locator, Page, TestInfo } from '@playwright/test';
import { join } from 'node:path';
import { z } from 'zod';
import { touchRecentOutputSchema } from '../../src/contracts/recents.js';
import { captureReview } from '../ui/review-screenshots.js';
import { expect, test } from './fixture.js';
import { gate } from './startup-splash-helpers.js';

const transparent = 'rgba(0, 0, 0, 0)';
const openingMark = '.canvas-opening-mark';

async function expectLandingReady(page: Page) {
  const artboard = page.locator('article.artboard.active');
  await expect(artboard.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
  await expect(artboard.locator('.preview-loading')).toHaveCount(0);
}

async function expectIdleBrand(brand: Locator) {
  await expect(brand).toHaveCSS('background-color', transparent);
  await expect(brand).toHaveCSS('background-image', 'none');
  await expect(brand).toHaveCSS('box-shadow', 'none');
  await expect(brand).not.toBeFocused();
  const highlighted = brand.page().locator(':is(:hover, :active, :focus-visible, [aria-pressed="true"], [aria-expanded="true"])');
  await expect(brand.and(highlighted)).toHaveCount(0);
}

async function expectTabFocus(page: Page, brand: Locator) {
  await page.keyboard.press('Tab');
  await expect(brand).toBeFocused();
  await expect(brand.and(page.locator(':focus-visible'))).toHaveCount(1);
  await expect(brand).toHaveCSS('background-color', transparent);
  await expect(brand).toHaveCSS('border-top-width', '0px');
  const ring = await brand.evaluate(button => {
    const sample = document.createElement('span');
    sample.style.boxShadow = '0 0 0 1px var(--focus-ring)';
    button.append(sample);
    const shadow = getComputedStyle(sample).boxShadow;
    sample.remove();
    return shadow;
  });
  expect(ring).not.toBe('none');
  await expect(brand).toHaveCSS('box-shadow', ring);
}

async function expectLoadingFocus(landmark: Locator, keyboard: boolean) {
  await expect(landmark).toBeFocused();
  await expect(landmark).toHaveAttribute('tabindex', '-1');
  await expect(landmark).toHaveCSS('outline-style', 'none');
  if (keyboard) await expect(landmark.and(landmark.page().locator(':focus-visible'))).toHaveCount(1);
}

async function expectPointerStates(brand: Locator) {
  const page = brand.page();
  await brand.hover();
  await expect(brand).not.toHaveCSS('background-image', 'none');
  await page.mouse.down();
  try {
    await expect(brand.and(page.locator(':active:not(:focus-visible)'))).toHaveCount(1);
    await expect(brand).toHaveCSS('background-color', transparent);
    await expect(brand).not.toHaveCSS('background-image', 'none');
    await expect(brand).toHaveCSS('box-shadow', 'none');
    await page.mouse.move(300, 25);
  } finally {
    await page.mouse.up();
  }
  await expect(brand).toHaveCSS('background-image', 'none');
  await expect(brand).toHaveCSS('box-shadow', 'none');
}

async function capture(page: Page, info: TestInfo, name: string) {
  if (process.env.HELPRA_UI_REVIEW_SCREENSHOTS) await captureReview(page, info, `${name}.png`);
}

async function holdTopology(page: Page) {
  const topology = gate();
  await page.route('**/api/operations/design_get_context', async route => {
    if (route.request().postDataJSON().detail === 'topology') await topology.pending;
    await route.continue();
  });
  return topology.release;
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`header brand in ${theme}`, () => {
    test.use({ colorScheme: theme, reducedMotion: 'no-preference' });

    test.beforeEach(async ({ page }) => {
      await page.addInitScript(value => localStorage.setItem('helpra-design-ui-theme', value), theme);
    });

    test('stays transparent after a project click during loading and on the canvas', async ({ design, page }, info) => {
      await page.goto(design.controlOrigin);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const release = await holdTopology(page);
      try {
        await page.getByRole('button', { name: 'Helpra Studio', exact: true }).click();
        await page.mouse.move(300, 450);
        await expect(page.locator(openingMark)).toBeVisible();
        await expect(page.locator('html')).not.toHaveAttribute('data-editor-transition');
        const loadingBrand = page.locator('.canvas-loading-header').getByRole('button');
        await expectIdleBrand(loadingBrand);
        await capture(page, info, `canvas-brand-${theme}-loading`);
        await expectPointerStates(loadingBrand);
      } finally {
        release();
      }

      const brand = page.locator('.app-header button.brand-home');
      await expect(page.locator(openingMark)).toHaveCount(0);
      await expectLandingReady(page);
      await expectIdleBrand(brand);
      await capture(page, info, `canvas-brand-${theme}-ready`);
      await expectPointerStates(brand);
    });

    test('hands keyboard focus to the canvas loading landmark and allows Tab to the brand', async ({ design, page }, info) => {
      await page.goto(design.controlOrigin);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const release = await holdTopology(page);
      const landmark = page.locator('main.canvas-loading');
      const brand = landmark.getByRole('button');
      try {
        await page.getByRole('button', { name: 'Helpra Studio', exact: true }).press('Enter');
        await expect(page.locator(openingMark)).toBeVisible();
        await expect(page.locator('html')).not.toHaveAttribute('data-editor-transition');
        await expectLoadingFocus(landmark, true);
        await expectIdleBrand(brand);
        await capture(page, info, `canvas-brand-${theme}-loading-landmark`);
        await expectTabFocus(page, brand);
        await capture(page, info, `canvas-brand-${theme}-loading-tab`);
      } finally {
        release();
      }
      await expect(page.locator('.editor-center')).toBeFocused();
    });

    test('stays transparent on direct entry and shows the keyboard focus ring', async ({ design, page }, info) => {
      const release = await holdTopology(page);
      const canvas = new URL(design.controlOrigin);
      canvas.searchParams.set('workingCopyId', design.workingCopyId);
      try {
        await page.goto(canvas.href);
        await expect(page.locator('.startup-splash')).toBeVisible();
        await expect(page.locator('.canvas-loading-header, .app-header')).toHaveCount(0);
      } finally {
        release();
      }

      const brand = page.locator('.app-header button.brand-home');
      await expect(page.locator('.startup-content')).not.toHaveAttribute('inert');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expectLandingReady(page);
      await expectIdleBrand(brand);
      await expectTabFocus(page, brand);
      await capture(page, info, `canvas-brand-${theme}-keyboard`);
    });

    for (const activation of ['pointer', 'keyboard'] as const) {
      test(`keeps design-system brand focus visible after ${activation} entry`, async ({ design, page }, info) => {
        const { systemId } = await design.client.operation('design_register_design_system',
          { rootPath: join(design.projectRoot, 'design-system') }, z.object({ systemId: z.string() }));
        await design.client.operation('design_touch_recent', { kind: 'design_system', systemId }, touchRecentOutputSchema);
        const chunk = gate();
        const reader = gate();
        const readerUrl = '**/api/operations/design_browse_design_system';
        await page.route(/\/assets\/SystemView-[^/]+\.js$/, async route => { await chunk.pending; await route.continue(); });
        await page.route(readerUrl, async route => { await reader.pending; await route.continue(); });

        const keyboard = activation === 'keyboard';
        const landmark = page.locator('main.ds-shell');
        const header = page.locator('.ds-shell-header');
        const brand = header.locator('button.ds-shell-brand');
        async function checkLoading(stage: 'chunk' | 'reader') {
          await expectLoadingFocus(landmark, keyboard);
          await expectIdleBrand(brand);
          const name = `system-brand-${theme}-${stage}-${activation}`;
          await capture(page, info, name);
          if (keyboard) {
            await expectTabFocus(page, brand);
            await capture(page, info, `${name}-tab`);
          } else {
            await expectPointerStates(brand);
          }
        }

        try {
          await page.goto(design.controlOrigin);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          const recent = page.locator('.recent-card').filter({ has: page.locator('.recent-thumb-ds') });
          if (keyboard) await recent.press('Enter');
          else {
            await recent.click();
            await page.mouse.move(300, 450);
          }
          await expect(page.locator('html')).not.toHaveAttribute('data-editor-transition');
          await checkLoading('chunk');
          const reading = page.waitForRequest(readerUrl);
          chunk.release();
          await reading;
          await checkLoading('reader');
        } finally {
          chunk.release();
          reader.release();
        }

        await expect(page.locator('.ds-workspace')).toBeFocused();
        await expectIdleBrand(brand);
        await capture(page, info, `system-brand-${theme}-ready-${activation}`);
        if (keyboard) {
          await header.click({ position: { x: 1, y: 24 } });
          await expectTabFocus(page, brand);
          await capture(page, info, `system-brand-${theme}-ready-tab`);
        } else {
          await expectPointerStates(brand);
        }
      });
    }
  });
}
