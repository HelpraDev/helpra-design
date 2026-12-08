import { expect, test } from '@playwright/test';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { captureCanvasNavigation, expectCanvasNavigationLayout } from '../ui/canvas-navigation-layout.js';

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`shares the canvas navigation layout in Studio ${theme}/${language}`, async () => {
      const fixture = await externalEditorFixture({ tls: true });
      try {
        const browser = await fixture.launchBrowser();
        try {
          const page = await browser.newPage({ colorScheme: theme, reducedMotion: 'reduce', viewport: { width: 1440, height: 1000 } });
          await setCanvasPreferences(page, theme, language);
          await signIn(page, fixture.controlOrigin, admin.email, admin.password, language);
          await page.goto(`${fixture.controlOrigin}/?workingCopyId=${fixture.a.workingCopyId}`);
          await expect(page.locator('html')).toHaveAttribute('lang', language);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await expectCanvasNavigationLayout(page);
          await captureCanvasNavigation(page, `studio-${theme}-${language}-desktop`);

          await page.getByTestId('canvas-breadcrumb').getByRole('button').click();
          await page.setViewportSize({ width: 300, height: 600 });
          await expectCanvasNavigationLayout(page, false);
          await captureCanvasNavigation(page, `studio-${theme}-${language}-narrow`);
        } finally { await browser.close(); }
      } finally { await fixture.close(); }
    });
  }
}
