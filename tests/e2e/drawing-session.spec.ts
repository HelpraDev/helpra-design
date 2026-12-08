import type { Locator, Page } from "@playwright/test";
import { blueInkRows, checkDrawingText, drawingTextExample, saveDrawingText } from "../ui/drawing-text.js";
import { captureRefSchema } from "../../src/contracts/render.js";
import { commentsSchema, threadSchema } from "./comments.js";
import { expect } from "./fixture.js";
import { test } from "./comment-browser-test.js";
import { checkDrawingHistory, saveDrawingShapes } from "../ui/pencil-drawing.js";
import { captureFocus, focusStyles, focusThemes } from "../fixtures/focus-styles.js";
import { addCommentToPool, canvasUrl, openPencilComposer, saveComment } from "./agent-delivery-steps.js";
import { installHost } from "./comment-pool-host.js";

async function expectToolbarClearance(page: Page, card: Locator) {
  await expect.poll(async () => {
    const [popup, toolbar] = await Promise.all([card.boundingBox(), page.locator(".editor-toolbar").boundingBox()]);
    return popup && toolbar ? toolbar.y - (popup.y + popup.height) : -Infinity;
  }).toBeGreaterThanOrEqual(11.5);
}

for (const theme of focusThemes) {
  for (const forcedColors of ["none", "active"] as const) {
    test(`drawing swatches show one keyboard ring in ${theme} with forced colors ${forcedColors}`, async ({ page, design }) => {
      await page.emulateMedia({ forcedColors });
      await page.addInitScript(theme => localStorage.setItem("helpra-design-ui-theme", theme), theme);
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(page.locator(".workspace")).not.toHaveAttribute("data-canvas-opening");
      await page.getByTestId("tool-pencil").click();
      const swatch = page.locator(".pencil-swatch").first();
      await expect(swatch).toHaveCSS("box-shadow", "none");
      await expect(swatch).toHaveCSS("outline-style", "none");
      await expect(swatch).toHaveCSS("border-width", "0px");
      await page.getByTestId("pencil-eraser").focus();
      await page.keyboard.press("Tab");
      await expect(swatch).toBeFocused();
      expect((await focusStyles(swatch)).focusVisible).toBe(true);
      if (forcedColors === "active") {
        await expect(swatch).toHaveCSS("outline-style", "solid");
        await expect(swatch).toHaveCSS("outline-width", "1px");
        await expect(swatch).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
        await expect(swatch).toHaveCSS("box-shadow", "none");
      } else {
        await expect(swatch).toHaveCSS("outline-style", "none");
        await expect(swatch).toHaveCSS("box-shadow", /^(?:rgba?\([\d\s,.]+\) )?0px 0px 0px 1px(?: rgba?\([\d\s,.]+\))?$/);
      }
    });
  }

  test(`transparent drawing text stays unframed while editing in ${theme}`, async ({ page, design }) => {
    await page.addInitScript(theme => localStorage.setItem("helpra-design-ui-theme", theme), theme);
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const frame = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
    await expect(frame.frameLocator("iframe").locator("body")).toBeVisible();
    await page.getByTestId("tool-pencil").click();
    await page.getByTestId("pencil-text").click();
    const surface = page.getByTestId("pencil-surface");
    await expect(surface).toHaveCSS("cursor", "text");
    await surface.click();
    const input = page.getByTestId("drawing-text-input");
    await expect(input).toBeFocused();
    await page.keyboard.type("Inline drawing text");
    expect(await focusStyles(input)).toMatchObject({
      focused: true,
      focusVisible: true,
      background: "rgba(0, 0, 0, 0)",
      outlineStyle: "none",
      shadow: "none",
    });
    await captureFocus(input, theme, "inline-drawing");
  });
}

