import { expect, type Page } from '@playwright/test';

export async function expectCanvasBreadcrumbNavigation(page: Page): Promise<void> {
  const breadcrumb = page.getByTestId('canvas-breadcrumb');
  const trigger = breadcrumb.locator('.canvas-breadcrumb-trigger');
  const panel = page.getByTestId('canvas-nav-panel');

  async function expectOpen(open: boolean) {
    await expect(breadcrumb.locator('input, textarea, [contenteditable="true"]')).toHaveCount(0);
    await expect(trigger).toHaveAttribute('aria-expanded', String(open));
    if (open) await expect(panel).toBeVisible();
    else await expect(panel).toBeHidden();
  }

  await expectOpen(false);
  const separators = breadcrumb.locator('.breadcrumb-sep');
  await expect(separators).toHaveCount(2);
  const segments = [
    breadcrumb.locator('.breadcrumb-canvas'), breadcrumb.locator('.breadcrumb-project'),
    breadcrumb.locator('.breadcrumb-page'), breadcrumb.locator('.chooser-chevron'),
    ...await separators.all(),
  ];
  for (const segment of segments) {
    await segment.click();
    await expectOpen(true);
    await segment.click();
    await expectOpen(false);
    await segment.dblclick();
    await expectOpen(true);
    await segment.dblclick();
    await expectOpen(false);
  }

  await trigger.click({ position: { x: 3, y: 18 } });
  await expectOpen(true);
  await trigger.press('Enter');
  await expectOpen(false);
  await trigger.press('Space');
  await expectOpen(true);
}
