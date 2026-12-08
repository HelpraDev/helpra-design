import { expect, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";

export async function checkDrawingToolbar(page: Page) {
  const toolbar = page.locator(".editor-toolbar [role=toolbar]");
  const tools = toolbar.getByTestId("drawing-tools");
  await expect(tools.locator(":scope > button")).toHaveCount(6);
  const separators = toolbar.locator('[role="separator"]');
  await expect(separators).toHaveCount(2);
  for (const separator of await separators.all()) await expect(separator).toHaveCSS("width", "1px");
  expect(await tools.locator(":scope > button").evaluateAll(buttons => buttons.map(button => button.getAttribute("data-testid"))))
    .toEqual(["tool-pencil", "pencil-line", "pencil-arrow", "pencil-rectangle", "pencil-ellipse", "pencil-text"]);
  for (const button of await toolbar.getByRole("button").all()) {
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  for (const id of ["pencil-line", "pencil-arrow", "pencil-rectangle", "pencil-ellipse", "pencil-text"]) {
    const button = tools.getByTestId(id);
    await expect(button).toBeInViewport({ ratio: 1 });
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    const settings = page.getByTestId("pencil-controls");
    await expect(settings).toBeInViewport({ ratio: 1 });
    await expect(settings.getByTestId(id)).toHaveCount(0);
    await settings.getByTestId("pencil-cancel").click();
  }
}

export const drawingTextExample = "Текст рисунка\nSecond line";

async function position(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Drawing text is outside the viewport");
  return box;
}

function sameBox(before: Awaited<ReturnType<typeof position>>, after: Awaited<ReturnType<typeof position>>) {
  for (const key of ["x", "y", "width", "height"] as const) expect(Math.abs(before[key] - after[key])).toBeLessThan(0.1);
}

async function layoutShortcut(page: Page, code: "KeyY" | "KeyZ", key: string, shiftKey = false) {
  await page.evaluate(keys => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", {
    ...keys, ctrlKey: true, bubbles: true, cancelable: true,
  })), { code, key, shiftKey });
}

export async function checkDrawingText(page: Page, x: number, y: number) {
  await checkDrawingToolbar(page);
  const tool = page.getByTestId("pencil-text");
  const surface = page.getByTestId("pencil-surface");
  const input = page.getByTestId("drawing-text-input");
  const editor = page.locator(".drawing-text-editor");
  const labels = page.locator("[data-draft-text-id]");
  await page.getByTestId("tool-pencil").click();
  await page.keyboard.press("t");
  await expect(tool).toHaveAttribute("aria-pressed", "true");
  await expect(surface).toHaveCSS("cursor", "text");
  await page.mouse.click(x, y);
  await expect(input).toBeFocused();
  await expect(input).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect(await position(editor)).toMatchObject({ x: expect.closeTo(x, 1), y: expect.closeTo(y, 1) });

  await page.keyboard.type("A");
  await layoutShortcut(page, "KeyZ", "я");
  await expect(input).toHaveValue("");
  await layoutShortcut(page, "KeyY", "н");
  await expect(input).toHaveValue("A");
  await input.press("Control+z");
  await input.press("Control+Shift+z");
  await expect(input).toHaveValue("A");
  await input.fill("Текст рисунка");
  await input.press("End");
  const firstLine = await position(editor);
  await input.press("Enter");
  await page.keyboard.type("Second line");
  await expect(input).toHaveValue(drawingTextExample);
  expect((await position(editor)).height).toBeGreaterThan(firstLine.height * 1.9);
  const color = await editor.evaluate(element => getComputedStyle(element).color);
  await page.locator('[data-color="blue"].pencil-swatch').click();
  await expect(input).toBeFocused();
  await expect(editor).not.toHaveCSS("color", color);
  await page.locator('[data-pencil-width="8"]').click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(drawingTextExample);
  await expect(editor).toHaveCSS("font-size", "24px");
  await expect(editor).toHaveCSS("font-weight", "600");
  expect((await position(editor)).width).toBeGreaterThan(firstLine.width);
  await page.evaluate(() => document.fonts.ready);
  const initial = await position(editor);
  await input.press("Control+Enter");
  await expect(input).toHaveCount(0);
  sameBox(initial, await position(labels.first()));
  await expect(labels.first()).toHaveCSS("cursor", "grab");

  await page.mouse.move(initial.x + 10, initial.y + 8);
  await page.mouse.down();
  await page.mouse.move(initial.x + 70, initial.y + 44, { steps: 5 });
  await page.mouse.up();
  const moved = await position(labels.first());
  sameBox({ ...initial, x: initial.x + 60, y: initial.y + 36 }, moved);
  await layoutShortcut(page, "KeyZ", "я");
  sameBox(initial, await position(labels.first()));
  await layoutShortcut(page, "KeyY", "н");
  sameBox(moved, await position(labels.first()));

  await page.locator('[data-color="green"].pencil-swatch').click();
  const recolored = await labels.first().evaluate(element => getComputedStyle(element).color);
  await labels.first().click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(drawingTextExample);
  await expect(editor).toHaveCSS("color", recolored);
  await input.press("End");
  await page.keyboard.type("!");
  await input.press("Escape");
  await expect(tool).toHaveAttribute("aria-pressed", "true");
  await expect(labels.first()).toHaveJSProperty("textContent", drawingTextExample + "!");
  await page.keyboard.press("Control+z");
  await expect(labels.first()).toHaveJSProperty("textContent", drawingTextExample);
  await page.keyboard.press("Control+y");
  await expect(labels.first()).toHaveJSProperty("textContent", drawingTextExample + "!");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");

  await page.keyboard.press("Delete");
  await expect(labels).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(labels).toHaveCount(1);

  await page.mouse.click(x - 20, y + 110);
  await input.fill("Click away");
  await page.mouse.click(x - 60, y + 180);
  await expect(input).toHaveCount(0);
  await expect(labels.last()).toHaveText("Click away");
  await page.keyboard.press("Control+z");

  await page.mouse.click(x - 20, y + 110);
  await input.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(labels).toHaveCount(1);
  await expect(tool).toHaveAttribute("aria-pressed", "true");
  await page.mouse.click(x - 20, y + 110);
  await input.fill("Switch tool");
  await page.getByTestId("pencil-rectangle").click();
  await expect(input).toHaveCount(0);
  await expect(labels.last()).toHaveText("Switch tool");
  await page.keyboard.press("Control+z");

  await page.getByTestId("pencil-eraser").click();
  await page.mouse.click(moved.x + 8, moved.y + moved.height * 0.75);
  await expect(labels).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(labels).toHaveCount(1);

  // Pan and zoom while the same text is open, then commit at the new camera.
  await tool.click();
  await labels.first().click();
  await page.mouse.move(x - 20, y - 20);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(x + 45, y + 10, { steps: 6 });
  await page.mouse.up({ button: "right" });
  await expect(input).toBeFocused();
  const panned = await position(editor);
  expect(Math.abs(panned.x - moved.x)).toBeGreaterThan(30);
  await page.locator(".workspace").dispatchEvent("wheel", { deltaY: -70, ctrlKey: true, clientX: x, clientY: y });
  await expect.poll(async () => (await position(editor)).width).toBeGreaterThan(panned.width);
  await expect(input).toBeFocused();
  const zoomed = await position(editor);
  const clip = { x: Math.floor(zoomed.x) - 4, y: Math.floor(zoomed.y) - 4,
    width: Math.ceil(zoomed.width) + 8, height: Math.ceil(zoomed.height) + 8 };
  const screenshot = { clip, caret: "hide", style: ".drawing-text-mark { outline: none !important; }" } as const;
  const before = await page.screenshot(screenshot);
  await input.press("Meta+Enter");
  sameBox(zoomed, await position(labels.first()));
  const after = await page.screenshot(screenshot);
  expect(await blueInkRows(after)).toEqual(await blueInkRows(before));
}

