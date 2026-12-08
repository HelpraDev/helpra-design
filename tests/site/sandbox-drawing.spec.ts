import { checkDrawingText, checkDrawingToolbar, saveDrawingText } from "../ui/drawing-text.js";
import { expect } from "@playwright/test";
import sharp from "sharp";
import { checkDrawingHistory, drawAndEraseMiddle, saveDrawingShapes } from "../ui/pencil-drawing.js";
import { expectBottomRightToast } from "../ui/toast-geometry.js";
import { test, openDemo, pressCanvasShortcut, canvasCommentField, expectGrowingComment } from "./sandbox-fixture.js";

test("the sandbox keeps drawing undo and redo independent from canvas undo", async ({ page }) => {
  await openDemo(page);
  await expect(page.locator(".workspace")).not.toHaveAttribute("data-canvas-opening");
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing).toHaveClass(/\bactive\b/);
  const title = landing.locator(".frame-title");
  await title.focus();
  await expect(title).toBeFocused();
  await pressCanvasShortcut(page, "Delete");
  await expect(landing).toHaveCount(0);
  await checkDrawingHistory(page, 720, 420);
  await expect(landing).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(landing).toHaveCount(1);
});

test("canvas movement can be undone and redone across tools and saved in the sandbox tab", async ({ page }) => {
  await openDemo(page);
  const frame = page.locator('article[data-artboard-id="landing"]');
  const title = frame.locator(".frame-title");
  const preview = frame.frameLocator("iframe");
  const heading = preview.getByRole("heading", { level: 1 });
  const liveHome = preview.frameLocator(".landing-home").getByRole("heading", { name: "Recent", exact: true });
  await expect(frame).toHaveClass(/\bactive\b/);
  await expect(heading).toBeVisible();
  const camera = page.locator(".canvas-space");
  const originalCamera = await camera.getAttribute("style");
  const framePosition = () => frame.evaluate((node: HTMLElement) =>
    ['--artboard-x', '--artboard-y'].map(property => node.style.getPropertyValue(property)));
  const original = await framePosition();
  const header = await title.boundingBox();
  if (!header) throw new Error("The frame title is outside the canvas");
  const x = header.x + header.width / 2, y = header.y + header.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 72, y + 44, { steps: 6 });
  await page.mouse.up();
  await expect.poll(framePosition).not.toEqual(original);
  const moved = await framePosition();

  await checkDrawingHistory(page, 720, 420);
  await expect.poll(framePosition).toEqual(moved);
  await page.getByRole("button", { name: "Properties", exact: true }).click();
  const name = page.getByTestId("inspector-artboard-name");
  await name.focus();
  await name.press("End");
  await name.pressSequentially(" test");
  await name.press("Control+z");
  await expect(name).toHaveValue("Landing");
  await name.press("Control+y");
  await expect(name).toHaveValue("Landing test");
  await name.press("Control+z");
  await expect.poll(framePosition).toEqual(moved);

  const xField = page.getByTestId("inspector-x");
  const oldX = Number(await xField.inputValue());
  await xField.fill(String(oldX + 50));
  await xField.press("Enter");
  await expect.poll(framePosition).not.toEqual(moved);
  await title.focus();
  await page.keyboard.press("Control+z");
  await expect.poll(framePosition).toEqual(moved);
  await page.keyboard.press("Delete");
  await expect(frame).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect.poll(framePosition).toEqual(moved);
  await expect(heading).toBeVisible();
  await expect(liveHome).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect.poll(framePosition).toEqual(original);
  expect(await camera.getAttribute("style")).toBe(originalCamera);
  await page.locator("body").dispatchEvent("keydown", { code: "KeyY", key: "н", ctrlKey: true });
  await expect.poll(framePosition).toEqual(moved);
  await expect(liveHome).toBeVisible();
  await page.reload();
  await expect.poll(framePosition).toEqual(moved);
  await expect(heading).toBeVisible();
});