test("drawing shortcuts own undo while the pencil is active, including with an empty history", async ({ page, design }) => {
  const id = "artboard-landing-desktop";
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${id}`);
  const board = page.locator(`article[data-artboard-id="${id}"]`);
  await expect(board).toHaveClass(/\bactive\b/);
  await board.locator(".frame-title").focus();
  const deletion = page.waitForResponse("**/api/operations/design_delete_artboard");
  await page.keyboard.press("Delete");
  expect((await deletion).ok()).toBe(true);
  await expect(board).toHaveCount(0);
  let restoreRequests = 0;
  page.on("request", request => {
    if (request.url().endsWith("/design_restore_artboard")) restoreRequests += 1;
  });

  await page.getByTestId("tool-pencil").click();
  const intercepted = await page.getByTestId("tool-pencil").evaluate(button => {
    let bubbledToWindow = false;
    const listen = () => { bubbledToWindow = true; };
    window.addEventListener("keydown", listen);
    const undo = new KeyboardEvent("keydown", { code: "KeyZ", key: "я", ctrlKey: true, bubbles: true, cancelable: true });
    button.dispatchEvent(undo);
    window.removeEventListener("keydown", listen);
    return { prevented: undo.defaultPrevented, bubbledToWindow };
  });
  expect(intercepted).toEqual({ prevented: true, bubbledToWindow: false });
  await page.getByTestId("pencil-cancel").click();
  await checkDrawingHistory(page, 720, 420);
  expect(restoreRequests).toBe(0);
  await expect(board).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(board).toHaveClass(/\bactive\b/);
  expect(restoreRequests).toBe(1);
});

test("the editor previews, constrains, saves and exports drawing text and shapes on a blank artboard", async ({ page, design }) => {
  await page.addInitScript(() => localStorage.setItem("helpra.ui.language", "en"));
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing`);
  const workspace = page.locator(".workspace");
  const desktop = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  await expect(desktop).toBeVisible();
  await workspace.dispatchEvent("wheel", { deltaY: 1800, clientX: 720, clientY: 450 });
  await expect.poll(async () => {
    const box = await desktop.boundingBox();
    return box ? box.y + box.height : Infinity;
  }).toBeLessThan(0);
  await page.getByTestId("tool-add-artboard").click();
  await page.mouse.move(720, 450);
  await expect(page.getByTestId("ghost-artboard")).toBeVisible();
  await page.getByTestId("ghost-placement-catcher").click({ position: { x: 720, y: 400 } });
  const board = page.getByRole("article", { name: "Artboard New artboard" });
  await expect(board).toHaveClass(/\bactive\b/);
  await checkDrawingText(page, 665, 405);
  const { threadId, lines } = await saveDrawingText(page);
  if (!threadId) throw new Error("Missing saved drawing thread");
  const { workingCopyId } = design;
  const { threads } = await design.client.operation("design_list_comments", { workingCopyId }, commentsSchema);
  expect(threads[0]?.thread.drawingGeometry?.layers[0]).toMatchObject({ strokes: [], texts: [{ text: drawingTextExample, fontSize: 24 }] });
  const capture = { workingCopyId, threadId, mode: "current", padding: 24 } as const;
  const withText = await design.client.operation("design_screenshot_comment", capture, captureRefSchema);
  const withoutText = await design.client.operation("design_screenshot_comment", { ...capture, includeDrawing: false }, captureRefSchema);
  expect(withText.rect).toEqual(withoutText.rect);
  expect(withText.sha256).not.toBe(withoutText.sha256);
  if (!withText.rect) throw new Error("Expected the drawing capture to be cropped");
  const crop = withText.rect;
  const exported = await blueInkRows(await design.client.resource(withText.resource.url));
  expect(exported).toHaveLength(2);
  for (const [index, row] of lines.entries()) {
    const actual = exported[index];
    if (!actual) throw new Error("Missing line in the C02 capture");
    expect(Math.abs(actual.left + crop.x - row.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual.right + crop.x - row.right)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual.top + crop.y - row.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual.bottom + crop.y - row.bottom)).toBeLessThanOrEqual(1);
  }
  const discussion = page.getByRole("region", { name: "Comment discussion" });
  await expect(discussion).toHaveAttribute("data-thread-id", threadId);
  await expectToolbarClearance(page, discussion);
  await saveDrawingShapes(page, 720, 450);
});

