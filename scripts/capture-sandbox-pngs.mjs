import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

// Capture only the built public demo. Run after npm run build:site.
const origin = "http://127.0.0.1:4177";
const root = new URL("../dist/site/", import.meta.url);
const output = new URL("../site/artboard-png/", import.meta.url);
const views = [
  { name: "landing", html: "landing.html", heading: "How it works" },
  { name: "home", html: "preview.html", heading: "Recent" },
  { name: "system", html: "preview.html", heading: "How it works" },
  { name: "sketch", html: "preview.html", heading: "Comment on drawing" },
];
const requestedView = process.argv[2];
const selectedViews = requestedView ? views.filter(view => view.name === requestedView) : views;
if (!selectedViews.length) throw new Error(`Unknown demo artboard: ${requestedView}`);
await mkdir(output, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || url.pathname.startsWith("/api/")) {
      throw new Error(`Unexpected demo request: ${url.pathname}`);
    }
    if (url.pathname === "/capture") {
      await route.fulfill({ contentType: "text/html", body: "<!doctype html><style>body{margin:0}iframe{border:0;display:block;width:100vw;height:100vh}</style>" });
      return;
    }
    await route.fulfill({ path: fileURLToPath(new URL("." + url.pathname, root)) });
  });
  for (const theme of ["dark", "light"]) {
    for (const view of selectedViews) {
      await page.goto(origin + "/capture");
      await page.evaluate(src => {
        const frame = document.createElement("iframe");
        frame.src = src;
        document.body.append(frame);
      }, `${view.html}?view=${view.name}&theme=${theme}&render=capture&channel=capture`);
      const frame = page.frameLocator("iframe");
      await frame.getByText(view.heading, { exact: true }).first().waitFor();
      await frame.locator("body").evaluate(async () => { await document.fonts.ready; });
      let text = await frame.locator("body").innerText();
      // The Home preview is the only public capture with this mock IDE card.
      if (view.name === "home") text = text.replace(/^Helpra[ ]Works$/m, "");
      if (/helpra[ _.\x2d]+works\b|git\.helpra\.ru/i.test(text)) throw new Error("Private branding in demo capture");
      await page.screenshot({ path: fileURLToPath(new URL(`${view.name}-${theme}.png`, output)), animations: "disabled" });
    }
  }
} finally {
  await browser.close();
}
