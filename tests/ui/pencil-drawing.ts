import { expect, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";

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

export async function drawAndEraseMiddle(page: Page, x: number, y: number) {
  const width = (size: number) => page.locator(`[data-pencil-width="${size}"]`);
  const strokes = page.locator("[data-draft-stroke-id]");
  const drag = async (fromX: number, fromY: number, toX: number, toY: number) => {
    await page.mouse.move(fromX, fromY);
    await page.mouse.down();
    await page.mouse.move(toX, toY);
    await page.mouse.up();
  };

  await page.getByTestId("tool-pencil").click();
  await width(2).click();
  await drag(x - 60, y - 55, x + 60, y - 55);
  await width(14).press("Enter");
  await expect(width(14)).toHaveAttribute("aria-pressed", "true");
  await page.locator('.pencil-swatches [data-color="blue"]').click();
  await drag(x - 60, y, x + 60, y);
  await expect(strokes).toHaveCount(2);
  await expect(strokes.nth(0)).toHaveAttribute("stroke-width", "2");
  await expect(strokes.nth(1)).toHaveAttribute("stroke-width", "14");

  await page.getByTestId("pencil-eraser").click();
  await page.mouse.move(x, y - 28);
  const cursor = page.getByTestId("pencil-eraser-cursor").locator("circle").first();
  const wideRadius = Number(await cursor.getAttribute("r"));
  await width(2).click();
  await expect(page.getByTestId("pencil-eraser")).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(x, y - 28);
  expect(Number(await cursor.getAttribute("r"))).toBeLessThan(wideRadius);
  await drag(x, y - 28, x, y + 28);

  await expect(strokes).toHaveCount(3);
  await expect(strokes.nth(0)).toHaveAttribute("stroke-width", "2");
  for (const stroke of [strokes.nth(1), strokes.nth(2)]) {
    await expect(stroke).toHaveAttribute("stroke-width", "14");
    await expect(stroke).toHaveAttribute("stroke", "var(--note-label-blue-dot)");
    expect(await stroke.evaluate((path, center) => {
      if (!(path instanceof SVGPathElement)) return true;
      const local = new DOMPoint(center.x, center.y).matrixTransform(path.getScreenCTM()?.inverse());
      return path.isPointInStroke(local);
    }, { x, y })).toBe(false);
  }

  await page.getByTestId("pencil-confirm").click();
  const composer = page.getByTestId("drawing-composer");
  await expect(composer).toBeVisible();
  await expect(strokes).toHaveCount(3);
  return composer;
}

const draftPaths = (page: Page) => page.locator("[data-draft-stroke-id]");
const draftGeometry = (page: Page) => draftPaths(page).evaluateAll(paths => paths.map(path => path.getAttribute("d")));

async function dragStroke(page: Page, startX: number, startY: number, endX: number, endY: number) {
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 6 });
  await page.mouse.up();
}

export async function checkDrawingHistory(page: Page, x: number, y: number) {
  const paths = draftPaths(page);
  const tool = page.getByTestId("tool-pencil");
  await tool.click();
  await page.locator('[data-pencil-width="2"]').click();
  await dragStroke(page, x - 60, y - 50, x + 60, y - 50);
  await dragStroke(page, x - 60, y, x + 60, y);
  await expect(paths).toHaveCount(2);
  const original = await draftGeometry(page);
  const ruShortcut = async (code: "KeyZ" | "KeyY", key: "я" | "н") => {
    const handled = await tool.evaluate((button, options) => !button.dispatchEvent(new KeyboardEvent("keydown", {
      ...options, ctrlKey: true, bubbles: true, cancelable: true,
    })), { code, key });
    expect(handled).toBe(true);
  };
  await page.keyboard.press("Control+z");
  await expect(paths).toHaveCount(1);
  await page.keyboard.press("Control+y");
  await expect.poll(() => draftGeometry(page)).toEqual(original);
  await ruShortcut("KeyZ", "я");
  await expect(paths).toHaveCount(1);
  await ruShortcut("KeyY", "н");
  await expect.poll(() => draftGeometry(page)).toEqual(original);
  await page.keyboard.press("Meta+z");
  await expect(paths).toHaveCount(1);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(() => draftGeometry(page)).toEqual(original);

  await page.getByTestId("pencil-eraser").click();
  await page.mouse.move(x, y - 20);
  await page.mouse.down();
  await page.mouse.move(x, y + 20, { steps: 6 });
  await expect(paths).toHaveCount(3);
  const erased = await draftGeometry(page);
  await page.keyboard.press("Control+z");
  expect(await draftGeometry(page)).toEqual(erased);
  await page.mouse.up();
  await page.keyboard.press("Control+z");
  await expect.poll(() => draftGeometry(page)).toEqual(original);
  await page.keyboard.press("Control+y");
  await expect.poll(() => draftGeometry(page)).toEqual(erased);

  await page.keyboard.press("Control+z");
  await tool.click();
  await expect(tool).toHaveAttribute("aria-pressed", "true");
  await dragStroke(page, x - 60, y + 50, x + 60, y + 50);
  await expect(paths).toHaveCount(3);
  const replaced = await draftGeometry(page);
  await page.keyboard.press("Control+y");
  expect(await draftGeometry(page)).toEqual(replaced);
  await page.getByTestId("pencil-confirm").click();
  const composer = page.getByTestId("drawing-composer");
  const field = composer.locator("textarea");
  await expect(field).toBeFocused();
  await page.keyboard.type("X");
  await page.keyboard.press("Control+z");
  await expect(field).toHaveValue("");
  await page.keyboard.press("Control+Shift+z");
  await expect(field).toHaveValue("X");
  await page.keyboard.press("Escape");
  await expect(composer).toHaveCount(0);
  await page.keyboard.press("Control+z");
  expect(await draftGeometry(page)).toEqual(replaced);
  await page.getByTestId("pencil-cancel").click();
  await tool.click();
  await page.keyboard.press("Control+y");
  await expect(paths).toHaveCount(0);
  await page.getByTestId("pencil-cancel").click();
}

