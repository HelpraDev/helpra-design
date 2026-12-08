import { expect, type Locator } from '@playwright/test';

export async function expectTransparentOpenDsControls(header: Locator): Promise<void> {
  for (const selector of ['.ds-shell-brand', '#system-trigger']) {
    const control = header.locator(selector);
    await expect(control).toBeVisible();
    expect(await control.evaluate(element => getComputedStyle(element).backgroundColor), selector).toBe('rgba(0, 0, 0, 0)');
    await expect(control).toHaveCSS('background-image', 'none');
    await expect(control).toHaveCSS('border-style', 'none');
    await expect(control).toHaveCSS('box-shadow', 'none');
  }
}
