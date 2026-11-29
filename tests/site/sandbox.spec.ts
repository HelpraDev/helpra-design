import { expect, test as base, type Locator } from "@playwright/test";
import sharp from "sharp";
import { pickCommentTarget } from "../ui/comment-target.js";
import { drawOnArtboard } from "../ui/pencil-drawing.js";
import { switchKeyboardLayout } from "../ui/keyboard-layout.js";
import { chooseLanguage } from "../ui/language-dropdown.js";

const homePreviewSubtitle = ["Helpra", "Works"].join(" ");
const githubUrl = "https://github.com/HelpraDev/helpra-design";

async function expectGitHubLink(link: Locator) {
  await expect(link).toHaveAttribute("href", githubUrl);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
}

async function expectGrowingComment(field: Locator, background: string) {
  await expect(field).toHaveCSS("background-color", background);
  await expect(field).toHaveCSS("border-radius", "10px");
  await expect(field).toHaveCSS("border-top-width", "0px");
  await field.focus();
  await expect(field).toHaveCSS("outline-width", "2px");
  await expect(field).toHaveCSS("resize", "none");
  await expect(field).toHaveCSS("height", "80px");
  await field.fill("First line\nSecond line\nThird line\nFourth line\nFifth line");
  await expect.poll(() => field.evaluate(element => element.clientHeight)).toBeGreaterThan(100);
  await field.fill(Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join("\n"));
  await expect(field).toHaveCSS("height", "220px");
  await expect.poll(() => field.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
  await field.fill("");
  await expect(field).toHaveCSS("height", "80px");
}

const test = base.extend<{ staticOnly: void }>({
  staticOnly: [async ({ page, baseURL }, use) => {
    const errors: string[] = [];
    const failed: string[] = [];
    const unexpected: string[] = [];
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    page.on("pageerror", error => errors.push(error.message));
    page.on("requestfailed", request => failed.push(request.url() + " " + request.failure()?.errorText));
    page.on("response", response => { if (response.status() >= 400) failed.push(response.url() + " " + response.status()); });
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.origin !== baseURL || url.pathname.startsWith("/api/") || request.method() !== "GET") {
        unexpected.push(request.method() + " " + request.url());
      }
    });
    await use();
    expect(errors, "browser errors").toEqual([]);
    expect(failed, "failed requests and HTTP errors").toEqual([]);
    expect(unexpected, "only same-origin static assets may be requested").toEqual([]);
  }, { auto: true }],
});

