import { test, expect } from "./fixture.js";
import { drawOnArtboard } from "../ui/pencil-drawing.js";

test("reselects a new artboard, persists appearance, and saves a sketch while its render is held", async ({ page, design }) => {
  await page.addInitScript(() => {
    localStorage.setItem("helpra.ui.language", "en");
    localStorage.setItem("helpra-design-ui-theme", "dark");
  });
  await page.goto(design.controlOrigin);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitem", { name: "New project", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Project name", { exact: true }).fill("Sketch fixture");
  await dialog.getByLabel("Folder on this device", { exact: true }).fill(design.root + "/sketch-fixture");
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Sketch fixture");

  let releaseRender = () => {};
  const renderGate = new Promise<void>(resolve => { releaseRender = resolve; });
  await page.route("**/api/operations/design_render", async route => {
    await renderGate;
    await route.continue().catch(() => {});
  });
  const workspace = page.locator(".workspace");
  const inspector = page.getByTestId("minimal-inspector");
  const width = inspector.getByTestId("inspector-width");
  const hex = inspector.getByRole("textbox", { name: "HEX", exact: true });
  const clearSelection = async () => {
    await workspace.click({ position: { x: 28, y: 110 } });
    await expect(workspace.locator("article.active")).toHaveCount(0);
  };
  const board = workspace.getByRole("article", { name: "Artboard New artboard" });
  try {
    await page.getByTestId("tool-add-artboard").click();
    await page.mouse.move(720, 480);
    await expect(page.getByTestId("ghost-artboard")).toHaveCSS("background-color", "rgb(42, 42, 42)");
    const created = page.waitForResponse("**/api/operations/design_create_artboard");
    await page.getByTestId("ghost-placement-catcher").click({ position: { x: 720, y: 400 } });
    expect((await created).ok()).toBe(true);
    const paper = board.locator(".artboard-paper");
    await expect(board).toHaveClass(/\bactive\b/);
    await expect(paper).toHaveCSS("background-color", "rgb(42, 42, 42)");
    await expect(board.locator("iframe")).toHaveCount(0);

    await clearSelection();
    await paper.click();
    await expect(board).toHaveClass(/\bactive\b/);
    await expect(width).toHaveValue("1440");
    await expect(hex).toHaveValue("#2a2a2a");
    await expect(inspector.getByText("Reference", { exact: true })).toBeVisible();
    await hex.fill("#683dab");
    await hex.press("Tab");
    await expect(paper).toHaveCSS("background-color", "rgb(104, 61, 171)");
    await width.fill("1260");
    await width.press("Enter");
    await expect(paper).toHaveCSS("width", "1260px");

    await clearSelection();
    await board.locator(".frame-title").click();
    await expect(board).toHaveClass(/\bactive\b/);
    await expect(hex).toHaveValue("#683dab");
    await clearSelection();
    await page.locator(".canvas-breadcrumb-trigger").click();
    await page.getByTestId("canvas-nav-panel").getByRole("button", { name: "New artboard", exact: true }).click();
    await expect(board).toHaveClass(/\bactive\b/);
    await expect(width).toHaveValue("1260");
    await page.locator(".canvas-breadcrumb-trigger").click();

    const composer = await drawOnArtboard(page, board);
    await composer.getByRole("textbox", { name: "Drawing comment text" }).fill("Change the chart layout");
    await composer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(composer).toHaveCount(0);
    await expect(page.locator("[data-drawing-thread-id]")).toHaveCount(1);
    await expect(page.getByRole("region", { name: "Comment discussion" }).getByRole("paragraph").filter({ hasText: "Change the chart layout" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Download drawing PNG" })).toHaveAttribute("href", /^data:image\/png;base64,/);
  } finally {
    releaseRender();
  }
  const withoutThread = new URL(page.url());
  withoutThread.searchParams.delete("threadId");
  const renderPattern = "**/api/operations/design_render";
  let unblock = () => {};
  const savedRenderGate = new Promise<void>(resolve => { unblock = resolve; });
  await page.unroute(renderPattern);
  await page.route(renderPattern, async route => {
    await savedRenderGate;
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(withoutThread.href);
    await expect(board.locator("iframe")).toHaveCount(0);
    await clearSelection();
    await board.locator(".artboard-paper").click();
    await expect(width).toHaveValue("1260");
    await expect(hex).toHaveValue("#683dab");
    await expect(board.locator("iframe")).toHaveCount(0);
  } finally {
    unblock();
    await page.unroute(renderPattern);
  }
  await page.goto(withoutThread.href);
  await page.getByRole("button", { name: "All comments", exact: true }).click();
  await page.getByRole("button", { name: /Change the chart layout/ }).click();
  await expect(board.locator("iframe")).toBeVisible();
  await expect(board.locator(".artboard-paper")).toHaveCSS("background-color", "rgb(104, 61, 171)");
  await expect(board.locator(".artboard-paper")).toHaveCSS("width", "1260px");
  const discussion = page.getByRole("region", { name: "Comment discussion" });
  await expect(discussion.getByRole("link", { name: "Download drawing PNG" })).toHaveAttribute("href", /^data:image\/png;base64,/);
  await discussion.getByRole("button", { name: "Close comment", exact: true }).click();
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await clearSelection();
  await board.locator(".artboard-paper").click();
  await expect(board).toHaveClass(/\bactive\b/);
  await expect(hex).toHaveValue("#683dab");
  await expect(width).toHaveValue("1260");
});
