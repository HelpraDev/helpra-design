import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import sharp from "sharp";

// Capture the production bundle without starting a service or reaching the network.
const origin = "https://design.helpra.app";
const root = new URL("../dist/site/", import.meta.url);
const output = new URL("../site/artboard-png/", import.meta.url);
const views = [
  { name: "landing", html: "landing.html", ready: ".landing-hero h1" },
  { name: "home", html: "preview.html", ready: ".home-recents h2" },
  { name: "system", html: "preview.html", ready: "[data-overview-document] h2" },
  { name: "sketch", html: "preview.html", ready: ".sandbox-sketch h2" },
];
const requestedView = process.argv[2];
const selectedViews = requestedView ? views.filter(view => view.name === requestedView) : views;
if (!selectedViews.length) throw new Error(`Unknown demo artboard: ${requestedView}`);

async function ready(surface) {
  await surface.locator(".startup-content:not([inert])").first().waitFor({ state: "attached" });
  await surface.locator("body").evaluate(() => document.fonts.ready.then(() => undefined));
}

await mkdir(output, { recursive: true });
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const blockedRequests = [];
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || request.method() !== "GET" || !/^\/[a-zA-Z0-9_/.-]*$/.test(url.pathname) ||
        url.pathname.startsWith("/api/")) {
      blockedRequests.push(request.method() + " " + url.pathname);
      await route.abort();
      return;
    }
    if (url.pathname === "/capture") {
      await route.fulfill({ contentType: "text/html",
        body: '<!doctype html><style>body{margin:0}iframe{border:0;display:block;width:100vw;height:100vh}</style>' });
      return;
    }
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    await route.fulfill({ path: fileURLToPath(new URL("." + path, root)) });
  });
  const page = await context.newPage();
  const captures = new Map();
  for (const lang of ["en", "ru"]) {
    for (const theme of ["dark", "light"]) {
      for (const view of selectedViews) {
        const query = new URLSearchParams({ view: view.name, theme, lang, render: "capture", channel: "capture" });
        await page.goto(origin + "/capture");
        await page.evaluate(src => {
          const frame = document.createElement("iframe");
          frame.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox");
          frame.src = src;
          document.body.append(frame);
        }, `${view.html}?${query}`);
        const frame = page.frameLocator("iframe");
        await frame.locator(view.ready).first().waitFor();
        await ready(frame);
        if (view.name === "landing") await ready(frame.frameLocator(".landing-home"));
        const locale = lang === "ru" ? "-ru" : "";
        captures.set(new URL(`${view.name}-${theme}${locale}.png`, output), await page.screenshot({ animations: "disabled" }));
      }
    }
  }

  if (!requestedView) {
    const social = await context.newPage();
    await social.setViewportSize({ width: 2000, height: 1131 });
    await social.goto(origin);
    await social.getByRole("button", { name: "Explore demo", exact: true }).click();
    const landing = social.locator('article[data-artboard-id="landing"]');
    await landing.frameLocator("iframe").locator(".landing-hero h1").waitFor();
    await ready(landing.frameLocator("iframe").frameLocator(".landing-home"));
    const screenshot = await social.screenshot({ animations: "disabled", scale: "css" });
    captures.set(new URL("../site/og-image.jpg", import.meta.url), await sharp(screenshot).jpeg({ quality: 88 }).toBuffer());
  }
  if (blockedRequests.length) throw new Error("Unexpected capture requests: " + blockedRequests.join(", "));
  for (const [file, bytes] of captures) await writeFile(file, bytes);
} finally {
  await browser.close();
}
