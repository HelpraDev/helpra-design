import { expect, test } from "@playwright/test";

const policy = {
  "default-src": ["'self'"],
  "script-src": ["'self'"],
  "style-src": ["'self'", "'unsafe-inline'"],
  "img-src": ["'self'", "data:"],
  "font-src": ["'self'", "data:"],
  "frame-src": ["'self'"],
  "connect-src": ["'none'"],
  "object-src": ["'none'"],
  "base-uri": ["'none'"],
  "form-action": ["'none'"],
};

for (const path of ["/", "/landing.html", "/preview.html?example=home"]) {
  test(`public document ${path} enforces the offline policy`, async ({ page, baseURL }) => {
    const unexpected: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.origin !== baseURL || url.pathname.startsWith("/api/") || request.method() !== "GET") {
        unexpected.push(request.method() + " " + url.href);
      }
    });
    await page.goto(path);
    await expect(page.locator(".startup-content:not([inert])").first()).toBeAttached();
    const meta = page.locator('meta[http-equiv="Content-Security-Policy"]');
    await expect(meta).toHaveCount(1);
    const content = await meta.getAttribute("content");
    const entries = content?.split(";").map(directive => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      return [name, sources] as const;
    }) ?? [];
    expect(entries).toHaveLength(Object.keys(policy).length);
    expect(Object.fromEntries(entries)).toEqual(policy);
    expect(unexpected).toEqual([]);
  });
}
