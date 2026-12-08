import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { z } from "zod";
import { commentsSchema, threadSchema } from "../e2e/comments.js";
import { test, expect, type DesignScenario } from "../e2e/fixture.js";
import { artboardSchema } from "../../src/contracts/project.js";

const ids = ["artboard-landing-desktop", "artboard-landing-mobile"] as const;
const frameSelector = (id: string) => `article.artboard[data-artboard-id="${id}"]`;
const artboard = (page: Page, id: string) => page.locator(frameSelector(id));
const preview = (page: Page, id: string) => page.frameLocator(`${frameSelector(id)} iframe`);

async function prepare(design: DesignScenario) {
  // Only the existing harness's disposable project is changed, before its UI opens.
  const style = "body{margin:0;padding:16px;min-height:800px;font:16px system-ui;background:#fff;color:#17212b}h1{font-size:22px;margin:0 0 12px}button{font:inherit;padding:10px}svg{vertical-align:middle;margin-right:8px}";
  const svg = '<svg data-design-id="vector" width="24" height="24" viewBox="0 0 24 24"><path d="M3 12h18M12 3v18" stroke="currentColor" stroke-width="1.5"/></svg>';
  await writeFile(join(design.projectRoot, "src/live-canvas.html"), `<!doctype html><html><head><meta charset="utf-8"><style>${style}</style></head><body><h1 data-design-id="html-heading">HTML live frame</h1>${svg}<button data-design-id="html-action" onclick="document.querySelector('#notice').textContent='HTML action preserved'">HTML action</button><p id="notice" aria-live="polite">Ready</p><script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>`);
  await writeFile(join(design.projectRoot, "src/live-canvas.tsx"), `import React,{useState,useEffect} from 'react'; export default function LiveCanvas(){useEffect(()=>{Object.assign(window,{__HELPRA_SCENARIO_READY__:true})},[]);const [notice,setNotice]=useState('Ready');return <><style>{${JSON.stringify(style)}}</style><h1 data-design-id="react-heading">React live frame</h1><svg data-design-id="vector" width="24" height="24" viewBox="0 0 24 24"><path d="M3 12h18M12 3v18" stroke="currentColor" strokeWidth="1.5"/></svg><button data-design-id="react-action" onClick={()=>setNotice('React action preserved')}>React action</button><p id="notice" aria-live="polite">{notice}</p></>}`);
  for (const [index, name] of ["desktop", "mobile"].entries()) {
    const path = join(design.projectRoot, `canvases/landing/pages/main/artboards/${name}/artboard.json`);
    const descriptor = artboardSchema.parse(JSON.parse(await readFile(path, "utf8")));
    await writeFile(path, JSON.stringify({ ...descriptor, viewport: { width: 400, height: 280 }, position: { x: index * 500, y: 0 }, entrypoint: index === 0 ? { kind: "html", path: "src/live-canvas.html" } : { kind: "react", path: "src/live-canvas.tsx", exportName: "default" } }));
  }
}

async function open(page: Page, design: DesignScenario) {
  await prepare(design);
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await fit(page, "Весь холст");
  for (const id of ids) {
    await expect(artboard(page, id).locator("iframe")).toHaveCount(1, { timeout: 60_000 });
    await expect(preview(page, id).locator("h1")).toBeVisible();
    await expect(artboard(page, id).locator(".preview-loading")).toHaveCount(0);
  }
}