test("starts inside the public editor and flies through the saved approval queue", async ({ page }, info) => {
  await page.goto("/");
  const landing = page.locator('article[data-artboard-id="landing"]');
  const home = page.locator('article[data-artboard-id="home"]');
  const system = page.locator('article[data-artboard-id="design-system"]');
  const sketch = page.locator('article[data-artboard-id="sketch"]');
  const canvas = page.locator(".workspace");
  await expect(canvas).toHaveAttribute("data-artboard-count", "4");
  await expect(canvas).toHaveAttribute("data-dot-grid", "true");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(landing).toHaveClass(/active/);
  const landingPreview = landing.frameLocator("iframe");
  await expect(landingPreview.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(landingPreview.getByText(homePreviewSubtitle, { exact: true })).toHaveCount(0);
  for (const selector of [".site-github-btn", ".hero-actions .hero-cta", ".hd-export-pill", ".final-cta-btn", ".site-footer .footer-link"]) {
    await expectGitHubLink(landingPreview.locator(selector).and(landingPreview.getByRole("link", { name: /GitHub|HelpraDev/ })));
  }
  await expect(landing.locator(".preview-loading")).toHaveCount(0);
  await expect(landing.locator("iframe")).not.toHaveAttribute("sandbox", /allow-same-origin/);
  expect(await landing.locator("iframe").evaluate(frame => (frame as HTMLIFrameElement).contentDocument === null)).toBe(true);

  const pending = '[data-approval-status="pending_approval"]';
  await expect(page.locator(pending)).toHaveCount(4);
  const header = page.locator(".app-header");
  const github = header.getByRole("link", { name: "GitHub" });
  await expectGitHubLink(github);
  await expect(header.getByRole("button", { name: "Export" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("landing-dark.png") });

  const camera = page.locator(".canvas-space");
  const start = await camera.getAttribute("style");
  await landing.locator(pending).click();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(landing.locator('[data-approval-status="approved"]')).toHaveCount(1);
  await expect(home).toHaveClass(/active/);
  await expect(camera).not.toHaveAttribute("style", start ?? "");
  await expect.poll(async () => {
    const box = await home.boundingBox();
    return box ? Math.abs(box.x + box.width / 2 - 720) : Infinity;
  }).toBeLessThan(90);
  const homePreview = home.frameLocator("iframe");
  await expect(homePreview.getByRole("heading", { name: "Recent" })).toBeVisible();
  const ideTitle = "Active IDE for this session";
  const idePreview = homePreview.getByRole("group", { name: ideTitle });
  await expect(homePreview.getByRole("button", { name: ideTitle })).toHaveAttribute("aria-expanded", "true");
  await expect(idePreview.getByText("Orca", { exact: true })).toBeVisible();
  await expect(idePreview.getByText(homePreviewSubtitle, { exact: true })).toBeVisible();
  await expect(idePreview.locator(".selected svg")).toBeVisible();

  await home.getByRole("button", { name: "Play artboard" }).click();
  const player = page.getByTestId("fullscreen-play-overlay");
  const liveHome = player.frameLocator("iframe");
  const liveIde = liveHome.getByRole("button", { name: ideTitle });
  await liveIde.press("Escape");
  await expect(liveIde).toHaveAttribute("aria-expanded", "false");
  await liveHome.getByRole("button", { name: "Switch to light theme" }).click();
  await chooseLanguage(liveHome.getByRole("banner"), "Русский");
  await liveHome.getByRole("button", { name: "Активная IDE в этой сессии" }).click();
  const lightIde = liveHome.getByRole("group", { name: "Активная IDE в этой сессии" });
  await expect(lightIde.getByText(homePreviewSubtitle, { exact: true })).toBeVisible();
  await expect(liveHome.locator("html")).toHaveAttribute("data-theme", "light");
  await lightIde.screenshot({ path: info.outputPath("home-ide-light.png") });
  await player.getByRole("button", { name: "Exit fullscreen play" }).click();

  await header.getByRole("button", { name: "Review" }).click();
  const review = page.getByRole("complementary", { name: "Artboard review" });
  await review.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(home.locator('[data-approval-status="approved"]')).toHaveCount(1);
  await expect(system).toHaveClass(/active/);
  await expect(system.frameLocator("iframe").getByText("How it works", { exact: true })).toBeVisible();
  await expect(system.frameLocator("iframe").getByText(homePreviewSubtitle, { exact: true })).toHaveCount(0);
  await review.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(system.locator('[data-approval-status="approved"]')).toHaveCount(1);
  await expect(sketch).toHaveClass(/active/);
  const sketchPreview = sketch.frameLocator("iframe");
  await expect(sketchPreview.getByRole("heading", { name: "Comment on drawing" })).toBeVisible();
  await expect(sketchPreview.getByText(homePreviewSubtitle, { exact: true })).toHaveCount(0);
  await expect(sketchPreview.locator("main")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(sketchPreview.locator("svg.sandbox-sketch-strokes path")).toHaveCount(8);
  await expectGrowingComment(sketchPreview.getByRole("textbox", { name: "Drawing comment text" }), "rgb(252, 251, 249)");

  await chooseLanguage(header, "Русский");
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
  await expect(sketch.locator(".frame-title")).toHaveText("Скетч для ИИ");
  await expect(sketchPreview.getByRole("heading", { name: "Комментарий к рисунку" })).toBeVisible();
  await chooseLanguage(header, "English");
  await review.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.locator('[data-approval-status="approved"]')).toHaveCount(4);
  await expect(page.locator(pending)).toHaveCount(0);
  await header.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await header.getByRole("button", { name: "Home" }).click();
  const recent = page.getByRole("region", { name: "Recent" });
  await expect(recent.getByRole("button")).toHaveCount(2);
  await expectGitHubLink(page.locator(".home-topbar").getByRole("link", { name: "GitHub" }));
  await expect(page.getByRole("button", { name: ideTitle })).toHaveCount(0);
  await expect(page.getByText(homePreviewSubtitle, { exact: true })).toHaveCount(0);
  const management = /new project|clone|remove from catalog|delete project|add design system|remove design system|edit project|mcp settings|sign out|no ides detected/i;
  await expect(page.getByRole("button", { name: management })).toHaveCount(0);
  await page.getByRole("tab", { name: /design systems/i }).click();
  await expect(page.locator(".home-catalog").getByRole("button", { name: /Helpra Design/ })).toHaveCount(1);
  await expect(page.getByRole("button", { name: management })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("home-light.png") });
  await recent.getByRole("button", { name: /Helpra Design.*Design system/i }).click();

  await expect(page.getByRole("heading", { name: "How it works", exact: true })).toBeVisible();
  await expect(page.getByText("npx @helpra/design", { exact: true })).toBeVisible();
  await expect(page.getByText("Apache-2.0", { exact: true })).toBeVisible();
  await expectGitHubLink(page.getByRole("banner").getByRole("link", { name: "GitHub", exact: true }));
  await expectGitHubLink(page.locator("[data-overview-document]").getByRole("link", { name: "GitHub", exact: true }));
  await page.screenshot({ path: info.outputPath("system-overview-light.png") });
  await page.getByRole("button", { name: "Colors", exact: true }).click();
  await expect(page.locator('button[data-section-target="sec-colors"]')).toHaveAttribute("aria-current", "location");
  await expect(page.locator("#sec-colors")).toContainText(/Dark/);
  await expect(page.locator("#sec-colors")).toContainText(/Light/);

  await page.getByRole("button", { name: "Back to home" }).click();
  await recent.getByRole("button", { name: /Helpra Design.*Canvas/i }).click();
  await expect(canvas).toHaveAttribute("data-artboard-count", "4");
  await expect(page.locator('[data-approval-status="approved"]')).toHaveCount(4);
});

test("opens the GitHub repository in a separate tab from the Landing iframe", async ({ page, context }) => {
  await context.route(githubUrl, route => route.fulfill({ body: "Repository destination" }));
  await page.goto("/");
  const landing = page.locator('article[data-artboard-id="landing"]');
  await landing.getByRole("button", { name: "Play artboard" }).click();
  const preview = page.getByTestId("fullscreen-play-overlay").frameLocator("iframe");
  const popup = page.waitForEvent("popup");
  await preview.getByRole("link", { name: "View on GitHub", exact: true }).click();
  const repository = await popup;
  await expect(repository).toHaveURL(githubUrl);
  await expect(repository.locator("body")).toHaveText("Repository destination");
  expect(await repository.evaluate(() => window.opener)).toBeNull();
  await repository.close();
});

test("saves a comment on a real Landing control and keeps the discussion local", async ({ page }, info) => {
  await page.goto("/");
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing.frameLocator("iframe").getByRole("heading", { level: 1 })).toBeVisible();
  await expect(landing.locator(".preview-loading")).toHaveCount(0);
  await page.getByRole("button", { name: "Leave comment", exact: true }).click();
  await pickCommentTarget(page, landing.frameLocator("iframe").getByRole("link", { name: "How it works" }));

  const composer = page.locator(".canvas-comment-composer");
  await expect(composer).toBeVisible();
  await expect(composer.locator(".agent-delivery-controls")).toHaveCount(0);
  const draft = composer.getByRole("textbox", { name: "Comment text" });
  await expectGrowingComment(draft, "rgb(56, 56, 56)");
  await draft.fill("Review the product navigation");
  await composer.screenshot({ path: info.outputPath("comment-composer-dark.png") });
  await switchKeyboardLayout(draft);
  await expect(draft).toHaveValue("Review the product navigation");
  await draft.press("Enter");
  const pin = page.locator(".comment-pin[data-thread-id]");
  await expect(composer).toHaveCount(0);
  await expect(pin).toBeVisible();
  await pin.click();
  const thread = page.locator(".canvas-thread-popup");
  await expect(thread).toContainText("Review the product navigation");
  await expect(thread.locator(".agent-delivery-controls")).toHaveCount(0);
  const reply = thread.getByRole("textbox", { name: "Reply to discussion" });
  await reply.fill("The links look good");
  await reply.press("Enter");
  await expect(thread).toContainText("The links look good");
  await thread.getByRole("button", { name: "Close discussion" }).click();
  await expect(thread.getByRole("button", { name: "Reopen" })).toBeVisible();
});

