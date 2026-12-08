import { checkDrawingText, checkDrawingToolbar, saveDrawingText } from "../ui/drawing-text.js";
import { expect, test as base, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { commentTargetPoint, pickCommentTarget } from "../ui/comment-target.js";
import { checkDrawingHistory, drawAndEraseMiddle, saveDrawingShapes } from "../ui/pencil-drawing.js";
import { switchKeyboardLayout } from "../ui/keyboard-layout.js";
import { chooseLanguage } from "../ui/language-dropdown.js";
import { expectCanvasBreadcrumbNavigation } from "../ui/canvas-breadcrumb.js";
import { expectTransparentOpenDsControls } from "../ui/open-design-system-header.js";
import { expectBottomRightToast } from "../ui/toast-geometry.js";
import { moveCommentPopupLeft } from "../e2e/comment-popup-drag-steps.js";

const homePreviewSubtitle = "Studio Demo";
const githubUrl = "https://github.com/HelpraDev/helpra-design";

async function openDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Explore demo" }).click();
}

async function pressCanvasShortcut(page: Page, key: string) {
  await expect(page.locator(':popover-open:not([role="tooltip"])')).toHaveCount(0);
  await page.keyboard.press(key);
}

function clickPreviewControl(page: Page) {
  return async (control: Locator) => {
    await expect(control).toBeVisible();
    const point = await commentTargetPoint(control);
    await page.mouse.click(point.x, point.y);
  };
}

async function expectGitHubLink(link: Locator) {
  await expect(link).toHaveAttribute("href", githubUrl);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
}

const canvasCommentField = { radius: "15px", height: "72px" };