async function camera(page: Page) {
  return page.locator(".canvas-space").evaluate((element) => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
}

async function visiblePoint(page: Page, target: Locator) {
  const surface = await page.locator(".workspace").boundingBox();
  const bounds = await target.boundingBox();
  if (!surface || !bounds) throw new Error("Expected visible workspace and drag target");
  const left = Math.max(surface.x + 12, bounds.x + 12);
  const top = Math.max(surface.y + 12, bounds.y + 12);
  const right = Math.min(surface.x + surface.width - 90, bounds.x + bounds.width - 12);
  const bottom = Math.min(surface.y + surface.height - 70, bounds.y + bounds.height - 12);
  expect(right).toBeGreaterThan(left);
  expect(bottom).toBeGreaterThan(top);
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

async function drag(page: Page, point: { x: number; y: number }, dx = 53, dy = 31) {
  const before = await camera(page);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(point.x + dx, point.y + dy, { steps: 5 });
  await page.mouse.up({ button: "right" });
  await expect.poll(async () => (await camera(page)).x).toBeCloseTo(before.x + dx, 1);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y + dy, 1);
  expect((await camera(page)).zoom).toBeCloseTo(before.zoom, 6);
  const released = await camera(page);
  await page.mouse.move(point.x + dx + 12, point.y + dy + 9);
  expect(await camera(page)).toEqual(released);
  await expect(page.locator(".workspace")).not.toHaveClass(/dragging/);
  return { before, after: released, delta: { x: dx, y: dy } };
}

async function wheelZoom(page: Page, point: { x: number; y: number }, key: "Control" | "Meta" = "Control") {
  const before = await camera(page);
  const childScroll = await preview(page, ids[0]).locator("body").evaluate(() => window.scrollY);
  const bounds = await page.locator(".workspace").boundingBox();
  if (!bounds) throw new Error("Expected workspace for wheel anchor");
  const logical = { x: (point.x - bounds.x - before.x) / before.zoom, y: (point.y - bounds.y - before.y) / before.zoom };
  const delta = before.zoom >= 7 ? 90 : -90;
  await page.mouse.move(point.x, point.y);
  await page.keyboard.down(key);
  try {
    await page.mouse.wheel(0, delta);
    if (delta > 0) await expect.poll(async () => (await camera(page)).zoom).toBeLessThan(before.zoom);
    else await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(before.zoom);
    const after = await camera(page);
    expect(await preview(page, ids[0]).locator("body").evaluate(() => window.scrollY)).toBe(childScroll);
    const anchorError = { x: after.x + logical.x * after.zoom - (point.x - bounds.x), y: after.y + logical.y * after.zoom - (point.y - bounds.y) };
    expect(Math.abs(anchorError.x)).toBeLessThan(1.5);
    expect(Math.abs(anchorError.y)).toBeLessThan(1.5);
    await page.mouse.wheel(0, -delta);
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(before.zoom, 6);
    expect((await camera(page)).x).toBeCloseTo(before.x, 1);
    expect((await camera(page)).y).toBeCloseTo(before.y, 1);
    return { before, after, anchorError };
  } finally {
    await page.keyboard.up(key);
  }
}

async function ordinaryWheel(page: Page, origin: "background" | "iframe", interactive = false) {
  const frame = preview(page, ids[0]);
  const scrollBefore = await frame.locator("body").evaluate(() => window.scrollY);
  const selectedId = await page.locator("article.artboard.active").getAttribute("data-artboard-id");
  const point = origin === "background" ? await background(page) : await visiblePoint(page, artboard(page, ids[0]).locator("iframe"));
  const before = await camera(page);
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(0, 70);
  if (interactive) await expect.poll(() => frame.locator("body").evaluate(() => window.scrollY)).toBeGreaterThan(scrollBefore);
  else await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y - 70, 1);
  expect((await camera(page)).zoom).toBeCloseTo(before.zoom, 6);
  const after = await camera(page);
  if (interactive) expect(after).toEqual(before);
  const scrollAfter = await frame.locator("body").evaluate(() => window.scrollY);
  if (!interactive) expect(scrollAfter).toBe(scrollBefore);
  expect(await page.locator("article.artboard.active").getAttribute("data-artboard-id")).toBe(selectedId);
  if (origin === "iframe") {
    const next = await visiblePoint(page, artboard(page, ids[0]).locator("iframe"));
    await page.mouse.move(next.x, next.y);
  }
  await page.mouse.wheel(0, -70);
  if (interactive) await expect.poll(() => frame.locator("body").evaluate(() => window.scrollY)).toBeCloseTo(scrollBefore, 1);
  else await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y, 1);
  expect((await camera(page)).zoom).toBeCloseTo(before.zoom, 6);
  expect(await page.locator("article.artboard.active").getAttribute("data-artboard-id")).toBe(selectedId);
  return { before, after, scrollBefore, scrollAfter };
}

async function background(page: Page) {
  const bounds = await page.locator(".workspace").boundingBox();
  if (!bounds) throw new Error("Workspace missing");
  const point = { x: bounds.x + 5, y: bounds.y + 5 };
  for (let attempt = 0; attempt < 14; attempt++) {
    const isBackground = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest(".workspace") !== null && !document.elementFromPoint(x, y)?.closest("article.artboard"), point);
    if (isBackground) return point;
    // At800% a frame may fill the viewport. Expose a real canvas edge with normal drags.
    await drag(page, await visiblePoint(page, page.locator("article.artboard.active iframe")), Math.min(220, bounds.width / 3), 0);
  }
  throw new Error("Could not expose a canvas background point");
}

async function zoomMenu(page: Page) {
  if (!await page.getByRole("button", { name: "Увеличить масштаб", exact: true }).isVisible())
    await page.getByRole("button", { name: "Масштаб", exact: true }).click();
}

