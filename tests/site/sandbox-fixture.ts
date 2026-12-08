import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { commentTargetPoint } from "../ui/comment-target.js";

export const homePreviewSubtitle = "Studio Demo";
export const githubUrl = "https://github.com/HelpraDev/helpra-design";

export async function openDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Explore demo" }).click();
}

export async function pressCanvasShortcut(page: Page, key: string) {
  await expect(page.locator(':popover-open:not([role="tooltip"])')).toHaveCount(0);
  await page.keyboard.press(key);
}

export function clickPreviewControl(page: Page) {
  return async (control: Locator) => {
    await expect(control).toBeVisible();
    const point = await commentTargetPoint(control);
    await page.mouse.click(point.x, point.y);
  };
}

export async function expectGitHubLink(link: Locator) {
  await expect(link).toHaveAttribute("href", githubUrl);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
}

export const canvasCommentField = { radius: "15px", height: "72px" };

export async function expectGrowingComment(field: Locator, background: string, { radius, height } = { radius: "8px", height: "80px" }) {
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

export const test = base.extend<{ staticOnly: void }>({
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