test("the sandbox previews, constrains, saves and exports drawing text and shapes on a blank artboard", async ({ page }) => {
  await openDemo(page);
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing).toBeVisible();
  await page.locator(".workspace").dispatchEvent("wheel", { deltaY: 1100, clientX: 720, clientY: 440 });
  await expect.poll(async () => {
    const box = await landing.boundingBox();
    return box ? box.y + box.height : Infinity;
  }).toBeLessThan(0);
  await page.getByTestId("tool-add-artboard").click();
  await page.mouse.click(720, 450);
  await expect(page.getByRole("article", { name: "Artboard New artboard" })).toHaveClass(/\bactive\b/);
  await checkDrawingText(page, 665, 405);
  await saveDrawingText(page);
  await saveDrawingShapes(page, 720, 450);
});

test("saves partial erasures and stroke widths in the narrow sandbox in both themes", async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await openDemo(page);
  const workspace = page.locator(".workspace");
  await expect(workspace).toBeVisible();
  await checkDrawingToolbar(page);
  const paper = page.locator('article[data-artboard-id="landing"] .artboard-paper');
  const header = page.locator(".app-header");
  for (const theme of ["dark", "light"]) {
    if (theme === "light") await header.getByRole("button", { name: "Switch to light theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const box = await paper.boundingBox();
    if (!box) throw new Error("The sandbox landing artboard is missing");
    const composer = await drawAndEraseMiddle(page, box.x + box.width * 0.5, box.y + box.height * 0.5);
    await expect(page.getByTestId("pencil-controls")).toHaveCount(0);
    for (const shape of ["line", "rectangle", "ellipse"]) {
      const button = page.getByTestId(`pencil-${shape}`);
      await expect(button).toBeInViewport();
      await expect(button).toHaveAttribute("data-tooltip", /Shift/);
    }
    await page.screenshot({ path: info.outputPath(`drawing-${theme}.png`) });
    await composer.getByRole("textbox", { name: "Drawing comment text" }).fill(`Partial erasure in ${theme}`);
    await composer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(composer).toHaveCount(0);
    const drawing = page.locator("[data-drawing-thread-id].active");
    await expect(drawing.locator("path")).toHaveCount(3);
    await expect(drawing.locator('path[stroke-width="14"]')).toHaveCount(2);
    await page.keyboard.press("Escape");
  }
});

test("supports the canvas editing tools", async ({ page }) => {
  await openDemo(page);
  const canvas = page.locator(".workspace");
  const camera = page.locator(".canvas-space");
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing.frameLocator("iframe").getByRole("heading", { level: 1 })).toBeVisible();
  const rect = await landing.boundingBox();
  if (!rect) throw new Error("The Landing artboard has no bounds.");
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  const beforePan = await camera.getAttribute("style");
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, 40);
  await expect(camera).not.toHaveAttribute("style", beforePan ?? "");
  const beforeZoom = await camera.getAttribute("style");
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, 75);
  await page.keyboard.up("Control");
  await expect(camera).not.toHaveAttribute("style", beforeZoom ?? "");

  await page.getByRole("button", { name: "Move artboards" }).click();
  await expect(canvas).toHaveCSS("cursor", "move");
  const left = () => landing.evaluate((frame: HTMLElement) => frame.style.getPropertyValue("--artboard-x"));
  const initialLeft = await left();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 55, y, { steps: 8 });
  await expect(page.getByTestId("smart-guides-overlay").locator(".smart-guide-line").first()).toBeVisible();
  await page.mouse.up();
  await expect.poll(left).not.toBe(initialLeft);

  await page.getByTestId("tool-pencil").click();
  await expect(page.getByTestId("pencil-surface")).toBeVisible();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y + 28, { steps: 8 });
  await page.mouse.up();
  await page.getByTestId("pencil-confirm").click();
  const drawing = page.getByTestId("drawing-composer");
  await expect(drawing.locator(".agent-delivery-controls")).toHaveCount(0);
  const drawingText = drawing.getByRole("textbox", { name: "Drawing comment text" });
  await expectGrowingComment(drawingText, "rgb(56, 56, 56)", canvasCommentField);
  await drawingText.fill("Align this group");
  await drawing.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawing).toHaveCount(0);
  await expect(page.locator("[data-drawing-thread-id]")).toHaveCount(1);
  await page.keyboard.press("Escape");

  await page.getByTestId("tool-add-artboard").click();
  await expect(page.getByTestId("ghost-artboard")).toBeVisible();
  await page.mouse.click(x, y);
  await expect(canvas).toHaveAttribute("data-artboard-count", "5");
  const added = page.locator('article[data-artboard-id^="artboard-"]');
  await expect(added).toHaveClass(/active/);
  await expect(added.frameLocator("iframe").locator("html")).toHaveAttribute("data-sandbox-empty-artboard", "");
  await expect(added.locator(".preview-loading")).toHaveCount(0);
  await page.keyboard.press("Delete");
  await expect(canvas).toHaveAttribute("data-artboard-count", "4");
  await page.keyboard.press("Control+z");
  await expect(canvas).toHaveAttribute("data-artboard-count", "5");
  await expect(added).toHaveClass(/active/);
  await expect(added.frameLocator("iframe").locator("html")).toHaveAttribute("data-sandbox-empty-artboard", "");
});