async function fit(page: Page, name: "Весь холст" | "Уместить макет") {
  await zoomMenu(page);
  await page.getByRole("button", { name, exact: true }).click();
}

async function zoomToMaximum(page: Page) {
  await zoomMenu(page);
  for (let index = 0; index < 20 && (await camera(page)).zoom < 8; index++) {
    await page.getByRole("button", { name: "Увеличить масштаб", exact: true }).click();
  }
  await expect(page.locator(".zoom-control>span").first()).toHaveText("800%");
  expect((await camera(page)).zoom).toBe(8);
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
}

async function expectPopupClearance(popup: Locator) {
  const measure = () => popup.evaluate((element) => {
    const controls = document.querySelector(".zoom-control");
    const tools = document.querySelector('[role="toolbar"][aria-label="Инструменты редактора"]');
    if (!controls || !tools) throw new Error("Expected fixed canvas controls and tools");
    const box = element.getBoundingClientRect();
    const top = controls.getBoundingClientRect();
    const bottom = tools.getBoundingClientRect();
    return {
      popupBounds: { x: box.x, y: box.y, width: box.width, height: box.height },
      topControlsBounds: { x: top.x, y: top.y, width: top.width, height: top.height },
      toolsBounds: { x: bottom.x, y: bottom.y, width: bottom.width, height: bottom.height },
      topClearance: box.top - top.bottom,
      bottomClearance: bottom.top - box.bottom,
    };
  });
  await expect.poll(async () => (await measure()).topClearance).toBeGreaterThanOrEqual(8);
  await expect.poll(async () => (await measure()).bottomClearance).toBeGreaterThanOrEqual(8);
  return measure();
}

async function evidence(page: Page, outputDir: string, name: string, detail: unknown) {
  const destination = dirname(outputDir);
  await mkdir(destination, { recursive: true });
  await page.screenshot({ path: join(destination, `${name}.png`) });
  await writeFile(join(destination, `${name}.json`), JSON.stringify(detail, null, 2));
}

test("every visible HTML/React frame stays live across inspection and prototype interaction", async ({ design, page }, testInfo) => {
  const operations: { name: string; artboardId?: string }[] = [];
  const renders = new Set<import("@playwright/test").Request>();
  let maxConcurrentRenders = 0;
  page.on("request", (request) => {
    if (!request.url().includes("/api/operations/")) return;
    const name = new URL(request.url()).pathname.split("/").at(-1) ?? "";
    const input = request.postDataJSON() as { artboardId?: string } | null;
    operations.push({ name, artboardId: input?.artboardId });
    if (name === "design_render") { renders.add(request); maxConcurrentRenders = Math.max(maxConcurrentRenders, renders.size); }
  });
  page.on("requestfinished", (request) => renders.delete(request));
  page.on("requestfailed", (request) => renders.delete(request));
  await open(page, design);
  await expect(page.locator("article.artboard .artboard-placeholder img")).toHaveCount(0);
  const urls = await page.locator("article.artboard iframe").evaluateAll((frames) => frames.map((frame) => frame.getAttribute("src")));
  expect(urls.every((url) => url && new URL(url).origin === design.previewOrigin)).toBe(true);
  await page.getByRole("button", { name: "Просмотр", exact: true }).click();
  await preview(page, ids[0]).getByRole("button", { name: "HTML action", exact: true }).click();
  await expect(preview(page, ids[0]).locator("#notice")).toHaveText("HTML action preserved");
  const before = await camera(page);
  await page.getByRole("button", { name: "Инспектор", exact: true }).click();
  const inspected = page.waitForResponse((response) => response.url().endsWith("/design_inspect") && response.request().postDataJSON()?.artboardId === ids[1], { timeout: 30_000 });
  await preview(page, ids[1]).getByRole("button", { name: "React action", exact: true }).click();
  const inspectionResponse = await inspected;
  expect(inspectionResponse.status()).toBe(200);
  const inspectionInput = z.object({ artboardId: z.literal(ids[1]), nodeId: z.literal("react-action"), renderId: z.string() }).parse(inspectionResponse.request().postDataJSON());
  expect(await artboard(page, ids[1]).locator("iframe").getAttribute("src")).toContain(`/renders/${inspectionInput.renderId}/`);
  await expect(artboard(page, ids[1])).toHaveClass(/active/);
  await expect(page.locator(".inspector-panel")).not.toBeVisible();
  expect(await camera(page)).toEqual(before);
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  expect(await camera(page)).toEqual(before);
  await expect(page.locator(".selected-text")).toHaveText("React action");
  await expect(page.locator(".property-list")).toContainText("react-action");
  expect(await camera(page)).toEqual(before);
  await page.getByRole("button", { name: /Дерево DOM/ }).click();
  await expect(page.locator('.dom-tree [aria-selected="true"]')).toContainText("react-action");
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  expect(await camera(page)).toEqual(before);
  await page.getByRole("button", { name: "Просмотр", exact: true }).click();
  await preview(page, ids[1]).getByRole("button", { name: "React action", exact: true }).click();
  await expect(preview(page, ids[1]).locator("#notice")).toHaveText("React action preserved");
  await expect(preview(page, ids[0]).locator("#notice")).toHaveText("HTML action preserved");
  expect(await page.locator("article.artboard iframe").evaluateAll((frames) => frames.map((frame) => frame.getAttribute("src")))).toEqual(urls);
  expect(operations.filter(({ name }) => name === "design_screenshot_artboard")).toEqual([]);
  expect(maxConcurrentRenders).toBeLessThanOrEqual(2);
  await evidence(page, testInfo.project.outputDir, "live-frames-inspection", { urls: urls.map((url) => url ? new URL(url).pathname : null), operations, maxConcurrentRenders, cameraPreserved: true, prototypeStatePreserved: true });
});

