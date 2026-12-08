import { expect, type Locator, type Page } from "@playwright/test";

/** Map preview CSS pixels to the page. Playwright's iframe target coordinates
 * can omit the canvas transform or the preview's layout zoom. */
export async function commentTargetPoint(target: Locator, xRatio = 0.5, yRatio = 0.5) {
  const element = await target.elementHandle();
  try {
    const frame = await element.ownerFrame();
    if (!frame) throw new Error("Comment target has no document");
    const point = await element.evaluate((node, { xRatio, yRatio }) => {
      const box = node.getBoundingClientRect();
      return { x: box.x + box.width * xRatio, y: box.y + box.height * yRatio, width: innerWidth, height: innerHeight };
    }, { xRatio, yRatio });
    if (!frame.parentFrame()) return { x: point.x, y: point.y };
    const iframe = await frame.frameElement();
    try {
      const bounds = await iframe.boundingBox();
      if (!bounds) throw new Error("Preview has no bounds");
      return { x: bounds.x + point.x * bounds.width / point.width, y: bounds.y + point.y * bounds.height / point.height };
    } finally { await iframe.dispose(); }
  } finally { await element.dispose(); }
}

export async function pickCommentTarget(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  const card = page.locator(".canvas-thread-popup");
  if (await card.isVisible()) {
    await card.getByRole("button", { name: /^(Close comment|Закрыть комментарий)$/ }).click();
  }
  const point = await commentTargetPoint(target);
  await expect.poll(() => page.evaluate(({ x, y }) =>
    document.elementFromPoint(x, y)?.matches("[data-comment-pick]"), point)).toBe(true);
  await page.mouse.click(point.x, point.y);
}
