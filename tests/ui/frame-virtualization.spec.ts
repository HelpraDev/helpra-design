import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect, type DesignScenario } from "../e2e/fixture.js";
import { artboardSchema } from "../../src/contracts/project.js";

const frame = (page: Page, id: string) => page.locator(`article.artboard[data-artboard-id="${id}"]`);

async function prepare(design: DesignScenario) {
  // Only the harness's disposable project changes, before its UI opens.
  await writeFile(join(design.projectRoot, "src/virtual-frame.html"),
    '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:16px;font:16px system-ui;background:#fff}</style></head><body><h1 data-design-id="heading">Live frame</h1><script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>');
  for (const [index, name] of ["desktop", "mobile"].entries()) {
    const path = join(design.projectRoot, `canvases/landing/pages/main/artboards/${name}/artboard.json`);
    const descriptor = artboardSchema.parse(JSON.parse(await readFile(path, "utf8")));
    await writeFile(path, JSON.stringify({ ...descriptor, viewport: { width: 400, height: 280 }, position: { x: index * 500, y: 0 }, entrypoint: { kind: "html", path: "src/virtual-frame.html" } }));
  }
}

async function rightDrag(page: Page, from: { x: number; y: number }, dx: number) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(from.x + dx, from.y, { steps: 8 });
  await page.mouse.up({ button: "right" });
  await expect(page.locator(".workspace")).not.toHaveClass(/dragging/);
}

test("frames outside the 160px buffer release their iframe and remount on return", async ({ design, page }) => {
  await prepare(design);
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  const desktop = frame(page, "artboard-landing-desktop");
  const mobile = frame(page, "artboard-landing-mobile");
  for (const item of [desktop, mobile]) await expect(item.locator("iframe")).toHaveCount(1, { timeout: 60_000 });
  await desktop.locator(".frame-title").click();
  await expect(desktop).toHaveClass(/active/);

  const surface = await page.locator(".workspace").boundingBox();
  if (!surface) throw new Error("Expected workspace bounds");
  const start = { x: surface.x + 24, y: surface.y + surface.height - 90 };
  // Pan both frames far beyond the right edge of the workspace plus its buffer.
  for (let step = 0; step < 4; step++) await rightDrag(page, start, Math.min(900, surface.width - 120));

  await expect(mobile).toHaveAttribute("data-preview-status", "dormant");
  await expect(mobile.locator("iframe")).toHaveCount(0);
  await expect(mobile.locator("img")).toHaveCount(0);
  // The placeholder keeps the exact logical viewport under the camera transform.
  await expect(mobile.locator(".artboard-paper")).toHaveCSS("width", "400px");
  await expect(mobile.locator(".artboard-paper")).toHaveCSS("height", "280px");
  // The selected frame is pinned and keeps its live document.
  await expect(desktop.locator("iframe")).toHaveCount(1);
  await expect(desktop).toHaveAttribute("data-preview-status", "live");

  const back = { x: surface.x + surface.width - 100, y: start.y };
  for (let step = 0; step < 4; step++) await rightDrag(page, back, -Math.min(900, surface.width - 120));
  await expect(mobile.locator("iframe")).toHaveCount(1, { timeout: 30_000 });
  await expect(page.frameLocator('article.artboard[data-artboard-id="artboard-landing-mobile"] iframe').locator("h1")).toHaveText("Live frame");
});
