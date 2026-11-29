import type { Locator, Page } from "@playwright/test";

export async function drawOnArtboard(page: Page, frame: Locator) {
  await page.getByTestId("tool-pencil").click();
  const box = await frame.locator(".artboard-paper").boundingBox();
  if (!box) throw new Error("The drawing artboard has no visible paper");
  const x = box.x + box.width * 0.43;
  const y = box.y + box.height * 0.42;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 42, y + 28, { steps: 8 });
  await page.mouse.up();
  await page.getByTestId("pencil-confirm").click();
  return page.getByTestId("drawing-composer");
}