test("duplicates, places and restores local frames, and downloads their real PNGs", async ({ page, request }) => {
  await openDemo(page);
  const workspace = page.locator(".workspace");
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing.locator(".preview-loading")).toHaveCount(0);
  await expect(landing).toHaveClass(/active/);
  const png = async (action: () => Promise<void>) => {
    const download = page.waitForEvent("download");
    await action();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/\.png$/);
    expect(await file.failure()).toBeNull();
    return sharp(await file.path());
  };
  const initial = await png(async () => {
    await landing.getByRole("button", { name: "Export artboard" }).click();
    await page.getByRole("menuitem", { name: "PNG · 2×" }).click();
  });
  const original = await initial.raw().toBuffer({ resolveWithObject: true });
  expect(original.info).toMatchObject({ width: 2880, height: 1800 });
  const asset = await request.get("/artboard-png/landing-dark.png");
  expect(asset.ok()).toBe(true);
  expect(original.data.equals(await sharp(await asset.body()).ensureAlpha().raw().toBuffer())).toBe(true);

  await pressCanvasShortcut(page, "Control+d");
  await expect(workspace).toHaveAttribute("data-artboard-count", "5");
  const clone = page.getByRole("article", { name: "Artboard Landing copy", exact: true });
  await expect(clone).toHaveClass(/active/);
  await pressCanvasShortcut(page, "Delete");
  await expect(clone).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(clone).toHaveClass(/active/);
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");
  await expect(workspace).toHaveAttribute("data-artboard-count", "6");
  await expect(page.getByRole("article", { name: "Artboard Landing copy copy", exact: true })).toHaveClass(/active/);

  const title = landing.locator(".artboard-label");
  await title.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Clone with placement preview" }).click();
  await expect(page.getByTestId("ghost-artboard")).toBeVisible();
  await page.mouse.click(820, 680);
  await expect(workspace).toHaveAttribute("data-artboard-count", "7");
  const activeClone = page.locator("article.active");
  const clonePng = await png(async () => {
    await activeClone.locator(".artboard-label").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Export PNG" }).click();
  });
  expect((await clonePng.raw().toBuffer()).equals(original.data)).toBe(true);

  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await page.getByTestId("tool-add-artboard").click();
  await page.mouse.click(720, 540);
  await expect(workspace).toHaveAttribute("data-artboard-count", "8");
  const blank = page.locator("article.active");
  await expect(blank.frameLocator("iframe").locator("html")).toHaveAttribute("data-sandbox-empty-artboard", "");
  const emptyPng = await png(async () => {
    await blank.getByRole("button", { name: "Export artboard" }).click();
    await page.getByRole("menuitem", { name: "PNG · 1×" }).click();
  });
  const empty = await emptyPng.raw().toBuffer({ resolveWithObject: true });
  expect(empty.info).toMatchObject({ width: 1440, height: 900 });
  expect([...empty.data.subarray(0, 4)]).toEqual([255, 255, 255, 255]);
  expect(await page.locator("body").innerText()).not.toMatch(/helpra[ _.\x2d]+works\b|git\.helpra\.ru/i);
});

