import { expect, type Locator, type Page } from "@playwright/test";

export async function pickCommentTarget(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  const bounds = await target.boundingBox();
  if (!bounds) throw new Error("Comment target has no bounds");
  const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  await expect.poll(() => page.evaluate(({ x, y }) =>
    document.elementFromPoint(x, y)?.matches("[data-comment-pick]"), point)).toBe(true);
  await page.mouse.click(point.x, point.y);
}