async function expectShapeBounds(path: Locator, aspect: number) {
  await expect.poll(() => path.evaluate(element => {
    if (!(element instanceof SVGPathElement)) return 0;
    const { width, height } = element.getBBox();
    return width / height;
  })).toBeCloseTo(aspect, 1);
}

export async function saveDrawingShapes(page: Page, x: number, y: number) {
  const paths = draftPaths(page);
  await page.getByTestId("tool-pencil").click();
  await page.locator('[data-pencil-width="8"]').click();
  await page.locator('.pencil-swatches [data-color="blue"]').click();

  let finished = 0;
  for (const [index, shape] of (["line", "rectangle", "ellipse"] as const).entries()) {
    const button = page.getByTestId(`pencil-${shape}`);
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    const left = x - 105 + index * 72;
    await page.mouse.move(left, y - 28);
    await page.mouse.down();
    await page.mouse.move(left + 60, y + 6, { steps: 5 });
    await expect(paths).toHaveCount(finished + 1);
    const path = paths.last();
    await expect(path).toHaveAttribute("stroke-width", "8");
    await expect(path).toHaveAttribute("stroke", "var(--note-label-blue-dot)");
    await expectShapeBounds(path, 60 / 34);
    await page.keyboard.down("Shift");
    await expectShapeBounds(path, 1);
    await page.mouse.up();
    await page.keyboard.up("Shift");
    await expectShapeBounds(path, 1);
    finished += 1;
    if (shape !== "line") {
      await dragStroke(page, left, y + 44, left + 60, y + 78);
      finished += 1;
    }
    await expect(paths).toHaveCount(finished);
    const geometry = await draftGeometry(page);
    await page.keyboard.press("Control+z");
    await expect(paths).toHaveCount(finished - 1);
    await page.keyboard.press("Control+y");
    await expect.poll(() => draftGeometry(page)).toEqual(geometry);
  }

  await page.getByTestId("pencil-confirm").click();
  const composer = page.getByTestId("drawing-composer");
  await composer.locator("textarea").fill("Shapes prepared in the drawing toolbar");
  await composer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(composer).toHaveCount(0);
  const saved = page.locator('[data-drawing-thread-id].active path[stroke-width="8"]');
  await expect(saved).toHaveCount(5);
  const link = page.getByRole("link", { name: "Download drawing PNG" });
  await expect(link).toHaveAttribute("href", /^data:image\/png;base64,/);
  const png = Buffer.from((await link.getAttribute("href") ?? "").split(",")[1] ?? "", "base64");
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const samplePoints = await saved.evaluateAll(paths => paths.map(path => {
    if (!(path instanceof SVGPathElement)) throw new Error("Saved shape must render as an SVG path");
    const { x, y } = path.getPointAtLength(path.getTotalLength() * 0.3);
    return { x, y };
  }));
  const background = data.subarray(0, info.channels);
  for (const point of samplePoints) {
    const pixel = (Math.round(point.y) * info.width + Math.round(point.x)) * info.channels;
    expect(data.subarray(pixel, pixel + info.channels)).toHaveLength(info.channels);
    expect(data.subarray(pixel, pixel + info.channels)).not.toEqual(background);
  }
}
