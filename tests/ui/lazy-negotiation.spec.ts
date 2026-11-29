import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Route } from "@playwright/test";
import { test, expect, type DesignScenario } from "../e2e/fixture.js";
import { artboardSchema } from "../../src/contracts/project.js";

interface Logged { type: string; payload: { requestId?: string } | null }
type PreviewSpyWindow = Window & { previewCommands?: Logged[] };
const sdkScript = /<script data-helpra-sdk>[\s\S]*?<\/script>/;
const frameSelector = 'article.artboard[data-artboard-id="artboard-landing-desktop"]';

async function prepare(design: DesignScenario) {
  // Only the harness's disposable project changes, before its UI opens.
  await writeFile(join(design.projectRoot, "src/negotiation.html"),
    '<!doctype html><html><head><meta charset="utf-8"></head><body><h1 data-design-id="heading">Negotiated frame</h1><script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>');
  const path = join(design.projectRoot, "canvases/landing/pages/main/artboards/desktop/artboard.json");
  const descriptor = artboardSchema.parse(JSON.parse(await readFile(path, "utf8")));
  await writeFile(path, JSON.stringify({ ...descriptor, viewport: { width: 400, height: 280 }, entrypoint: { kind: "html", path: "src/negotiation.html" } }));
}

/**
 * Stands in for a negotiating SDK: the first head script announces inspection-ready at once,
 * logs editor commands across reloads and answers the lazy-tree opt-in and correlated queries.
 */
function fakeSdk(html: string, controlOrigin: string): string {
  const sdk = html.match(sdkScript)?.[0];
  const renderId = sdk?.match(/"renderId":"([^"]+)"/)?.[1];
  const channelId = sdk?.match(/"channelId":"([^"]+)"/)?.[1];
  if (!renderId || !channelId) throw new Error("The generated preview SDK has no bridge identity");
  const script = `<script>(() => {
    const env = { protocol: "helpra-design-preview", version: 1, channelId: ${JSON.stringify(channelId)}, renderId: ${JSON.stringify(renderId)} };
    const post = (type, payload) => parent.postMessage({ ...env, type, payload }, ${JSON.stringify(controlOrigin)});
    let generation = 0;
    // Same-origin frames share sessionStorage; each render keeps its own log.
    const key = "fake-sdk-log:" + env.renderId;
    document.documentElement.dataset.fakeLog = key;
    addEventListener("message", (event) => {
      const data = event.data;
      if (!data || data.protocol !== env.protocol || event.source !== parent) return;
      const log = JSON.parse(sessionStorage.getItem(key) || "[]");
      log.push({ type: data.type, payload: data.payload });
      sessionStorage.setItem(key, JSON.stringify(log));
      if (data.type === "enable-lazy-tree") {
        post("lazy-tree-enabled", { requestId: data.payload.requestId, generation });
        generation++;
        post("tree-dirty", { generation, reason: "mutation" });
        generation++;
        post("tree-dirty", { generation, reason: "resize" });
      }
      if (data.type === "query-tree" && data.payload.requestId)
        post("tree", { nodes: [{ id: "dom-1", tag: "h1", text: "Negotiated frame", rect: { x: 0, y: 0, width: 10, height: 10 }, tokens: [], mapping: "unknown" }],
          reply: { requestId: data.payload.requestId, generation, truncated: false } });
    });
    post("inspection-ready", { generation });
    addEventListener("DOMContentLoaded", () => post("ready", { scenario: "default", complete: true }), { once: true });
  })();</script>`;
  return html.replace(sdkScript, () => script);
}

async function commands(page: Page): Promise<Logged[]> {
  const body = page.frameLocator(`${frameSelector} iframe`).locator("body");
  return body.evaluate(() => JSON.parse(sessionStorage.getItem(document.documentElement.dataset.fakeLog ?? "") || "[]"));
}
const correlatedQueries = (log: Logged[]) => log.filter((item) => item.type === "query-tree" && item.payload?.requestId);

async function openSelectedPreview(page: Page, design: DesignScenario) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  const frame = page.locator(frameSelector);
  await expect(frame.locator("iframe")).toHaveCount(1, { timeout: 60_000 });
  await frame.locator(".frame-title").click();
  await expect(frame).toHaveClass(/active/);
  await expect(frame.locator(".preview-loading")).toHaveCount(0);
}

async function spyOnPreviewCommands(page: Page, { controlOrigin, previewOrigin }: DesignScenario) {
  await page.addInitScript(({ controlOrigin, previewOrigin }) => {
    if (location.origin !== previewOrigin) return;
    const preview: PreviewSpyWindow = window;
    const commands: Logged[] = [];
    preview.previewCommands = commands;
    addEventListener("message", (event) => {
      if (event.source !== parent || event.origin !== controlOrigin ||
        event.data?.protocol !== "helpra-design-preview") return;
      commands.push({ type: event.data.type, payload: event.data.payload });
    });
  }, { controlOrigin, previewOrigin });
  return () => page.frameLocator(`${frameSelector} iframe`).locator("body").evaluate(() => {
    const preview: PreviewSpyWindow = window;
    if (!preview.previewCommands) throw new Error("The preview message spy did not initialize");
    return preview.previewCommands;
  });
}

