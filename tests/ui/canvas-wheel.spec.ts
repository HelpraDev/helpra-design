import { writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { test, expect } from "../e2e/fixture.js";
import { PREVIEW_PROTOCOL, previewEventSchema, previewWheelSchema } from "../../src/contracts/render.js";

async function camera(page: Page) {
  return page.locator(".canvas-space").evaluate((element) => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
}

async function pointOnCanvas(page: Page) {
  const bounds = await page.locator(".workspace").boundingBox();
  if (!bounds) throw new Error("Missing canvas");
  const point = { x: bounds.x + 10, y: bounds.y + 10 };
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest(".workspace") !== null && !document.elementFromPoint(x, y)?.closest(".artboard, [data-canvas-overlay]"), point)).toBe(true);
  return { point, bounds };
}

test("canvas wheel pans without changing zoom or selection, modifiers zoom at pointer, and panels retain scrolling", async ({ page, design }, info) => {
  const validWheel = { deltaX: 0, deltaY: 100, deltaMode: 0, clientX: 10, clientY: 20, screenX: -30, screenY: 40, ctrlKey: false, metaKey: false };
  expect(previewWheelSchema.safeParse(validWheel).success).toBe(true);
  const envelope = { protocol: PREVIEW_PROTOCOL, version: 1, channelId: "channel", renderId: "render-test", type: "wheel" };
  expect(previewEventSchema.safeParse({ ...envelope, payload: validWheel }).success).toBe(true);
  for (const invalid of [{ deltaY: Infinity }, { deltaX: 1_000_001 }, { clientX: NaN }, { screenY: -1_000_001 }, { deltaMode: 3 }, { ctrlKey: "true" }, { extra: true }]) {
    expect(previewEventSchema.safeParse({ ...envelope, payload: { ...validWheel, ...invalid } }).success).toBe(false);
  }
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.locator("article.artboard.active iframe")).toHaveCount(1, { timeout: 60_000 });
  await expect(page.locator("article.artboard.active .preview-loading")).toHaveCount(0);
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
  await page.getByRole("button", { name: "Весь холст", exact: true }).click();
  const selected = page.locator("article.artboard.active");
  const selectedId = await selected.getAttribute("data-artboard-id");
  const previewUrl = await selected.locator("iframe").getAttribute("src");
  if (!previewUrl) throw new Error("Missing preview URL");
  const servedPreview = await page.request.get(previewUrl);
  expect(servedPreview.headers()["cache-control"]).toBe("no-store");
  const previewHtml = await servedPreview.text();
  expect(previewHtml).toContain("deltaX");
  expect(previewHtml).toContain("metaKey");
  const { point, bounds } = await pointOnCanvas(page);
  await page.screenshot({ path: info.outputPath("before-wheel.png") });
  const before = await camera(page);
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y - 100, 1);
  const after = await camera(page);
  expect(after.x).toBeCloseTo(before.x, 4);
  expect(after.zoom).toBeCloseTo(before.zoom, 6);
  expect(await selected.getAttribute("data-artboard-id")).toBe(selectedId);
  await page.screenshot({ path: info.outputPath("after-wheel.png") });
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y, 1);

  const title = selected.locator(".frame-title");
  const titleBounds = await title.boundingBox();
  if (!titleBounds) throw new Error("Missing selected artboard title");
  await page.mouse.move(titleBounds.x + titleBounds.width / 2, titleBounds.y + titleBounds.height / 2);
  await page.mouse.wheel(0, 60);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y - 60, 1);
  await title.hover();
  await page.mouse.wheel(0, -60);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y, 1);
  expect(await selected.getAttribute("data-artboard-id")).toBe(selectedId);

  await page.locator(".workspace").evaluate((element) => element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 2, deltaMode: WheelEvent.DOM_DELTA_LINE })));
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y - 32, 1);
  await page.locator(".workspace").evaluate((element) => element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -2, deltaMode: WheelEvent.DOM_DELTA_LINE })));
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(before.y, 1);

  await page.mouse.move(point.x, point.y);
  const anchors = { x: (point.x - bounds.x - before.x) / before.zoom, y: (point.y - bounds.y - before.y) / before.zoom };
  const zoomEvidence: { key: string; x: number; y: number; zoom: number }[] = [];
  for (const key of ["Control", "Meta"] as const) {
    await page.keyboard.down(key);
    await page.mouse.wheel(0, -60);
    await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(before.zoom);
    const zoomed = await camera(page);
    zoomEvidence.push({ key, ...zoomed });
    expect(zoomed.x + anchors.x * zoomed.zoom).toBeCloseTo(point.x - bounds.x, 1);
    expect(zoomed.y + anchors.y * zoomed.zoom).toBeCloseTo(point.y - bounds.y, 1);
    await page.mouse.wheel(0, 60);
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(before.zoom, 6);
    await page.keyboard.up(key);
  }
  await page.locator(".zoom-control").getByRole("button", { name: "Свойства", exact: true }).click();
  const panel = page.locator(".inspector-scroll");
  await expect(panel).toBeVisible();
  await panel.evaluate((element) => { const filler = document.createElement("div"); filler.style.height = "2000px"; element.append(filler); });
  await panel.hover();
  const beforePanel = await camera(page);
  await page.mouse.wheel(0, 180);
  await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await camera(page)).toEqual(beforePanel);
  expect(await selected.getAttribute("data-artboard-id")).toBe(selectedId);
  await page.locator(".zoom-control").getByRole("button", { name: "Свойства", exact: true }).click();
  const preview = selected.locator("iframe");
  const previewBody = preview.contentFrame().locator("body");
  await previewBody.evaluate((element) => { element.style.minHeight = "3000px"; window.scrollTo(0, 0); });
  const previewBounds = await preview.boundingBox();
  if (!previewBounds) throw new Error("Missing preview bounds");
  const inside = { x: Math.max(previewBounds.x, bounds.x) + 30, y: Math.max(previewBounds.y, bounds.y) + 30 };
  const inspectBefore = await camera(page);
  await page.mouse.move(inside.x, inside.y);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(inspectBefore.y - 100, 1);
  const inspectAfter = await camera(page);
  expect(inspectAfter.zoom).toBeCloseTo(inspectBefore.zoom, 6);
  expect(await previewBody.evaluate(() => window.scrollY)).toBe(0);
  expect(await selected.getAttribute("data-artboard-id")).toBe(selectedId);
  await page.screenshot({ path: info.outputPath("iframe-after-wheel.png") });
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(inspectBefore.y, 1);
  await previewBody.evaluate((element) => element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 2, deltaMode: WheelEvent.DOM_DELTA_LINE })));
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(inspectBefore.y - 32, 1);
  await previewBody.evaluate((element) => element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -2, deltaMode: WheelEvent.DOM_DELTA_LINE })));
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(inspectBefore.y, 1);
  const iframeZoomEvidence: { key: string; x: number; y: number; zoom: number }[] = [];
  for (const key of ["Control", "Meta"] as const) {
    const iframeBefore = await camera(page);
    const logical = { x: (inside.x - bounds.x - iframeBefore.x) / iframeBefore.zoom, y: (inside.y - bounds.y - iframeBefore.y) / iframeBefore.zoom };
    await page.keyboard.down(key);
    await page.mouse.wheel(0, -60);
    await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(iframeBefore.zoom);
    const zoomed = await camera(page);
    iframeZoomEvidence.push({ key, ...zoomed });
    expect(Math.abs(zoomed.x + logical.x * zoomed.zoom - (inside.x - bounds.x))).toBeLessThan(1.5);
    expect(Math.abs(zoomed.y + logical.y * zoomed.zoom - (inside.y - bounds.y))).toBeLessThan(1.5);
    await page.mouse.wheel(0, 60);
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(iframeBefore.zoom, 6);
    await page.keyboard.up(key);
    expect(await previewBody.evaluate(() => window.scrollY)).toBe(0);
  }
  expect(await selected.getAttribute("data-artboard-id")).toBe(selectedId);
  await page.getByRole("toolbar", { name: "Инструменты редактора" }).getByRole("button", { name: "Комментарии", exact: true }).click();
  const commentBefore = await camera(page);
  await page.mouse.move(inside.x, inside.y);
  await page.mouse.wheel(0, 60);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(commentBefore.y - 60, 1);
  expect(await previewBody.evaluate(() => window.scrollY)).toBe(0);
  await page.mouse.wheel(0, -60);
  await expect.poll(async () => (await camera(page)).y).toBeCloseTo(commentBefore.y, 1);
  await page.getByRole("button", { name: "Просмотр", exact: true }).click();
  const beforePreview = await camera(page);
  await page.mouse.move(inside.x, inside.y);
  await page.mouse.wheel(0, 100);
  await expect.poll(() => previewBody.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(await camera(page)).toEqual(beforePreview);
  expect(await selected.getAttribute("data-artboard-id")).toBe(selectedId);
  const playScroll = await previewBody.evaluate(() => window.scrollY);
  const playZoomEvidence: { key: string; x: number; y: number; zoom: number }[] = [];
  for (const key of ["Control", "Meta"] as const) {
    const playBefore = await camera(page);
    const logical = { x: (inside.x - bounds.x - playBefore.x) / playBefore.zoom, y: (inside.y - bounds.y - playBefore.y) / playBefore.zoom };
    await page.keyboard.down(key);
    await page.mouse.wheel(0, -60);
    await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(playBefore.zoom);
    const zoomed = await camera(page);
    playZoomEvidence.push({ key, ...zoomed });
    expect(Math.abs(zoomed.x + logical.x * zoomed.zoom - (inside.x - bounds.x))).toBeLessThan(1.5);
    expect(Math.abs(zoomed.y + logical.y * zoomed.zoom - (inside.y - bounds.y))).toBeLessThan(1.5);
    expect(await previewBody.evaluate(() => window.scrollY)).toBe(playScroll);
    await page.mouse.wheel(0, 60);
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(playBefore.zoom, 6);
    await page.keyboard.up(key);
    expect(await previewBody.evaluate(() => window.scrollY)).toBe(playScroll);
  }
  expect(await selected.getAttribute("data-artboard-id")).toBe(selectedId);
  await writeFile(info.outputPath("camera-evidence.json"), JSON.stringify({ before, after, selectedId, anchor: point, zoomEvidence, iframeZoomEvidence, playZoomEvidence, inspectIframe: { before: inspectBefore, after: inspectAfter }, playScroll }, null, 2));
});