test("plays the live artboard and supports the canvas editing tools", async ({ page }) => {
  await page.goto("/");
  const canvas = page.locator(".workspace");
  const camera = page.locator(".canvas-space");
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing.frameLocator("iframe").getByRole("heading", { level: 1 })).toBeVisible();
  await landing.getByRole("button", { name: "Play artboard" }).click();
  const player = page.getByTestId("fullscreen-play-overlay");
  const live = player.frameLocator("iframe");
  await live.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(live.locator("html")).toHaveAttribute("data-theme", "light");
  await player.getByRole("button", { name: "Exit fullscreen play" }).click();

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
  const initialLeft = await landing.evaluate(frame => (frame as HTMLElement).style.left);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 55, y, { steps: 8 });
  await expect(page.getByTestId("smart-guides-overlay").locator(".smart-guide-line").first()).toBeVisible();
  await page.mouse.up();
  await expect.poll(() => landing.evaluate(frame => (frame as HTMLElement).style.left)).not.toBe(initialLeft);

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
  await expectGrowingComment(drawingText, "rgb(56, 56, 56)");
  await drawingText.fill("Align this group");
  await drawing.getByRole("button", { name: "Add", exact: true }).click();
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

test("keeps the public canvas controls reachable on a phone viewport", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const header = page.locator(".app-header");
  const github = header.getByRole("link", { name: "GitHub" });
  await expect(github).toBeInViewport({ ratio: 1 });
  await expect(header.getByRole("button", { name: "Review" })).toBeInViewport({ ratio: 1 });
  const language = header.getByRole("button", { name: "Interface language · EN" });
  await language.press("Enter");
  const menu = header.getByRole("group", { name: "Interface language" });
  await expect(menu).toBeInViewport({ ratio: 1 });
  await expect(menu.getByRole("button", { name: "English" })).toHaveAttribute("aria-current", "true");
  await page.screenshot({ path: info.outputPath("language-dropdown-mobile.png") });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  const board = page.locator('article[data-artboard-id="landing"].active');
  await expect(board).toBeInViewport();
  await expect(board.frameLocator("iframe").getByRole("heading", { level: 1 })).toBeVisible();
  await expect(board.locator(".preview-loading")).toHaveCount(0);
  await header.getByRole("button", { name: "Home" }).click();
  await expect(page.getByRole("region", { name: "Recent" }).getByRole("button")).toHaveCount(2);
});

