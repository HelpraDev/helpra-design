import { expect, type Locator } from "@playwright/test";
import { chooseLanguage } from "../ui/language-dropdown.js";
import { expectCanvasBreadcrumbNavigation } from "../ui/canvas-breadcrumb.js";
import { expectTransparentOpenDsControls } from "../ui/open-design-system-header.js";
import { test, githubUrl, openDemo, clickPreviewControl } from "./sandbox-fixture.js";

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
