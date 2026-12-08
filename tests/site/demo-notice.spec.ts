import { expect, test } from "@playwright/test";
import { captureErrors, gate } from "../e2e/startup-splash-helpers.js";
import { chooseLanguage } from "../ui/language-dropdown.js";

const dismissalKey = "helpra_design_demo_notice_dismissed";
const englishTitle = "This is an interactive demo, not the full app";

test("uses the shared breathing splash while opening the public canvas", async ({ page }) => {
  const landing = gate();
  await page.route("**/landing.html?**", async route => { await landing.pending; await route.continue(); });
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const splash = page.locator(".startup-splash");
    await expect(splash).toBeVisible();
    await expect(splash.locator(".startup-splash-brand")).toHaveCSS("animation-name", "startup-splash-breathe");
    await expect(page.getByRole("dialog", { name: englishTitle })).toBeHidden();
    landing.release();
    await expect(page.getByRole("dialog", { name: englishTitle })).toBeVisible();
    await expect(splash).toBeHidden();
  } finally {
    landing.release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("holds the startup splash until the embedded Home has rendered", async ({ page }) => {
  const home = gate();
  const requested = gate();
  await page.route("**/sandbox.js", async route => {
    if (route.request().frame().url() !== "about:srcdoc") return route.continue();
    requested.release();
    await home.pending;
    await route.continue();
  });
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await requested.pending;
    const landing = page.locator('article[data-artboard-id="landing"]').frameLocator("iframe");
    await expect(landing.locator(".landing-hero h1")).toBeAttached();
    const splash = page.locator(".startup-splash");
    const notice = page.getByRole("dialog", { name: englishTitle });
    await expect(splash).toBeVisible();
    // A message from a window other than the nested Home must keep the splash up.
    await landing.locator("html").evaluate(() => window.postMessage("helpra:sandbox-landing-home-rendered", "*"));
    await expect(splash.waitFor({ state: "hidden", timeout: 3200 })).rejects.toThrow(/Timeout/);
    await expect(notice).toBeHidden();
    await expect(page.locator(".startup-content")).toHaveAttribute("inert", "");

    home.release();
    const recent = landing.frameLocator(".landing-home").getByRole("heading", { name: "Recent", exact: true });
    await expect(recent).toBeVisible();
    await expect(splash).toBeHidden();
    await expect(notice).toBeVisible();
    await expect(page.locator(".startup-content")).not.toHaveAttribute("inert");
  } finally {
    home.release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("replaces an unavailable embedded Home after the startup deadline", async ({ page }) => {
  await page.clock.install();
  await page.route(url => url.pathname === "/preview.html" && url.searchParams.get("example") === "home",
    route => route.abort());
  await page.goto("/landing.html");
  await expect(page.locator(".landing-home")).toBeAttached();
  await page.clock.runFor(12_500);
  await expect(page.locator(".startup-splash")).toBeHidden();
  await expect(page.getByRole("heading", { name: "Preview unavailable" })).toBeVisible();
  await expect(page.locator("iframe.landing-home")).toHaveCount(0);
});

test("paints the saved theme before the demo bundle and follows theme changes", async ({ page }) => {
  const errors = captureErrors(page);
  const bundle = gate();
  await page.addInitScript(() => {
    if (window === window.top && !localStorage.getItem("helpra-design-ui-theme")) {
      localStorage.setItem("helpra-design-ui-theme", "light");
    }
  });
  await page.route(/\/sandbox\.(css|js)$/, async route => { await bundle.pending; await route.continue(); });
  try {
    await page.goto("/", { waitUntil: "commit" });
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-theme", "light");
    await expect(html).toHaveCSS("background-color", "rgb(232, 227, 218)");
    await expect(page.locator("#root")).toBeEmpty();
    bundle.release();
    await page.getByRole("button", { name: "Explore demo", exact: true }).click();
    await page.getByRole("button", { name: "Switch to dark theme" }).click();
    await expect(html).toHaveCSS("background-color", "rgb(29, 29, 29)");
    await page.getByRole("button", { name: "Switch to light theme" }).click();
    await expect(html).toHaveCSS("background-color", "rgb(232, 227, 218)");
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    bundle.release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("shows the English notice, copies the setup command, and remembers dismissal in this tab", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const notice = page.getByRole("dialog", { name: englishTitle });
  await expect(notice).toBeVisible();
  await expect(notice).toHaveCSS("background-color", "rgb(42, 42, 42)");
  await expect(notice.getByText("Interactive Landing", { exact: true })).toBeVisible();
  await expect(notice).toHaveAccessibleDescription(/Changes aren't saved to a server and MCP agents aren't connected here\./);
  await expect(notice.getByText("npx @helpra/design", { exact: true })).toBeVisible();
  const github = notice.getByRole("link", { name: "GitHub" });
  await expect(github).toHaveAttribute("href", "https://github.com/HelpraDev/helpra-design");
  await expect(github).toHaveAttribute("target", "_blank");
  await expect(github).toHaveAttribute("rel", "noopener noreferrer");
  await expect(notice.locator("[title]")).toHaveCount(0);
  await notice.screenshot({ path: info.outputPath("notice-dark-en.png") });

  await notice.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(notice.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("npx @helpra/design");
  await expect(notice.getByRole("button", { name: "Copy", exact: true })).toBeVisible();

  await notice.getByRole("button", { name: "Explore demo" }).click();
  await expect(notice).toBeHidden();
  expect(await page.evaluate(key => sessionStorage.getItem(key), dismissalKey)).toBe("1");
  await page.reload();
  await expect(page.locator(".workspace")).toBeVisible();
  await expect(notice).toBeHidden();

  const newTab = await context.newPage();
  await newTab.goto("/");
  await expect(newTab.getByRole("dialog", { name: englishTitle })).toBeVisible();
});

test("uses the saved Russian and light preferences and fits a 360px viewport", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await expect(page.getByRole("dialog", { name: englishTitle })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: englishTitle })).toBeHidden();
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await chooseLanguage(page, "Русский");

  const phone = await context.newPage();
  await phone.setViewportSize({ width: 360, height: 640 });
  await phone.goto("/");
  const notice = phone.getByRole("dialog", { name: "Это интерактивный лендинг, а не само приложение" });
  await expect(notice).toBeVisible();
  await expect(notice.getByText("Интерактивный лендинг", { exact: true })).toBeVisible();
  await expect(notice).toHaveAccessibleDescription(/Изменения не сохраняются на сервер, а MCP-агенты здесь не подключены\./);
  await expect(notice).toHaveCSS("background-color", "rgb(252, 251, 249)");
  const explore = notice.getByRole("button", { name: "Перейти к демо" });
  await expect(explore).toHaveCSS("background-color", "rgb(191, 121, 88)");
  await expect(explore).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(explore).toBeInViewport({ ratio: 1 });
  expect(await notice.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(360);
  await phone.screenshot({ path: info.outputPath("notice-light-ru-360.png") });
  await notice.getByRole("button", { name: "Копировать" }).click();
  await expect(notice.getByRole("button", { name: "Скопировано" })).toBeVisible();
  await notice.getByRole("button", { name: "Закрыть" }).click();
  await expect(notice).toBeHidden();
  expect(await phone.evaluate(key => sessionStorage.getItem(key), dismissalKey)).toBe("1");
});

for (const method of ["Escape", "backdrop"]) {
  test(`dismisses and remembers the notice via ${method}`, async ({ page }) => {
    await page.goto("/");
    const notice = page.getByRole("dialog", { name: englishTitle });
    await expect(notice).toBeVisible();
    if (method === "Escape") await page.keyboard.press("Escape");
    else await page.mouse.click(4, 4);
    await expect(notice).toBeHidden();
    expect(await page.evaluate(key => sessionStorage.getItem(key), dismissalKey)).toBe("1");
  });
}