test("reselects a live copied artboard from its preview, title, and canvas navigation", async ({ page }) => {
  await openDemo(page);
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing.locator(".preview-loading")).toHaveCount(0);
  const clone = landing.getByTestId("artboard-clone-btn");
  const ghost = page.getByTestId("ghost-artboard");
  const catcher = page.getByTestId("ghost-placement-catcher");
  await clone.click();
  await expect(ghost).toHaveAttribute("data-ghost-kind", "clone");
  await page.mouse.move(0, 200);
  await expect(page.locator(":popover-open")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(ghost).toHaveCount(0);
  await clone.click();
  await catcher.click({ button: "right", position: { x: 800, y: 450 } });
  await expect(ghost).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Artboard Landing copy", exact: true })).toHaveCount(0);

  await clone.click();
  await page.keyboard.down("Control");
  await page.mouse.move(680, 520);
  const first = await ghost.boundingBox();
  await page.mouse.move(840, 570);
  const atClick = await ghost.boundingBox();
  if (!first || !atClick) throw new Error("Ghost placement frame is missing");
  expect(Math.abs(atClick.x - first.x - 160)).toBeLessThan(1);
  expect(Math.abs(atClick.y - first.y - 50)).toBeLessThan(1);
  await page.mouse.click(840, 570);
  await page.keyboard.up("Control");

  const copy = page.getByRole("article", { name: "Artboard Landing copy", exact: true });
  const title = copy.locator(".frame-title");
  const preview = copy.frameLocator("iframe");
  const inspectorName = page.getByTestId("inspector-artboard-name");
  const clear = async () => {
    await page.locator(".workspace").click({ position: { x: 8, y: 8 } });
    await expect(page.locator("article.artboard.active")).toHaveCount(0);
  };
  await expect(copy).toHaveClass(/\bactive\b/);
  await expect(page.getByTestId("ghost-artboard")).toHaveCount(0);
  const bounds = await copy.locator(".artboard-paper").boundingBox();
  if (!bounds) throw new Error("Placed clone is missing");
  expect(Math.abs(bounds.x - atClick.x)).toBeLessThan(1);
  expect(Math.abs(bounds.y - atClick.y)).toBeLessThan(1);
  await expect(preview.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(copy.locator(".preview-loading")).toHaveCount(0);

  await clear();
  await preview.getByRole("heading", { level: 1 }).click();
  await expect(copy).toHaveClass(/\bactive\b/);
  await expect(inspectorName).toHaveValue("Landing copy");

  await clear();
  await title.click();
  await expect(copy).toHaveClass(/\bactive\b/);
  await expect(inspectorName).toHaveValue("Landing copy");

  await clear();
  const nav = page.getByRole("button", { name: "Canvas & page" });
  await nav.click();
  await page.getByTestId("canvas-nav-panel").getByRole("button", { name: "Landing copy", exact: true }).click();
  await expect(copy).toHaveClass(/\bactive\b/);
  await nav.click();
  await expect(inspectorName).toHaveValue("Landing copy");

  await clear();
  await title.click();
  await expect(inspectorName).toHaveValue("Landing copy");
  const before = await copy.evaluate(element => element.getAttribute("style"));
  const header = await title.boundingBox();
  if (!header) throw new Error("The copied artboard title is outside the canvas.");
  const x = header.x + header.width / 2;
  const y = header.y + header.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 55, y + 35, { steps: 5 });
  await page.mouse.up();
  await expect(copy).not.toHaveAttribute("style", before ?? "");
  await page.keyboard.press("Delete");
  await expect(copy).toHaveCount(0);
});

test("explains why a resized demo frame cannot download the desktop PNG", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Properties", exact: true }).click();
  const width = page.getByTestId("inspector-width");
  await width.fill("390");
  await width.press("Enter");
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing.locator(".artboard-paper")).toHaveCSS("width", "390px");
  const downloads: string[] = [];
  page.on("download", download => downloads.push(download.suggestedFilename()));
  await landing.getByRole("button", { name: "Export artboard" }).click();
  await page.getByRole("menuitem", { name: "PNG · 1×" }).click();
  await expect(page.getByTestId("frame-export-menu")).toContainText("1440 × 900");
  await expect(page.getByTestId("frame-export-menu")).toContainText("original size");
  await page.keyboard.press("Escape");
  await landing.locator(".artboard-label").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Export PNG" }).click();
  await expect(page.locator(".global-notice")).toContainText("1440 × 900");
  await expectBottomRightToast(page, page.locator(".global-notice"), 320);
  expect(downloads).toEqual([]);
});