test("duplicates, places and restores local frames, and downloads their real PNGs", async ({ page, request }) => {
  await page.goto("/");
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

  await page.keyboard.press("Control+d");
  await expect(workspace).toHaveAttribute("data-artboard-count", "5");
  const clone = page.getByRole("article", { name: "Artboard Landing copy", exact: true });
  await expect(clone).toHaveClass(/active/);
  await page.keyboard.press("Delete");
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
  await page.goto("/");
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing.locator(".preview-loading")).toHaveCount(0);
  await landing.getByTestId("artboard-clone-btn").click();
  await expect(page.getByTestId("ghost-artboard")).toBeVisible();
  await page.mouse.click(820, 680);

  const copy = page.getByRole("article", { name: "Artboard Landing copy", exact: true });
  const title = copy.locator(".frame-title");
  const preview = copy.frameLocator("iframe");
  const inspectorName = page.getByTestId("inspector-artboard-name");
  const clear = async () => {
    await page.locator(".workspace").click({ position: { x: 8, y: 8 } });
    await expect(page.locator("article.artboard.active")).toHaveCount(0);
  };
  await expect(copy).toHaveClass(/\bactive\b/);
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
  await preview.getByRole("heading", { level: 1 }).click();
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
  await page.goto("/");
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
  expect(downloads).toEqual([]);
});

test("saves a sketch on a dark blank artboard while its preview is held", async ({ page }) => {
  await page.goto("/");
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
    const composer = await drawOnArtboard(page, board);
    await composer.getByRole("textbox", { name: "Drawing comment text" }).fill("Build this sketch locally");
    await composer.getByRole("button", { name: "Add", exact: true }).click();
    await expect(composer).toHaveCount(0);
    const blankId = await board.getAttribute("data-artboard-id");
    const drawings = page.locator("[data-drawing-thread-id]");
    await expect(drawings).toHaveCount(1);
    await expect(drawings).toHaveAttribute("data-artboard-id", blankId ?? "");
    const link = page.getByRole("link", { name: "Download drawing PNG" });
    await expect(link).toHaveAttribute("href", /^data:image\/png;base64,/);
    const png = Buffer.from((await link.getAttribute("href") ?? "").split(",")[1] ?? "", "base64");
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 1440, height: 900 });
    expect([...data.subarray(0, 4)]).toEqual([42, 42, 42, 255]);
    expect(info.channels).toBe(4);
    expect(data.some((byte, index) => index % info.channels === 0 && byte > 100)).toBe(true);
  } finally {
    releasePreview();
  }
  const board = page.getByRole("article", { name: "Artboard New artboard" });
  await expect(board.frameLocator("iframe").locator("html")).toHaveAttribute("data-sandbox-empty-artboard", "");
  await expect(board.locator(".preview-loading")).toHaveCount(0);
});