test("a drawing comment stays above the wrapped toolbar in a short window", async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const composer = await openPencilComposer(page);
  const shell = await composer.elementHandle();
  const toolbar = page.locator(".editor-toolbar");
  const desktopHeight = (await toolbar.boundingBox())?.height ?? Infinity;
  await page.setViewportSize({ width: 440, height: 260 });
  await expect.poll(async () => (await toolbar.boundingBox())?.height ?? 0).toBeGreaterThan(desktopHeight);
  await expectToolbarClearance(page, composer);
  const threadId = await saveComment(page, composer, "Keep the drawing tools reachable");
  const discussion = page.locator(`.canvas-thread-popup[data-thread-id="${threadId}"]`);
  await expect(discussion).toBeVisible();
  expect(await discussion.evaluate((card, original) => card === original, shell)).toBe(true);
  await expectToolbarClearance(page, discussion);
  await expect.poll(() => discussion.evaluate(card => {
    card.scrollTop = card.scrollHeight;
    return card.scrollTop;
  })).toBeGreaterThan(0);
  const pencil = page.getByTestId("tool-pencil");
  await pencil.click();
  await expect(pencil).toHaveAttribute("aria-pressed", "true");
});

test("a drawing discussion stays usable when a delivery toast lifts the toolbar", async ({ page, design }) => {
  await installHost(page, "light", "en", async () => ({ delivered: false }));
  await page.goto(canvasUrl(design));
  const composer = await openPencilComposer(page);
  await composer.getByRole("textbox").fill("Drawing queued for delivery");
  const saved = page.waitForResponse(response => response.url().endsWith("/design_create_comment") && response.ok());
  await addCommentToPool(page, composer);
  const thread = threadSchema.parse((await (await saved).json()).data);
  const discussion = page.locator(`.canvas-thread-popup[data-thread-id="${thread.id}"]`);
  await expect(discussion).toBeVisible();

  await page.setViewportSize({ width: 480, height: 180 });
  await expectToolbarClearance(page, discussion);
  const measure = await discussion.evaluateHandle(card => {
    let minimum = card.getBoundingClientRect().height;
    let frame = requestAnimationFrame(sample);
    function sample() {
      minimum = Math.min(minimum, card.getBoundingClientRect().height);
      frame = requestAnimationFrame(sample);
    }
    return () => {
      cancelAnimationFrame(frame);
      return minimum;
    };
  });
  await page.getByRole("button", { name: "Send queued comments (1)" }).click();
  const toast = page.locator(".global-notice").filter({ hasText: "Could not send the pool" });
  await expect(toast).toBeVisible();
  await expect.poll(async () => (await page.locator(".editor-toolbar").boundingBox())?.y ?? Infinity).toBeLessThan(72);

  const reply = "A reply received while the delivery error is open";
  await design.client.operation("design_reply_comment", {
    workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: reply,
  }, threadSchema);
  await expect(discussion.getByText(reply, { exact: true })).toHaveCount(1);
  await expect.poll(async () => (await discussion.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(59.5);
  await expect(toast).toBeVisible();
  const close = discussion.getByRole("button", { name: "Close comment", exact: true });
  await close.click({ trial: true });
  await expect.poll(() => discussion.evaluate(card => {
    card.scrollTop = card.scrollHeight;
    return card.scrollTop;
  })).toBeGreaterThan(0);
  expect(await measure.evaluate(stop => stop())).toBeGreaterThanOrEqual(59.5);
  await close.click();
  await expect(discussion).toHaveCount(0);
});
