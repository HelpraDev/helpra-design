import { expect, type Locator, type Page } from '@playwright/test';

export async function expectBottomRightToast(page: Page, toast: Locator, right = 16) {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing viewport');
  await expect(toast).toBeVisible();
  await expect.poll(async () => {
    const box = await toast.boundingBox();
    if (!box) return null;
    return {
      bottom: Math.round(viewport.height - box.y - box.height),
      right: Math.round(viewport.width - box.x - box.width),
      lowerHalf: box.y + box.height / 2 > viewport.height / 2,
      rightHalf: box.x + box.width / 2 > viewport.width / 2,
    };
  }).toEqual({ bottom: 16, right, lowerHalf: true, rightHalf: true });
}