test("saves a sketch on a dark blank artboard while its preview is held", async ({ page }) => {
  await openDemo(page);
  const landing = page.locator('article[data-artboard-id="landing"]');
  const home = page.locator('article[data-artboard-id="home"]');
  await expect(landing.frameLocator("iframe").getByRole("heading", { level: 1 })).toBeVisible();
  await expect(home.frameLocator("iframe").getByRole("heading", { name: "Recent" })).toBeAttached();
  // Make room below the demo row so the draft intersects only the blank artboard.
  await page.locator(".workspace").dispatchEvent("wheel", { deltaY: 1100, clientX: 720, clientY: 440 });
  await expect.poll(async () => {
    const box = await landing.locator(".artboard-paper").boundingBox();
    return box ? box.y + box.height : Infinity;
  }).toBeLessThan(0);
  let releasePreview = () => {};
  const previewGate = new Promise<void>(resolve => { releasePreview = resolve; });
  await page.route(url => url.pathname === "/preview.html" && url.searchParams.get("view") === "empty", async route => {
    await previewGate;
    await route.continue();
  });
  try {
    await page.getByTestId("tool-add-artboard").click();
    await page.mouse.move(720, 440);
    await expect(page.getByTestId("ghost-artboard")).toHaveCSS("background-color", "rgb(42, 42, 42)");
    await page.mouse.click(720, 440);
    const board = page.getByRole("article", { name: "Artboard New artboard" });
    await expect(board).toHaveClass(/\bactive\b/);
    await expect(board.locator(".artboard-paper")).toHaveCSS("background-color", "rgb(42, 42, 42)");
    const box = await board.locator(".artboard-paper").boundingBox();
    if (!box) throw new Error("The blank artboard has no visible paper");
    const composer = await drawAndEraseMiddle(page, box.x + box.width * 0.5, box.y + box.height * 0.5);
    await expect(composer.getByTestId('review-attachment-drafts').getByAltText('drawing.png')).toBeVisible();
    await composer.getByRole("textbox", { name: "Drawing comment text" }).fill("Build this sketch locally");
    await composer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(composer).toHaveCount(0);
    const blankId = await board.getAttribute("data-artboard-id");
    const drawings = page.locator("[data-drawing-thread-id]");
    await expect(drawings).toHaveCount(1);
    await expect(drawings).toHaveAttribute("data-artboard-id", blankId ?? "");
    await expect(drawings.locator('path[stroke-width="14"]')).toHaveCount(2);
    await expect(page.getByTestId('review-attachment-gallery').getByAltText('drawing.png')).toBeVisible();
    const link = page.getByRole("link", { name: "Download drawing PNG" });
    await expect(link).toHaveAttribute("href", /^data:image\/png;base64,/);
    const png = Buffer.from((await link.getAttribute("href") ?? "").split(",")[1] ?? "", "base64");
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 1440, height: 900 });
    expect([...data.subarray(0, 4)]).toEqual([42, 42, 42, 255]);
    expect(info.channels).toBe(4);
    const pixel = (x: number, y: number) => {
      const offset = (Math.floor(y) * info.width + Math.floor(x)) * info.channels;
      return [...data.subarray(offset, offset + info.channels)];
    };
    const sampleOffset = 40 * info.width / box.width;
    expect(pixel(720, 450)).toEqual([42, 42, 42, 255]);
    for (const x of [720 - sampleOffset, 720 + sampleOffset]) {
      expect(pixel(x, 450)).toEqual([123, 163, 230, 255]);
    }
  } finally {
    releasePreview();
  }
  const board = page.getByRole("article", { name: "Artboard New artboard" });
  await expect(board.frameLocator("iframe").locator("html")).toHaveAttribute("data-sandbox-empty-artboard", "");
  await expect(board.locator(".preview-loading")).toHaveCount(0);
});