test("quick rework keeps the note and focus across language switches and accepts an empty note", async ({ page }, info) => {
  await page.goto("/");
  await page.locator(".project-name-label").click();
  await expect(page.getByRole("textbox", { name: "Project name" })).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const popover = page.getByTestId("approval-quick-rework-popover");
  const landing = page.getByTestId("approval-quick-rework-landing");
  await landing.click();
  const note = popover.getByRole("textbox");
  await expect(note).toHaveAttribute("placeholder", "What to change?");
  await expect(note).toBeFocused();
  await expect(popover.getByRole("button", { name: "Send" })).toBeEnabled();
  await expectGrowingComment(note, "rgb(56, 56, 56)");
  await note.fill("Review the heading");
  await note.press("Shift+Enter");
  await note.pressSequentially("and spacing");
  await switchKeyboardLayout(note);
  const language = page.getByRole("button", { name: "Interface language · EN" });
  await language.click();
  await expect(language).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(language).toHaveAttribute("aria-expanded", "false");
  await expect(note).toBeFocused();
  await expect(note).toHaveValue("Review the heading\nand spacing");
  await chooseLanguage(page, "Русский");
  await expect(note).toHaveAttribute("placeholder", "Что изменить?");
  await expect(note).toHaveValue("Review the heading\nand spacing");
  await expect(note).toBeFocused();
  await popover.screenshot({ path: info.outputPath("quick-rework-dark.png") });
  await note.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(landing).toBeFocused();
  await expect(page.locator('article[data-artboard-id="landing"] [data-approval-status]')).toHaveAttribute("data-approval-status", "pending_approval");

  await chooseLanguage(page, "English");
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await landing.click();
  await expect(note).toBeFocused();
  await expect(note).toHaveValue("");
  await expectGrowingComment(note, "rgb(252, 251, 249)");
  await popover.screenshot({ path: info.outputPath("quick-rework-light.png") });
  await note.press("Enter");
  await expect(popover).toHaveCount(0);
  await expect(page.locator('article[data-artboard-id="landing"] [data-approval-status]')).toHaveAttribute("data-approval-status", "needs_rework");
  await expect(page.getByRole("complementary", { name: "Artboard review" })).toBeVisible();
});

test("Escape from the fallback language menu returns directly to the rework note", async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(HTMLElement.prototype, "popover"));
  await page.goto("/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByTestId("approval-quick-rework-landing").click();
  const note = page.getByTestId("approval-quick-rework-popover").getByRole("textbox");
  await expect(note).toBeFocused();
  await note.fill("Keep this draft");
  const trigger = page.getByRole("button", { name: "Interface language · EN" });
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const menu = page.getByRole("group", { name: "Interface language" });
  await expect(menu).not.toHaveAttribute("popover");
  await menu.getByRole("button", { name: "Русский" }).focus();
  await trigger.evaluate(element => {
    element.addEventListener("focus", () => element.setAttribute("data-refocused", ""), { once: true });
  });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(note).toBeFocused();
  await expect(note).toHaveValue("Keep this draft");
  await expect(trigger).not.toHaveAttribute("data-refocused");
});

test("submits a multiline rework note from the artboard status chip", async ({ page }) => {
  await page.goto("/");
  const chip = page.locator('article[data-artboard-id="landing"] .artboard-approval-chip');
  const menu = page.getByRole("dialog", { name: "Artboard approval status" });
  await chip.click();
  await menu.getByRole("button", { name: "Needs rework" }).click();
  const note = menu.getByRole("textbox", { name: "Status note" });
  await expect(note).toBeFocused();
  await expectGrowingComment(note, "rgb(56, 56, 56)");
  await note.fill("Adjust the heading");
  await note.press("Shift+Enter");
  await note.pressSequentially("Align the buttons");
  await expect(note).toHaveValue("Adjust the heading\nAlign the buttons");
  await note.press("Enter");
  await expect(menu).toBeHidden();
  await expect(chip).toHaveAttribute("data-approval-status", "needs_rework");
  await chip.click();
  await menu.getByRole("button", { name: "Needs rework" }).click();
  await expect(note).toHaveValue("Adjust the heading\nAlign the buttons");
});
