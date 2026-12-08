import { expect, test, type Locator } from "@playwright/test";
import sharp from "sharp";
import { captureReview } from "../ui/review-screenshots.js";

test.use({ viewport: { width: 1440, height: 960 }, reducedMotion: "reduce" });

const labels = {
  en: { explore: "Explore demo", review: "Review", theme: ["Switch to light theme", "Switch to dark theme"] },
  ru: { explore: "Перейти к демо", review: "На одобрение", theme: ["Переключить на светлую тему", "Переключить на тёмную тему"] },
} as const;
const canvases = {
  dark: { background: "rgb(29, 29, 29)", actions: "rgb(42, 42, 42)", line: "color(srgb 0.905882 0.894118 0.870588 / 0.14)" },
  light: { background: "rgb(232, 227, 218)", actions: "rgb(252, 251, 249)", line: "color(srgb 0.690196 0.670588 0.643137 / 0.48)" },
};

function hairline(header: Locator) {
  return header.evaluate(element => {
    const { backgroundColor, content, height, opacity } = getComputedStyle(element, "::after");
    return { backgroundColor, content, height, opacity };
  });
}

for (const theme of ["dark", "light"] as const) {
  for (const language of ["en", "ru"] as const) {
    test(`Canvas uses the shared header chrome in ${theme} and ${language}`, async ({ page }, info) => {
      const copy = labels[language];
      const colors = canvases[theme];
      await page.addInitScript(({ theme, language }) => {
        if (window.parent !== window) return;
        localStorage.setItem("helpra-design-ui-theme", theme);
        localStorage.setItem("helpra.ui.language", language);
      }, { theme, language });
      await page.goto("/?workingCopyId=public-sandbox&canvasId=product&artboardId=landing");
      await page.getByRole("button", { name: copy.explore, exact: true }).click();
      const header = page.locator(".canvas-view > .app-header");
      await expect(header).toHaveCSS("background-color", colors.background);
      await expect(header).toHaveCSS("box-shadow", "none");
      await expect(header.locator(".project-name-label, .project-name-button")).toHaveText("Helpra Design");
      await expect(header.locator(".language-trigger")).toHaveText(language.toUpperCase());
      await expect(header.getByRole("button", { name: copy.theme[theme === "dark" ? 0 : 1], exact: true })).toBeVisible();
      await expect(header.getByTestId("header-approvals-count")).toHaveText("4");
      const review = header.getByRole("button", { name: copy.review, exact: true });
      await expect(review).toHaveCSS("background-color", colors.actions);
      await expect(header.locator(".header-comment-control .header-split-arrow")).toHaveCSS("border-left-width", "1px");
      await expect(header.locator(".header-comment-control")).toHaveCSS("background-color", colors.actions);
      const github = header.getByRole("link", { name: "GitHub" });
      await expect(github).toHaveCSS("background-color", colors.actions);
      await expect(github).toHaveCSS("color", await review.evaluate(node => getComputedStyle(node).color));
      await page.mouse.move(0, 200);

      const controls = header.locator(".brand-home, .project-switch, .project-name-label, .project-menu-toggle, .home-lang-switch, .language-trigger");
      await expect(controls).toHaveCount(6);
      for (const control of await controls.all()) {
        await expect(control).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(control).toHaveCSS("background-image", "none");
        await expect(control).toHaveCSS("border-top-width", "0px");
        await expect(control).toHaveCSS("border-left-width", "0px");
        await expect(control).toHaveCSS("box-shadow", "none");
      }

      const line = { backgroundColor: colors.line, content: '""', height: "1px", opacity: "1" };
      expect(await hairline(header)).toEqual(line);
      const crop = await captureReview(header, info, `sandbox-header-${theme}-${language}.png`);
      const image = sharp(crop);
      const { width, height } = await image.metadata();
      expect(width).toBe(1440);
      const pixels = await image.extract({ left: Math.floor(width / 2), top: height - 2, width: 1, height: 2 }).removeAlpha().raw().toBuffer();
      expect(pixels.subarray(0, 3)).not.toEqual(pixels.subarray(3, 6));

      await page.getByTestId("tool-pencil").click();
      await expect(page.getByTestId("pencil-controls")).toBeVisible();
      expect(await hairline(header)).toEqual(line);
    });
  }
}