export async function blueInkRows(png: Uint8Array) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const lines: { left: number; top: number; right: number; bottom: number }[] = [];
  for (let y = 0; y < info.height; y += 1) {
    let left = info.width, right = -1;
    for (let x = 0; x < info.width; x += 1) {
      const start = (y * info.width + x) * info.channels;
      if ((data[start + 2] ?? 0) - (data[start] ?? 0) > 42 && (data[start + 1] ?? 0) - (data[start] ?? 0) > 26) {
        left = Math.min(left, x);
        right = x;
      }
    }
    if (right < 0) continue;
    const last = lines.at(-1);
    if (last && y <= last.bottom + 2) {
      last.bottom = y;
      last.left = Math.min(last.left, left);
      last.right = Math.max(last.right, right);
    } else lines.push({ left, top: y, right, bottom: y });
  }
  return lines;
}

export async function saveDrawingText(page: Page) {
  await page.getByTestId("pencil-confirm").click();
  const composer = page.getByTestId("drawing-composer");
  await composer.locator("textarea").fill("Text-only drawing");
  await composer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(composer).toHaveCount(0);
  const overlay = page.locator("[data-drawing-thread-id].active");
  const label = overlay.locator(".drawing-text-mark");
  await expect(label).toHaveJSProperty("textContent", drawingTextExample);
  await expect(overlay.locator("path")).toHaveCount(0);
  const link = page.getByRole("link", { name: "Download drawing PNG" });
  await expect(link).toHaveAttribute("href", /^data:image\/png;base64,/);
  const png = Buffer.from((await link.getAttribute("href") ?? "").split(",")[1] ?? "", "base64");
  const lines = await blueInkRows(png);
  expect(lines).toHaveLength(2);
  const logical = await label.evaluate(element => ({
    x: Number.parseFloat(getComputedStyle(element).left), y: Number.parseFloat(getComputedStyle(element).top),
    lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
  }));
  for (const [i, line] of lines.entries()) {
    expect(Math.abs(line.left - logical.x)).toBeLessThan(4);
    expect(line.top).toBeGreaterThan(logical.y + i * logical.lineHeight);
    expect(line.bottom).toBeLessThanOrEqual(logical.y + (i + 1) * logical.lineHeight);
  }
  return { threadId: await overlay.getAttribute("data-drawing-thread-id"), lines };
}
