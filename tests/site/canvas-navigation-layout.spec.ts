import { expect, test } from '@playwright/test';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { captureCanvasNavigation, expectCanvasNavigationLayout } from '../ui/canvas-navigation-layout.js';

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`shares the canvas navigation layout in the static sandbox ${theme}/${language}`, async ({ page }) => {
      await setCanvasPreferences(page, theme, language);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.goto('/');
      await page.getByRole('button', { name: language === 'ru' ? 'Перейти к демо' : 'Explore demo', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expectCanvasNavigationLayout(page);
      await captureCanvasNavigation(page, `sandbox-${theme}-${language}-desktop`);

      await page.getByTestId('canvas-breadcrumb').getByRole('button').click();
      await page.setViewportSize({ width: 300, height: 600 });
      await expectCanvasNavigationLayout(page, false);
      const github = page.locator('.app-header').getByRole('link', { name: 'GitHub' });
      await expect(github.locator('span')).toBeHidden();
      await expect(github).toBeInViewport({ ratio: 1 });
      await captureCanvasNavigation(page, `sandbox-${theme}-${language}-narrow`);
    });
  }
}