test("right drag and wheel pan the canvas while Ctrl+wheel zooms at the cursor", async ({ design, page }, testInfo) => {
  await open(page, design);
  const results = [];
  for (const scale of ["overview", "100%", "800%"] as const) {
    if (scale === "overview") {
      await zoomMenu(page);
      while ((await camera(page)).zoom >= 0.5) await page.getByRole("button", { name: "Уменьшить масштаб", exact: true }).click();
      expect((await camera(page)).zoom).toBeLessThan(0.5);
      await page.getByRole("button", { name: "Масштаб", exact: true }).click();
    }
    if (scale !== "overview") {
      await artboard(page, ids[0]).locator(".frame-title").click();
      await fit(page, "Уместить макет");
      if (scale === "100%") expect((await camera(page)).zoom).toBe(1);
      else await zoomToMaximum(page);
    }
    results.push({ scale, origin: "background", ...await drag(page, await background(page)) });
    results.push({ scale, origin: "iframe", ...await drag(page, await visiblePoint(page, artboard(page, ids[0]).locator("iframe"))) });
    results.push({ scale, origin: "background-ctrl-wheel", ...await wheelZoom(page, await background(page)) });
    results.push({ scale, origin: "iframe-ctrl-wheel", ...await wheelZoom(page, await visiblePoint(page, artboard(page, ids[0]).locator("iframe"))) });
    results.push({ scale, origin: "iframe-meta-wheel", ...await wheelZoom(page, await visiblePoint(page, artboard(page, ids[0]).locator("iframe")), "Meta") });
    results.push({ scale, origin: "background-ordinary-wheel", ...await ordinaryWheel(page, "background") });
    results.push({ scale, origin: "iframe-ordinary-wheel", ...await ordinaryWheel(page, "iframe") });
    await page.getByRole("button", { name: "Просмотр", exact: true }).click();
    await expect(page.getByRole("button", { name: "Просмотр", exact: true })).toHaveAttribute("aria-pressed", "true");
    results.push({ scale, origin: "iframe-interactive-wheel", ...await ordinaryWheel(page, "iframe", true) });
    results.push({ scale, origin: "iframe-interactive-ctrl-wheel", ...await wheelZoom(page, await visiblePoint(page, artboard(page, ids[0]).locator("iframe"))) });
    results.push({ scale, origin: "iframe-interactive-meta-wheel", ...await wheelZoom(page, await visiblePoint(page, artboard(page, ids[0]).locator("iframe")), "Meta") });
    await page.getByRole("button", { name: "Просмотр", exact: true }).click();
    await expect(page.getByRole("button", { name: "Просмотр", exact: true })).toHaveAttribute("aria-pressed", "false");
    expect(await page.locator(".workspace").evaluate((element) => !element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })))).toBe(true);
    expect(await preview(page, ids[0]).locator("body").evaluate((element) => !element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })))).toBe(true);
  }
  await evidence(page, testInfo.project.outputDir, "right-pan-scales", results);
});