test("an immediate announcement is negotiated, re-negotiated on reload, and walks no tree until the inspector opens", async ({ design, page }) => {
  await prepare(design);
  await page.route((url) => url.origin === design.previewOrigin, async (route: Route) => {
    const response = await route.fetch();
    const type = response.headers()["content-type"] ?? "";
    if (!type.includes("text/html")) return route.fulfill({ response });
    return route.fulfill({ response, body: fakeSdk(await response.text(), design.controlOrigin) });
  });
  await openSelectedPreview(page, design);

  // The announcement posted before any other script still reached the editor's listener.
  await expect.poll(async () => (await commands(page)).filter((item) => item.type === "enable-lazy-tree").length).toBe(1);
  // Two invalidations arrive with the inspector closed: the selected frame walks no tree.
  await page.waitForTimeout(500);
  expect(correlatedQueries(await commands(page))).toHaveLength(0);

  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect.poll(async () => correlatedQueries(await commands(page)).length).toBe(1);

  // Select a DOM node before reload; re-announcement must drop the prior document's selection.
  await page.getByRole("button", { name: /Дерево DOM/ }).click();
  await page.getByRole("treeitem", { name: /Negotiated frame/ }).click();
  await page.locator(".subtabs").getByRole("button", { name: "Свойства", exact: true }).click();
  await expect(page.locator(".selection-title")).toContainText("h1");

  // A reload is a fresh document: it announces again, drops prior selection, and receives a new opt-in.
  const before = (await commands(page)).filter((item) => item.type === "enable-lazy-tree");
  await page.frameLocator(`${frameSelector} iframe`).locator("body").evaluate(() => location.reload());
  await expect.poll(async () => (await commands(page)).filter((item) => item.type === "enable-lazy-tree").length).toBe(2);
  const enables = (await commands(page)).filter((item) => item.type === "enable-lazy-tree");
  expect(enables[1]?.payload?.requestId).not.toBe(before[0]?.payload?.requestId);
  await expect(page.locator(".selection-title")).toHaveCount(0);
  // The open inspector consumes the new document's tree after its acknowledgment.
  await expect.poll(async () => correlatedQueries(await commands(page)).length).toBe(2);
});

test("legacy frame selection performs no empty query-tree walk until the inspector opens", async ({ design, page }) => {
  await prepare(design);
  const observedCommands = await spyOnPreviewCommands(page, design);
  // Hide the capability message at the editor boundary. The SDK still serves legacy tree pushes and queries.
  await page.addInitScript((previewOrigin) => {
    if (window !== window.top) return;
    addEventListener("message", (event) => {
      if (event.origin === previewOrigin && event.data?.protocol === "helpra-design-preview" &&
        event.data.type === "inspection-ready") event.stopImmediatePropagation();
    }, { capture: true });
  }, design.previewOrigin);

  await openSelectedPreview(page, design);
  const initial = await observedCommands();
  expect(initial.filter((item) => item.type === "enable-lazy-tree")).toHaveLength(0);
  expect(initial.filter((item) => item.type === "query-tree")).toHaveLength(0);
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect.poll(observedCommands).toContainEqual({ type: "query-tree", payload: {} });

  // Select a DOM node in legacy mode, then reload legacy -> legacy: old selection must clear.
  await page.getByRole("button", { name: /Дерево DOM/ }).click();
  await page.getByRole("treeitem", { name: /heading/ }).click();
  await page.locator(".subtabs").getByRole("button", { name: "Свойства", exact: true }).click();
  await expect(page.locator(".selection-title")).toContainText("h1");
  await page.frameLocator(`${frameSelector} iframe`).locator("body").evaluate(() => location.reload());
  await expect(page.locator(".selection-title")).toHaveCount(0);
});

test("the real HTML SDK negotiates once and queries the tree only when the inspector opens", async ({ design, page }) => {
  await prepare(design);
  const observedCommands = await spyOnPreviewCommands(page, design);
  await openSelectedPreview(page, design);
  const frame = page.frameLocator(`${frameSelector} iframe`);
  await expect(frame.locator("script[data-helpra-sdk]")).toHaveCount(1);
  await expect.poll(async () => (await observedCommands()).filter((item) => item.type === "enable-lazy-tree").length).toBe(1);
  expect((await observedCommands()).filter((item) => item.type === "query-tree")).toHaveLength(0);

  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect.poll(async () => correlatedQueries(await observedCommands()).length).toBeGreaterThan(0);
  await page.getByRole("button", { name: /Дерево DOM/ }).click();
  await expect(page.getByRole("treeitem", { name: "h1 heading", exact: true })).toBeVisible();
  expect((await observedCommands()).filter((item) => item.type === "enable-lazy-tree")).toHaveLength(1);
});
