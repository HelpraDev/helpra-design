import { expect, test } from "@playwright/test";

const locales = {
  en: { explore: "Explore demo", home: "Home", recent: "Recent", projects: "Your projects",
    systems: "Design systems", workflow: "How it works", settings: "Settings", profile: "Profile",
    local: "Local", server: "Self-hosted", quickstart: "Quickstart", copy: "Copy", copied: "Copied" },
  ru: { explore: "Перейти к демо", home: "Главная", recent: "Недавние", projects: "Ваши проекты",
    systems: "Дизайн-системы", workflow: "Как это работает", settings: "Настройки", profile: "Профиль",
    local: "Локально", server: "На своём сервере", quickstart: "Быстрый старт", copy: "Копировать", copied: "Скопировано" },
} as const;

for (const theme of ["dark", "light"] as const) {
  for (const language of ["en", "ru"] as const) {
    test(`public screens reuse the live editor in ${theme} ${language}`, async ({ page, context, baseURL }, info) => {
      const copy = locales[language];
      const unexpected: string[] = [];
      context.on("request", request => {
        const url = new URL(request.url());
        if (url.origin !== baseURL || url.pathname.startsWith("/api/") || request.method() !== "GET") {
          unexpected.push(request.method() + " " + url.href);
        }
      });
      page.on("pageerror", error => unexpected.push(error.message));
      await page.addInitScript(({ theme, language }) => {
        if (window.parent !== window) return;
        localStorage.setItem("helpra-design-ui-theme", theme);
        localStorage.setItem("helpra.ui.language", language);
      }, { theme, language });
      const capture = (screen: string) => page.screenshot({ path: info.outputPath(`${screen}-${theme}-${language}.png`), animations: "disabled" });

      await page.goto("/");
      await page.getByRole("button", { name: copy.explore, exact: true }).click();
      const landing = page.locator('article[data-artboard-id="landing"]');
      const preview = landing.frameLocator("iframe").first();
      await expect(preview.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(preview.locator("html")).toHaveAttribute("lang", language);
      await expect(preview.getByRole("navigation").getByRole("link", { name: copy.workflow })).toBeVisible();
      const liveHome = preview.frameLocator(".landing-home");
      await expect(liveHome.getByRole("heading", { name: copy.recent, exact: true })).toBeVisible();
      await expect.poll(() => liveHome.locator("body").evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].some(font => font.family === "Inter" && font.status === "loaded");
      })).toBe(true);
      await expect(liveHome.locator(".recent-card")).toHaveCount(2);
      await expect(liveHome.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(landing).toHaveAttribute("data-preview-status", "live");
      await capture("canvas");

      const header = page.locator(".app-header");
      await header.getByRole("button", { name: copy.home, exact: true }).click();
      await expect(page.getByRole("heading", { name: copy.projects, exact: true })).toBeVisible();
      await expect(page.locator(".recent-card")).toHaveCount(2);
      await expect(page.locator(".home-main")).toHaveCSS("scrollbar-gutter", "stable both-edges");
      const github = page.getByRole("banner").getByRole("link", { name: "GitHub", exact: true });
      await expect(github).toHaveClass(/\bhelpra-icon-button--ghost\b/);
      await expect(github).toHaveAttribute("data-tooltip", language === "ru" ? "Поставить звезду на GitHub" : "Star on GitHub");
      await expect(github).toHaveAttribute("target", "_blank");
      await expect(github).toHaveAttribute("rel", "noopener noreferrer");
      const homeLogo = page.locator(".home-brand-mark");
      const homeLogoBox = await homeLogo.boundingBox();
      expect(homeLogoBox).toBeTruthy();
      await capture("home");

      await page.getByRole("tab", { name: new RegExp(copy.systems, "i") }).click();
      await page.locator(".home-catalog").getByRole("button", { name: /Helpra Design/ }).click();
      await expect(page.getByRole("heading", { name: copy.workflow, exact: true })).toBeVisible();
      await expect(page.locator(".ds-feed")).toHaveCSS("scrollbar-gutter", "stable both-edges");
      await capture("system");

      await page.goBack();
      await page.getByTestId("home-account-trigger").click();
      await page.getByRole("link", { name: copy.settings, exact: true }).click();
      await expect(page.getByRole("heading", { name: copy.profile, exact: true })).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Email" })).toHaveValue("example@helpra.app");
      await expect(page.locator(".account-nav")).toHaveCSS("scrollbar-gutter", "stable");
      const adminLogo = await page.locator(".account-topbar .brand-mark").boundingBox();
      expect(adminLogo?.x).toBe(homeLogoBox?.x);
      expect(adminLogo?.y).toBe(homeLogoBox?.y);
      await expect(page.locator(".account-main")).toHaveCSS("scrollbar-gutter", "stable both-edges");
      await capture("admin");

      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.goto(`/landing.html?theme=${theme}&lang=${language}`);
      await expect(page.frameLocator(".landing-home").getByRole("heading", { name: copy.recent })).toBeVisible();
      await capture("landing");
      const landingHeader = page.locator(".landing-header");
      const headerLine = () => landingHeader.evaluate(node => getComputedStyle(node, "::after").opacity);
      await expect.poll(headerLine).toBe("0");
      await landingHeader.getByRole("link", { name: copy.quickstart }).click();
      await expect(page.locator(".site-scroll")).toHaveAttribute("data-content-above", "");
      await expect.poll(headerLine).toBe("1");
      const tabs = page.getByRole("tablist");
      await expect(page.locator(".site-scroll")).toHaveCSS("scrollbar-gutter", "stable both-edges");
      await capture("quickstart");
      await tabs.getByRole("tab", { name: copy.server }).click();
      await expect(tabs.getByRole("tab", { name: copy.server })).toHaveAttribute("aria-selected", "true");
      await expect.poll(() => tabs.locator(".sliding-pill").evaluate(pill => pill.getAnimations().length)).toBe(0);
      await capture("quickstart-server");
      await page.keyboard.press("ArrowLeft");
      await expect(tabs.getByRole("tab", { name: copy.local })).toHaveAttribute("aria-selected", "true");
      await page.getByRole("button", { name: copy.copy, exact: true }).click();
      await expect(page.getByRole("button", { name: copy.copied, exact: true })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("npx @helpra/design");
      expect(unexpected).toEqual([]);
    });
  }
}

test("keeps the public Admin header and navigation in place on a phone", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/?view=home&settings=roles");
  const header = page.locator(".account-topbar");
  const main = page.locator(".account-main");
  await expect(page.getByRole("heading", { name: "Roles & Permissions", level: 1 })).toBeVisible();
  await expect(main).toHaveCSS("scrollbar-gutter", "stable both-edges");
  const position = await header.boundingBox();
  await main.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(main).toHaveAttribute("data-content-above", "");
  await expect.poll(() => header.evaluate(element => getComputedStyle(element, "::after").opacity)).toBe("1");
  expect(await header.boundingBox()).toEqual(position);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.screenshot({ path: info.outputPath("admin-mobile-scroll.png"), animations: "disabled" });
});