test("cancel, lost capture, blur, and region mode do not leave right dragging active", async ({ design, page }) => {
  await open(page, design);
  for (const event of ["pointercancel", "lostpointercapture", "blur"] as const) {
    const point = await visiblePoint(page, artboard(page, ids[0]).locator("iframe"));
    await page.mouse.move(point.x, point.y);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(point.x + 13, point.y + 9, { steps: 2 });
    // Scoped synthetic termination covers browser lifecycle paths unavailable to mouse automation.
    await preview(page, ids[0]).locator("body").evaluate((element, event) => {
      if (event === "blur") window.dispatchEvent(new Event("blur"));
      else element.dispatchEvent(new PointerEvent(event, { bubbles: true, pointerId: 1, pointerType: "mouse", button: 2, buttons: 0 }));
    }, event);
    await expect(page.locator(".workspace")).not.toHaveClass(/dragging/);
    const stopped = await camera(page);
    await page.mouse.move(point.x + 26, point.y + 19);
    expect(await camera(page)).toEqual(stopped);
    await page.mouse.up({ button: "right" });
  }
  for (const event of ["pointercancel", "lostpointercapture", "blur"] as const) {
    const point = await background(page);
    await page.mouse.move(point.x, point.y);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(point.x + 17, point.y + 11);
    await page.locator(".workspace").evaluate((element, event) => {
      if (event === "blur") window.dispatchEvent(new Event("blur"));
      else element.dispatchEvent(new PointerEvent(event, { bubbles: true, pointerId: 1, pointerType: "mouse", button: 2, buttons: 0 }));
    }, event);
    await expect(page.locator(".workspace")).not.toHaveClass(/dragging/);
    const stopped = await camera(page);
    await page.mouse.move(point.x + 34, point.y + 22);
    expect(await camera(page)).toEqual(stopped);
    await page.mouse.up({ button: "right" });
  }
  await page.getByRole("button", { name: "Область", exact: true }).click();
  await drag(page, await visiblePoint(page, artboard(page, ids[0]).locator(".region-overlay")));
  await expect(page.locator(".region-rect")).toHaveCount(0);
});

test("800% keeps actual React text and inline SVG available for visual inspection", async ({ design, page }, testInfo) => {
  await open(page, design);
  await artboard(page, ids[1]).locator(".frame-title").click();
  await fit(page, "Уместить макет");
  // Keep the top-left content near the zoom anchor with a normal background pan.
  const heading = await preview(page, ids[1]).locator("h1").boundingBox();
  const surface = await page.locator(".workspace").boundingBox();
  if (!heading || !surface) throw new Error("Expected visible React heading");
  const dx = surface.x + surface.width / 2 - heading.x - 20;
  const dy = surface.y + surface.height / 2 - heading.y - 20;
  await drag(page, await background(page), dx, dy);
  await zoomToMaximum(page);
  await expect.poll(async () => {
    const saved = await design.client.operation("design_list_projects", {}, z.object({ projects: z.array(z.object({ workingCopyId: z.string(), uiState: z.object({ camera: z.object({ zoom: z.number() }) }).optional() })) }));
    return saved.projects.find((project) => project.workingCopyId === design.workingCopyId)?.uiState?.camera.zoom;
  }).toBe(8);
  await expect(preview(page, ids[1]).locator("h1")).toContainText("React live frame");
  await expect(preview(page, ids[1]).locator("svg path")).toHaveCount(1);
  await expect(page.locator("article.artboard .artboard-placeholder img")).toHaveCount(0);
  const details = await preview(page, ids[1]).locator("h1").evaluate((element) => ({ text: element.textContent, tag: element.tagName, fontSize: getComputedStyle(element).fontSize, svg: document.querySelector("svg")?.outerHTML }));
  await evidence(page, testInfo.project.outputDir, "live-react-800", { camera: await camera(page), dom: details, visualSharpnessRequiresReview: true });
});

