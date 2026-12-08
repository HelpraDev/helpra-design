import { expect, test } from '@playwright/test';
import { longTokenName, tokenRevealMask, tokenTableWidths, verifyLongTokenConfirmation, verifyLongTokenReveal,
  verifyRevokeFocus, verifyStackedTokenDivider, verifyTokenColumns, verifyTokenTable } from '../fixtures/access-tokens-browser.js';
import { focusThemes } from '../fixtures/focus-styles.js';
import { captureReview } from '../ui/review-screenshots.js';

for (const theme of focusThemes) {
  for (const language of ['en', 'ru'] as const) {
    test(`public Access tokens columns fit at desktop widths in ${theme} ${language}`, async ({ page }, info) => {
      await page.addInitScript(({ theme, language }) => {
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, { theme, language });
      await page.goto('/?view=home&settings=tokens');
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const row = page.getByRole('row').filter({ hasText: 'Demo review' });
      for (const width of tokenTableWidths) {
        await test.step(`${width}px`, async () => {
          await page.setViewportSize({ width, height: 1000 });
          await verifyTokenColumns(page, row);
          if (width === 761 && language === 'ru') await captureReview(page, info, `sandbox-${theme}-ru-761.png`);
        });
      }
    });
  }

  test(`public Access tokens aligns with Connected devices in ${theme}`, async ({ page }, info) => {
    await page.addInitScript(value => {
      localStorage.setItem('helpra-design-ui-theme', value);
      localStorage.setItem('helpra.ui.language', 'en');
    }, theme);
    await page.goto('/?view=home&settings=tokens');

    const row = page.getByRole('row').filter({ hasText: 'Demo review' });
    await verifyTokenTable(page, row, theme);
    await captureReview(page, info, `sandbox-tokens-${theme}.png`);

    const action = row.getByRole('button');
    await verifyRevokeFocus(action);
    await captureReview(page, info, `sandbox-${theme}-1440-focus.png`);
    await page.getByRole('heading', { level: 1 }).click();

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await verifyTokenTable(page, row, theme, 'stacked');
    }
    await verifyRevokeFocus(action);
    await captureReview(page, info, `sandbox-${theme}-320-focus.png`);

    await row.getByRole('button', { name: 'Revoke «Demo review»' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(page.getByText('You have no personal access tokens.')).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Connected devices' })).toBeVisible();
  });

  test(`public Access tokens keeps a long name and both rows usable at 320px in ${theme}`, async ({ page }, info) => {
    await page.addInitScript(theme => {
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', 'en');
    }, theme);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto('/?view=home&settings=tokens');
    await page.getByRole('button', { name: 'Create token', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill(longTokenName);
    await dialog.getByRole('button', { name: 'Create token', exact: true }).click();

    const secret = page.getByRole('textbox', { name: 'New personal access token' });
    await expect(secret).toBeVisible();
    await verifyLongTokenReveal(secret);
    await captureReview(page, info, `sandbox-${theme}-320-long-reveal.png`, tokenRevealMask);
    await verifyStackedTokenDivider(page);
    await captureReview(page.getByRole('table'), info, `sandbox-${theme}-320-two-rows.png`);

    const row = page.getByRole('row').filter({ hasText: longTokenName });
    await row.getByRole('button').click();
    const revoke = dialog.getByRole('button', { name: 'Revoke', exact: true });
    await verifyLongTokenConfirmation(dialog, dialog.getByRole('button', { name: 'Cancel', exact: true }), revoke);
    await captureReview(page, info, `sandbox-${theme}-320-long-confirm.png`, tokenRevealMask);
    await revoke.click();
    await expect(row).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: 'Demo review' })).toBeVisible();
  });
}