async function expectGrowingComment(field: Locator, background: string, { radius, height } = { radius: "8px", height: "80px" }) {
  await expect(field).toHaveCSS("background-color", background);
  await expect(field).toHaveCSS("border-radius", radius);
  await expect(field).toHaveCSS("border-top-width", "0px");
  await field.focus();
  await expect(field).toHaveCSS("outline-style", "none");
  await expect(field).toHaveCSS("box-shadow", /0px 0px 0px 1px inset/);
  await expect(field).toHaveCSS("resize", "none");
  await expect.poll(() => field.evaluate(element => parseFloat(getComputedStyle(element).height))).toBeCloseTo(parseFloat(height), 0);
  await field.fill("First line\nSecond line\nThird line\nFourth line\nFifth line");
  await expect.poll(() => field.evaluate(element => element.clientHeight)).toBeGreaterThan(100);
  await field.fill(Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join("\n"));
  await expect.poll(() => field.evaluate(element => parseFloat(getComputedStyle(element).height))).toBeCloseTo(220, 0);
  await expect.poll(() => field.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
  await field.fill("");
  await expect.poll(() => field.evaluate(element => parseFloat(getComputedStyle(element).height))).toBeCloseTo(parseFloat(height), 0);
}

const test = base.extend<{ staticOnly: void }>({
  staticOnly: [async ({ page, baseURL }, use) => {
    const errors: string[] = [];
    const failed: string[] = [];
    const unexpected: string[] = [];
    const violations: string[] = [];
    await page.exposeBinding("recordSandboxCspViolation", ({ frame }, directive: string, blocked: string) => {
      violations.push(`${frame.url()} ${directive} ${blocked}`);
    });
    await page.addInitScript(() => {
      window.addEventListener("securitypolicyviolation", event => {
        const record: unknown = Reflect.get(window, "recordSandboxCspViolation");
        if (typeof record !== "function") throw new Error("CSP violation recorder is unavailable");
        void record(event.effectiveDirective, event.blockedURI);
      });
    });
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
    expect(violations, "content security policy violations").toEqual([]);
  }, { auto: true }],
});

test("uses the whole canvas breadcrumb to toggle navigation in the sandbox", async ({ page }) => {
  await openDemo(page);
  await expectCanvasBreadcrumbNavigation(page);
});

test("keeps the visited page in the sandbox recent card", async ({ page }) => {
  await openDemo(page);
  await expect(page.getByTestId("canvas-breadcrumb").locator(".breadcrumb-page")).toHaveText("Welcome");
  await page.locator(".app-header").getByRole("button", { name: "Home", exact: true }).click();
  const card = page.locator(".recent-card").filter({ has: page.locator(".recent-thumb-canvas") });
  await expect(card.locator(".recent-card-meta")).toContainText("Welcome");
  await card.click();
  await expect(page.getByTestId("canvas-breadcrumb").locator(".breadcrumb-page")).toHaveText("Welcome");
});

for (const theme of ["dark", "light"] as const) {
  test(`renders the live Landing hero under the deployment headers in ${theme}`, async ({ page }) => {
    await page.addInitScript(value => {
      if (window.parent === window) localStorage.setItem("helpra-design-ui-theme", value);
    }, theme);
    const response = await page.goto("/?workingCopyId=public-sandbox&canvasId=product&artboardId=landing");
    expect(response?.headers()["content-security-policy"]).toContain("frame-ancestors 'self'");
    expect(response?.headers()["x-frame-options"]).toBe("SAMEORIGIN");
    await page.getByRole("button", { name: "Explore demo" }).click();

    const artboard = page.locator('article[data-artboard-id="landing"]');
    const landing = artboard.frameLocator("iframe");
    const hero = landing.frameLocator("iframe.landing-home");
    await expect(artboard).toHaveClass(/\bactive\b/);
    await expect(hero.getByRole("heading", { name: "Recent", exact: true })).toBeVisible();
    await expect(hero.locator(".recent-card")).toHaveCount(2);
    await expect(hero.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(landing.getByText("Preview unavailable", { exact: true })).toHaveCount(0);
    expect(await hero.locator("html").evaluate(() => window.origin)).toBe("null");
  });

  test(`Open Design System uses transparent navigation and matches Canvas actions in sandbox ${theme}`, async ({ page }, info) => {
    await page.addInitScript(value => {
      if (window.parent === window) localStorage.setItem("helpra-design-ui-theme", value);
    }, theme);
    await openDemo(page);
    const canvasHeader = page.locator(".app-header");
    const accessorySurfaces = (header: Locator) => header
      .locator(".home-lang-switch, .language-trigger, .header-icon-btn, .header-github-link")
      .evaluateAll(controls => controls.map(control => {
        const { backgroundColor, backgroundImage, borderStyle, boxShadow } = getComputedStyle(control);
        return { backgroundColor, backgroundImage, borderStyle, boxShadow };
      }));
    await expect(canvasHeader.locator(".header-preferences")).toBeVisible();
    await page.mouse.move(0, 200);
    const canvasSurfaces = await accessorySurfaces(canvasHeader);
    expect(canvasSurfaces).toHaveLength(4);
    await canvasHeader.screenshot({ path: info.outputPath(`canvas-header-sandbox-${theme}.png`) });

    await canvasHeader.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByRole("tab", { name: /design systems/i }).click();
    await page.locator(".home-catalog").getByRole("button", { name: /Helpra Design/ }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const header = page.locator(".ds-shell-header");
    await expect(header.locator(".header-preferences")).toBeVisible();
    await page.mouse.move(0, 200);
    expect(await accessorySurfaces(header)).toEqual(canvasSurfaces);
    await expectTransparentOpenDsControls(header);
    await header.screenshot({ path: info.outputPath(`open-ds-header-sandbox-${theme}.png`) });
  });
}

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

test("starts inside the public editor and flies through the saved approval queue", async ({ page }, info) => {
  await page.addInitScript(() => {
    if (window.parent !== window) return;
    localStorage.setItem("helpra-design:github-star-prompt:test", "true");
    localStorage.setItem("helpra-design:github-star-prompt:v1", JSON.stringify({ hasValueAction: true }));
  });
  await openDemo(page);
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
  await expectGitHubLink(landingPreview.getByRole("banner").getByRole("link", { name: "GitHub" }));
  await expectGitHubLink(landingPreview.getByRole("link", { name: "View on GitHub", exact: true }));
  await expectGitHubLink(landingPreview.getByRole("contentinfo").getByRole("link", { name: "GitHub" }));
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
  const flight = await camera.evaluateHandle(element => {
    const transforms = new Set<string>();
    const observer = new MutationObserver(() => transforms.add(getComputedStyle(element).transform));
    observer.observe(element, { attributes: true, attributeFilter: ["style"] });
    return { observer, transforms };
  });
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(landing.locator('[data-approval-status="approved"]')).toHaveCount(1);
  await expect(home).toHaveClass(/active/);
  await expect(camera).not.toHaveAttribute("style", start ?? "");
  await expect.poll(async () => {
    const box = await home.boundingBox();
    return box ? Math.abs(box.x + box.width / 2 - 720) : Infinity;
  }).toBeLessThan(90);
  expect(await flight.evaluate(({ observer, transforms }) => {
    observer.disconnect();
    return transforms.size;
  })).toBeGreaterThan(2);
  await flight.dispose();
  const homePreview = home.frameLocator("iframe");
  await expect(homePreview.getByRole("heading", { name: "Recent" })).toBeVisible();
  await home.getByRole("button", { name: "Play artboard" }).click();
  const player = page.getByTestId("fullscreen-play-overlay");
  const liveHome = player.frameLocator(".fullscreen-play-frame:not([inert]) iframe");
  const clickPreview = clickPreviewControl(page);
  await clickPreview(liveHome.getByRole("button", { name: "Switch to light theme" }));
  await expect(liveHome.locator("html")).toHaveAttribute("data-theme", "light");
  await chooseLanguage(liveHome.getByRole("banner"), "Русский", clickPreview);
  await expect(liveHome.getByRole("heading", { name: "Ваши проекты" })).toBeVisible();
  await expect(liveHome.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(liveHome.getByText(homePreviewSubtitle, { exact: true })).toHaveCount(0);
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
  const sketchForm = sketchPreview.locator(".sandbox-sketch .comment-composer-panel > form");
  await expect(sketchForm).toHaveCSS("gap", "10px");
  await expect(sketchForm).toHaveCSS("padding", "10px 16px 13px");
  await expectGrowingComment(sketchPreview.getByRole("textbox", { name: "Drawing comment text" }), "rgb(252, 251, 249)", canvasCommentField);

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
  const homeGitHub = page.locator(".home-topbar").getByRole("link", { name: "GitHub", exact: true });
  await expectGitHubLink(homeGitHub);
  await expect(page.locator(".home-page footer")).toHaveCount(0);
  await expect(page.locator(".github-star-prompt")).toHaveCount(0);
  await expect(page.getByTestId("ide-status-indicator")).toHaveCount(0);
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

  const tokenNumber = page.getByRole("spinbutton", { name: "font-size-title (px)", exact: true });
  await expect(tokenNumber).toHaveCSS("appearance", "textfield");
  const weight = page.getByRole("combobox", { name: "font-weight-body", exact: true });
  await expect(weight).toHaveText("650");
  await expect(weight.locator("..")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(weight.locator("..")).toHaveCSS("padding", "0px");

  await page.getByRole("button", { name: "Back to home" }).click();
  await recent.getByRole("button", { name: /Helpra Design.*Canvas/i }).click();
  await expect(canvas).toHaveAttribute("data-artboard-count", "4");
  await expect(page.locator('[data-approval-status="approved"]')).toHaveCount(4);
});

test("keeps the Home projects heading close to the list in both themes and languages", async ({ page }, info) => {
  await openDemo(page);
  await page.locator(".app-header").getByRole("button", { name: "Home", exact: true }).click();
  const catalog = page.locator(".home-catalog");
  const list = catalog.locator(".project-accordion-list");
  const toolbar = catalog.locator(".home-toolbar");

  async function checkSpacing(title: string, screenshot: string, maxGap = 16) {
    const heading = catalog.getByRole("heading", { name: title, exact: true });
    await expect(heading).toBeVisible();
    await expect(list.getByRole("button", { name: "Helpra Design", exact: true })).toBeVisible();
    await expect(list).toHaveCSS("border-top-width", "0px");
    await page.screenshot({ path: info.outputPath(screenshot), fullPage: true });
    const [toolbarBox, listBox] = await Promise.all([toolbar.boundingBox(), list.boundingBox()]);
    if (!toolbarBox || !listBox) throw new Error("Missing Home catalog bounds");
    const gap = listBox.y - toolbarBox.y - toolbarBox.height;
    expect(gap).toBeGreaterThanOrEqual(12);
    expect(gap).toBeLessThanOrEqual(maxGap);
  }

  await checkSpacing("Your projects", "projects-dark-en.png");
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await checkSpacing("Your projects", "projects-light-en.png");
  await chooseLanguage(page, "Русский");
  await checkSpacing("Ваши проекты", "projects-light-ru.png");
  await page.getByRole("button", { name: "Переключить на тёмную тему" }).click();
  await checkSpacing("Ваши проекты", "projects-dark-ru.png");

  await page.setViewportSize({ width: 360, height: 800 });
  const tabs = catalog.getByRole("tablist");
  await tabs.scrollIntoViewIfNeeded();
  await expect(tabs).toBeInViewport({ ratio: 1 });
  await checkSpacing("Ваши проекты", "projects-dark-ru-360.png", 28);
});

test("opens the GitHub repository in a separate tab from the Landing iframe", async ({ page, context }) => {
  await context.route(githubUrl, route => route.fulfill({ body: "Repository destination" }));
  await openDemo(page);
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
  await openDemo(page);
  const landing = page.locator('article[data-artboard-id="landing"]');
  await expect(landing.frameLocator("iframe").getByRole("heading", { level: 1 })).toBeVisible();
  await expect(landing.locator(".preview-loading")).toHaveCount(0);
  await page.getByRole("button", { name: "Leave comment", exact: true }).click();
  await pickCommentTarget(page, landing.frameLocator("iframe").getByRole("link", { name: "How it works" }));

  const composer = page.locator(".canvas-comment-composer");
  await expect(composer).toBeVisible();
  await expect(composer.locator(".agent-delivery-controls")).toHaveCount(0);
  const draft = composer.getByRole("textbox", { name: "Comment text" });
  await expectGrowingComment(draft, "rgb(56, 56, 56)", canvasCommentField);
  await draft.fill("Review the product navigation");
  await composer.screenshot({ path: info.outputPath("comment-composer-dark.png") });
  await switchKeyboardLayout(draft);
  await expect(draft).toHaveValue("Review the product navigation");
  await draft.press("Enter");
  const pin = page.locator(".comment-pin[data-thread-id]");
  await expect(composer).toHaveCount(0);
  await expect(pin).toBeVisible();
  const thread = page.locator(".canvas-thread-popup");
  await expect(thread).toContainText("Review the product navigation");
  expect(await moveCommentPopupLeft(thread)).toBeLessThan(-50);
  await expect(thread.locator(".agent-delivery-controls")).toHaveCount(0);
  const footer = thread.locator("footer");
  await expect(footer.getByRole("status")).toHaveCount(0);
  await expect(footer.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(footer.getByRole("button", { name: /pool/i })).toHaveCount(0);
  const reply = thread.getByRole("textbox", { name: "Reply to discussion" });
  await reply.fill("The links look good");
  await expect(footer.locator(".comment-delivery-actions").getByRole("button")).toHaveText(["Save"]);
  await reply.press("Enter");
  await expect(thread).toContainText("The links look good");
  await thread.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(thread.getByRole("button", { name: "Reopen" })).toBeVisible();
  await thread.getByRole("button", { name: "Close comment", exact: true }).click();
  await expect(pin).toHaveCount(0);
  const allComments = page.getByRole("button", { name: "All comments", exact: true });
  await allComments.click();
  const discussions = page.getByTestId("discussions-panel");
  const archive = discussions.getByRole("button", { name: "Resolved 1", exact: true });
  const row = discussions.locator(".discussion-row").filter({ hasText: "Review the product navigation" });
  await expect(archive).toHaveAttribute("aria-expanded", "false");
  await archive.click();
  await row.hover();
  await expect(pin).toBeVisible();
  await expect(thread).toHaveCount(0);
  await allComments.hover();
  await expect(pin).toHaveCount(0);

  await row.getByRole("button", { name: "Reopen discussion", exact: true }).click();
  await expect(row).toHaveClass(/\bopen\b/);
  await allComments.click({ button: "right" });
  const closeAll = page.getByRole("menuitem", { name: "Close all discussions (1)", exact: true });
  await closeAll.click();
  await expect(page.getByRole("status").filter({ hasText: "Closed 1 discussion" })).toBeVisible();
  await expect(archive).toHaveAttribute("aria-expanded", "false");
  await archive.click();
  await expect(row).toHaveClass(/\bresolved\b/);
});

test("syncs the live Landing hero preferences without reloading its document", async ({ page }) => {
  await openDemo(page);
  const camera = page.locator(".canvas-space");
  const landing = page.locator('article[data-artboard-id="landing"]');
  const preview = landing.frameLocator("iframe");
  await expect(preview.frameLocator(".landing-home").getByRole("heading", { name: "Recent", exact: true })).toBeVisible();
  await expect(page.locator(".workspace")).not.toHaveAttribute("data-canvas-opening");
  const savedCamera = await camera.getAttribute("style");
  await landing.getByRole("button", { name: "Play artboard" }).click();
  const player = page.getByTestId("fullscreen-play-overlay");
  const live = player.frameLocator('[data-preview-layer="current"] iframe');
  const home = live.frameLocator(".landing-home");
  const homeDocument = home.locator("html");
  const headers = live.locator(".landing-header");
  const click = clickPreviewControl(page);
  const expectHome = async (theme: "dark" | "light", locale: "en" | "ru") => {
    await expect(live.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(homeDocument).toHaveAttribute("data-theme", theme);
    await expect(homeDocument).toHaveAttribute("lang", locale);
    await expect(home.getByRole("heading", { name: locale === "en" ? "Recent" : "Недавние", exact: true })).toBeVisible();
    await expect(home.locator(".recent-card")).toHaveCount(2);
    await expect(homeDocument).toHaveAttribute("data-test-original-document", "");
    await expect(live.locator(".landing-home-error")).toHaveCount(0);
  };
  await expect(home.getByRole("heading", { name: "Recent", exact: true })).toBeVisible();
  await homeDocument.evaluate(element => element.setAttribute("data-test-original-document", ""));

  const preferencesMessage = { type: "helpra:sandbox-landing-home-preferences", theme: "light", locale: "ru" };
  const rejectedMessages = await homeDocument.evaluateHandle((element, type) => {
    const received = { count: 0 };
    element.ownerDocument.defaultView?.addEventListener("message", event => {
      if (event.data?.type === type && (event.data.theme !== "dark" || event.data.locale !== "en")) received.count++;
    });
    return received;
  }, preferencesMessage.type);
  await player.locator('[data-preview-layer="current"] iframe').evaluate((frame, payload) => {
    if (frame instanceof HTMLIFrameElement) frame.contentWindow?.frames[0]?.postMessage(payload, "*");
  }, preferencesMessage);
  await live.locator("iframe.landing-home").evaluate((frame, payload) => {
    if (!(frame instanceof HTMLIFrameElement)) return;
    frame.contentWindow?.postMessage({ ...payload, theme: "invalid" }, "*");
    frame.contentWindow?.postMessage({ ...payload, locale: "invalid" }, "*");
    frame.contentWindow?.postMessage({ ...payload, extra: true }, "*");
  }, preferencesMessage);
  await expect.poll(() => rejectedMessages.evaluate(state => state.count)).toBe(4);
  await rejectedMessages.dispose();
  await expectHome("dark", "en");

  const unexpectedReloads: string[] = [];
  await page.route("**/sandbox.js", async route => {
    if (route.request().frame().url() !== "about:srcdoc") return route.continue();
    unexpectedReloads.push(route.request().url());
    await route.abort();
  });
  await click(headers.getByRole("button", { name: "Switch to light theme" }));
  await expectHome("light", "en");
  await chooseLanguage(headers, "Русский", click);
  await expectHome("light", "ru");
  await chooseLanguage(headers, "English", click);
  await expectHome("light", "en");
  await click(headers.getByRole("button", { name: "Switch to dark theme" }));
  await expectHome("dark", "en");
  expect(unexpectedReloads).toEqual([]);
  await player.getByRole("button", { name: "Exit fullscreen play" }).click();
  await expect(player).toHaveCount(0);
  expect(await camera.getAttribute("style")).toBe(savedCamera);
});

test("keeps the standalone Landing hero mounted across preference changes", async ({ page }) => {
  await page.goto("/landing.html?theme=dark&lang=en");
  const headers = page.locator(".landing-header");
  const home = page.frameLocator(".landing-home");
  const homeDocument = home.locator("html");
  await expect(home.getByRole("heading", { name: "Recent", exact: true })).toBeVisible();
  await homeDocument.evaluate(element => element.setAttribute("data-test-original-document", ""));

  await headers.getByRole("button", { name: "Switch to light theme" }).click();
  await chooseLanguage(headers, "Русский");
  await expect(homeDocument).toHaveAttribute("data-theme", "light");
  await expect(homeDocument).toHaveAttribute("lang", "ru");
  await expect(home.getByRole("heading", { name: "Недавние", exact: true })).toBeVisible();
  await expect(homeDocument).toHaveAttribute("data-test-original-document", "");
  await expect(page.locator(".landing-home-error")).toHaveCount(0);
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

test("keeps the public canvas controls reachable on a phone viewport", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openDemo(page);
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

test("quick rework keeps the note and focus across language switches and accepts an empty note", async ({ page }, info) => {
  await openDemo(page);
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
  await openDemo(page);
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
  await openDemo(page);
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