test("compact shell opens chooser, comments, and export without resizing the canvas", async ({ design, page }, testInfo) => {
  await open(page, design);
  const tools = page.getByRole("toolbar", { name: "Инструменты редактора", exact: true });
  await expect(tools.getByRole("button")).toHaveCount(6);
  await expect(tools.getByRole("button", { name: "Текст", exact: true })).toBeVisible();
  await expect(tools.getByRole("button", { name: "Заметка", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Свойства", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Инспектор", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".sidebar")).not.toBeVisible();
  await expect(page.locator(".inspector-panel")).not.toBeVisible();
  const bounds = await page.locator(".workspace").boundingBox();
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  const canvas = page.getByLabel("Холст", { exact: true });
  const pageChooser = page.getByLabel("Страница", { exact: true });
  await canvas.selectOption("canvas-admin");
  await expect(page.locator(".workspace")).toHaveAttribute("data-canvas-id", "canvas-admin");
  await expect(pageChooser.locator('option[value="page-admin"]')).toHaveCount(1);
  await canvas.selectOption("canvas-landing");
  await pageChooser.selectOption("page-landing");
  await expect(page.locator(".workspace")).toHaveAttribute("data-canvas-id", "canvas-landing");
  await expect(page.locator("article.artboard[data-artboard-id]")).toHaveCount(2);
  if (await canvas.isVisible()) await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  const before = await camera(page);
  await page.getByRole("button", { name: "Все комментарии", exact: true }).click();
  await expect(page.locator(".comments-content")).toBeVisible();
  await expect(page.getByRole("toolbar", { name: "Инструменты редактора", exact: true }).getByRole("button", { name: "Инспектор", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(await page.locator(".workspace").boundingBox()).toEqual(bounds);
  expect(await camera(page)).toEqual(before);
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await expect(page.locator(".inspector-panel")).not.toBeVisible();
  await page.getByRole("button", { name: "Экспорт", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Экспорт проекта", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Закрыть окно", exact: true }).click();
  expect(await page.locator(".workspace").boundingBox()).toEqual(bounds);
  expect(await camera(page)).toEqual(before);
  await evidence(page, testInfo.project.outputDir, "compact-shell", { defaultPanelsClosed: true, chooserCanvasAndPageReached: true, commentsAndExportReached: true, workspaceBounds: bounds, cameraPreserved: true });
});


test("a comment in another live frame owns its pin, thread, and saved reply", async ({ design, page }, testInfo) => {
  await open(page, design);
  const initialCamera = await camera(page);
  await page.locator(".project-menu-toggle").click();
  await page.getByRole("button", { name: "Компоненты", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Button", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Оставить комментарий", exact: true }).click();
  await expect(page.locator(".workspace")).toBeVisible();
  await expect(page.locator(".comments-content")).not.toBeVisible();
  expect(await camera(page)).toEqual(initialCamera);
  await expect(page.getByRole("button", { name: "Комментарии", exact: true })).toHaveAttribute("aria-pressed", "true");
  async function comment(id: string, action: string, body: string) {
    const tool = page.getByRole("button", { name: "Оставить комментарий", exact: true });
    if (await tool.getAttribute("aria-pressed") !== "true") await tool.click();
    const bounds = await preview(page, id).getByRole("button", { name: action, exact: true }).boundingBox();
    if (!bounds) throw new Error("Missing comment target");
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    const composer = page.locator(".canvas-comment-composer");
    await expect(composer).toBeVisible();
    await composer.getByLabel("Текст комментария", { exact: true }).fill(body);
    if (id === ids[1]) {
      await expect(composer.getByRole("button", { name: "Добавить комментарий", exact: true })).toBeEnabled();
      await evidence(page, testInfo.project.outputDir, "live-comment-composer", { targetArtboardId: id, targetNodeId: "react-action", camera: await camera(page) });
      const originalViewport = page.viewportSize();
      if (!originalViewport) throw new Error("Expected fixed browser viewport");
      const beforeResize = await camera(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await composer.getByRole("button", { name: "Новый комментарий", exact: true }).click();
      const clearance = await expectPopupClearance(composer);
      const narrowBox = clearance.popupBounds;
      expect(narrowBox.x).toBeGreaterThanOrEqual(0);
      expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(390);
      await evidence(page, testInfo.project.outputDir, "live-comment-composer-narrow", { viewport: { width: 390, height: 844 }, ...clearance, camera: await camera(page) });
      await composer.getByRole("button", { name: "Новый комментарий", exact: true }).click();
      await page.setViewportSize(originalViewport);
      await writeFile(join(dirname(testInfo.project.outputDir), "composer-after-resize.json"), JSON.stringify(await composer.evaluate((element) => Array.from(element.querySelectorAll("label")).map((label) => ({ text: label.textContent, control: label.control?.tagName, value: label.control instanceof HTMLTextAreaElement ? label.control.value : undefined }))), null, 2));
      await expect(composer.getByRole("textbox", { name: "Текст комментария", exact: true })).toHaveValue(body);
      expect(await camera(page)).toEqual(beforeResize);
    }
    const saved = page.waitForResponse((response) => response.url().endsWith("/design_create_comment"), { timeout: 60_000 });
    await composer.getByRole("button", { name: "Добавить комментарий", exact: true }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    const thread = z.object({ ok: z.literal(true), data: threadSchema }).parse(await response.json()).data;
    expect(thread.target.artboardId).toBe(id);
    expect(thread.messages.map((message) => message.body)).toEqual([body]);
    expect(await artboard(page, id).locator("iframe").getAttribute("src")).toContain(`/renders/${thread.observed.renderId}/`);
    await expect(composer).toHaveCount(0);
    await expect(page.locator(".canvas-thread-popup")).toHaveCount(0);
    await page.locator(`.comment-pin[data-thread-id="${thread.id}"]`).click();
    const savedPopup = page.locator(".canvas-thread-popup");
    await expect(savedPopup).toContainText(body);
    if (id === ids[1]) {
      const originalViewport = page.viewportSize();
      if (!originalViewport) throw new Error("Expected fixed browser viewport");
      const beforeResize = await camera(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await savedPopup.getByRole("button", { name: "Контекст и проверка", exact: true }).click();
      const clearance = await expectPopupClearance(savedPopup);
      await expect(savedPopup).toHaveAttribute("data-thread-id", thread.id);
      await expect(savedPopup).toContainText(thread.target.nodeId ?? "missing node target");
      await evidence(page, testInfo.project.outputDir, "live-comment-thread-narrow", { threadId: thread.id, target: thread.target, ...clearance, camera: await camera(page) });
      await savedPopup.getByRole("button", { name: "Закрыть комментарий", exact: true }).click();
      await expect(savedPopup).not.toBeVisible();
      expect(await camera(page)).toEqual(beforeResize);
      await page.getByRole("button", { name: "Все комментарии", exact: true }).click();
      await page.locator(`.thread-list [data-thread-id="${thread.id}"] .thread-preview`).click();
      await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
      await expect(savedPopup).toHaveAttribute("data-thread-id", thread.id);
      await expect(savedPopup).toContainText(body);
      await savedPopup.getByRole("button", { name: "Контекст и проверка", exact: true }).click();
      await expectPopupClearance(savedPopup);
      await expect(savedPopup).toContainText(thread.target.nodeId ?? "missing node target");
      await savedPopup.getByRole("button", { name: "Закрыть комментарий", exact: true }).click();
      await expect(savedPopup).not.toBeVisible();
      expect(await camera(page)).toEqual(beforeResize);
      await page.setViewportSize(originalViewport);
      expect(await camera(page)).toEqual(beforeResize);
      await page.locator(`.comment-pin[data-thread-id="${thread.id}"]`).click();
      await expect(savedPopup).toHaveAttribute("data-thread-id", thread.id);
      await expect(savedPopup).toContainText(body);
    }
    await savedPopup.getByRole("button", { name: "Закрыть комментарий", exact: true }).click();
    await expect(savedPopup).not.toBeVisible();
    return thread;
  }
  const sentinel = await comment(ids[0], "HTML action", "Keep this HTML thread unchanged.");
  await expect(artboard(page, ids[1])).not.toHaveClass(/active/);
  const main = await comment(ids[1], "React action", "Check the actual React action in the second frame.");
  expect(main.target.nodeId).toBe("react-action");
  expect(main.changeScope).toEqual({ kind: "artboard", artboardId: ids[1] });
  await expect(artboard(page, ids[1])).toHaveClass(/active/);
  expect(await camera(page)).toEqual(initialCamera);
  const pin = page.locator(`.comment-pin[data-thread-id="${main.id}"]`);
  const pinBounds = await pin.boundingBox();
  const nodeBounds = await preview(page, ids[1]).getByRole("button", { name: "React action", exact: true }).boundingBox();
  if (!pinBounds || !nodeBounds) throw new Error("Expected actual node and attached comment pin");
  const pinCenter = { x: pinBounds.x + pinBounds.width / 2, y: pinBounds.y + pinBounds.height / 2 };
  const distanceToNode = Math.hypot(Math.max(nodeBounds.x - pinCenter.x, 0, pinCenter.x - nodeBounds.x - nodeBounds.width), Math.max(nodeBounds.y - pinCenter.y, 0, pinCenter.y - nodeBounds.y - nodeBounds.height));
  expect(distanceToNode).toBeLessThan(48);
  await page.getByRole("button", { name: "Все комментарии", exact: true }).click();
  await expect(page.locator(`.thread-list [data-thread-id="${main.id}"]`)).toContainText(main.messages[0]?.body ?? "missing body");
  await page.getByLabel("Фильтр обсуждений", { exact: true }).selectOption({ label: "Закрытые" });
  await expect(page.locator(`.thread-list [data-thread-id="${main.id}"]`)).not.toBeVisible();
  await page.getByLabel("Фильтр обсуждений", { exact: true }).selectOption({ label: "Открытые" });
  await expect(page.locator(`.thread-list [data-thread-id="${main.id}"]`)).toBeVisible();
  await evidence(page, testInfo.project.outputDir, "live-comment-list", { threadId: main.id, target: main.target, pinDistanceToNode: distanceToNode, camera: await camera(page) });
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await pin.click();
  const popup = page.locator(".canvas-thread-popup");
  await expect(popup).toContainText(main.messages[0]?.body ?? "missing body");
  await popup.getByLabel("Ответ в обсуждении", { exact: true }).fill("This reply belongs only to the React thread.");
  const replied = page.waitForResponse((response) => response.url().endsWith("/design_reply_comment"), { timeout: 30_000 });
  await popup.getByRole("button", { name: "Сохранить", exact: true }).click();
  const response = await replied;
  expect(response.status()).toBe(200);
  const updated = z.object({ ok: z.literal(true), data: threadSchema }).parse(await response.json()).data;
  expect(updated.id).toBe(main.id);
  expect(updated.threadVersion).toBe(main.threadVersion + 1);
  expect(updated.messages.map((message) => message.body)).toEqual([main.messages[0]?.body, "This reply belongs only to the React thread."]);
  await expect(popup).toContainText("This reply belongs only to the React thread.");
  const persisted = await design.client.operation("design_list_comments", { workingCopyId: design.workingCopyId, limit: 200 }, commentsSchema);
  const unchanged = persisted.threads.find(({ thread }) => thread.id === sentinel.id)?.thread;
  expect(unchanged?.threadVersion).toBe(sentinel.threadVersion);
  expect(unchanged?.messages).toEqual(sentinel.messages);
  expect(persisted.threads.find(({ thread }) => thread.id === main.id)?.thread.messages).toEqual(updated.messages);
  await evidence(page, testInfo.project.outputDir, "live-comment-thread", { threadId: main.id, target: main.target, observedRenderId: main.observed.renderId, pinDistanceToNode: distanceToNode, replyVersion: updated.threadVersion, sentinelUnchanged: true });
  const beforeWheel = await camera(page);
  const scroll = await popup.evaluate((element) => ({ top: element.scrollTop, max: element.scrollHeight - element.clientHeight }));
  const wheelDelta = scroll.top >= scroll.max - 1 ? -120 : 120;
  await popup.hover();
  await page.mouse.wheel(0, wheelDelta);
  if (scroll.max > 0) {
    if (wheelDelta > 0) await expect.poll(() => popup.evaluate((element) => element.scrollTop)).toBeGreaterThan(scroll.top);
    else await expect.poll(() => popup.evaluate((element) => element.scrollTop)).toBeLessThan(scroll.top);
  }
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await camera(page)).toEqual(beforeWheel);
  const replyBox = popup.getByLabel("Ответ в обсуждении", { exact: true });
  await replyBox.hover();
  const replyBounds = await replyBox.boundingBox();
  if (!replyBounds) throw new Error("Expected popup reply input");
  await page.mouse.move(replyBounds.x + 12, replyBounds.y + 12);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(replyBounds.x + 24, replyBounds.y + 18);
  await page.mouse.up({ button: "right" });
  expect(await camera(page)).toEqual(beforeWheel);
  expect(await replyBox.evaluate((element) => element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })))).toBe(true);
  await page.getByRole("button", { name: "Закрыть комментарий", exact: true }).click();
  await page.getByRole("button", { name: "Все комментарии", exact: true }).click();
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  expect(await camera(page)).toEqual(initialCamera);
});

test("comment drags pan with the right button and keep a left-button region on its own frame", async ({ design, page }) => {
  await open(page, design);
  await page.getByRole("button", { name: "Оставить комментарий", exact: true }).click();
  const second = artboard(page, ids[1]);
  const surface = second.locator("[data-comment-pick]");
  const draft = page.locator(".canvas-comment-composer");
  await expect(second).not.toHaveClass(/active/);
  await drag(page, await visiblePoint(page, surface), -12, 5);
  await expect(draft).toHaveCount(0);
  const p = await visiblePoint(page, surface);
  const bounds = await surface.boundingBox();
  if (!bounds) throw new Error("Missing second frame");
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await page.mouse.move(bounds.x - 18, p.y + 23, { steps: 6 });
  const live = second.locator(".region-rect");
  await expect(live).toBeVisible();
  expect((await live.boundingBox())!.x).toBeCloseTo(bounds.x, 0);
  await page.mouse.up();
  await expect(second).toHaveClass(/active/);
  await expect(draft.getByRole("textbox")).toBeFocused();
  await draft.locator("summary").click();
  await expect(draft.locator(".comment-target small")).toHaveText("Цель: landing mobile");
  await draft.getByRole("button", { name: "Закрыть комментарий" }).click();
  await expect(page.locator(".comment-area-outline")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Оставить комментарий", exact: true })).toHaveAttribute("aria-pressed", "true");
});
