import { dirname } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Page } from "@playwright/test";
import { test, expect } from "../e2e/fixture.js";
import { contextSchema, renderSchema, topologySchema } from "../../src/ui/models.js";
import { createLargeScene } from "./sceneFixture.js";

test.use({ actionTimeout: 15_000 });

async function zoomAction(page: Page, name: string) {
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

test("76 frames from eight page groups share one camera and a bounded live render queue", async ({
  design,
  page,
}, testInfo) => {
  test.setTimeout(600_000);
  const artifact = dirname(testInfo.project.outputDir);
  await mkdir(artifact, { recursive: true });
  const fixture = await createLargeScene(design);
  const before = await design.client.operation(
    "design_get_context",
    {
      workingCopyId: design.workingCopyId,
      detail: "topology",
      limit: 200,
    },
    contextSchema,
  );
  const requests = new Set<import("@playwright/test").Request>();
  let maxConcurrent = 0;
  let captureRequests = 0;
  let renderRequests = 0;
  const renderedArtboards = new Set<string>();
  const started = Date.now();
  const responses: { operation: string; status: number; elapsedMs: number }[] =
    [];
  const renderDiagnostics: Array<Pick<z.infer<typeof renderSchema>, "artboardId" | "renderId" | "status" | "diagnostics"> | { error: string }> = [];
  const network: string[] = [];
  page.on("request", (request) => {
    network.push(request.url());
    if (new URL(request.url()).pathname.startsWith("/api/operations/design_screenshot_")) captureRequests++;
    if (!request.url().endsWith("/design_render")) return;
    requests.add(request);
    renderRequests++;
    renderedArtboards.add(String(request.postDataJSON()?.artboardId));
    maxConcurrent = Math.max(maxConcurrent, requests.size);
  });
  page.on("requestfinished", (request) => requests.delete(request));
  page.on("requestfailed", (request) => requests.delete(request));
  page.on("response", (response) => {
    if (response.url().includes("/api/operations/"))
      responses.push({
        operation: new URL(response.url()).pathname,
        status: response.status(),
        elapsedMs: Date.now() - started,
      });
    if (response.url().endsWith("/design_render") && response.status() === 200)
      void response.json().then((body: unknown) => {
        const record = z.object({ ok: z.literal(true), data: renderSchema }).parse(body).data;
        renderDiagnostics.push({ artboardId: record.artboardId, renderId: record.renderId, status: record.status, diagnostics: record.diagnostics });
      }).catch((reason: unknown) => {
        renderDiagnostics.push({ error: reason instanceof Error ? reason.message : String(reason) });
      });
  });
  await page.goto(
    `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=${fixture.canvasId}`,
  );
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  const pageChoice = page.getByRole("combobox", { name: "Страница", exact: true });
  await expect(pageChoice.locator("option")).toHaveCount(9);
  await pageChoice.selectOption("");
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  const frames = page.locator("article.artboard[data-artboard-id]");
  await expect(frames).toHaveCount(76);
  await expect(page.locator("article.artboard.active iframe")).toHaveCount(1, {
    timeout: 60_000,
  });
  const firstLiveMs = Date.now() - started;
  await writeFile(
    `${artifact}/scene-initial-timing.json`,
    JSON.stringify({ firstLiveMs, responses }, null, 2),
  );
  await zoomAction(page, "Весь холст");
  const liveProgress: { count: number; elapsedMs: number }[] = [];
  try {
    await expect.poll(async () => {
      const count = await frames.locator("iframe").count();
      if (liveProgress.at(-1)?.count !== count)
        liveProgress.push({ count, elapsedMs: Date.now() - started });
      return count;
    }, { timeout: 540_000 }).toBe(76);
  } finally {
    await writeFile(`${artifact}/scene-live-progress.json`, JSON.stringify({
      firstLiveMs, liveProgress, maxConcurrent, renderRequests, captureRequests, responses, renderDiagnostics,
    }, null, 2));
  }
  for (const id of fixture.artboardIds) {
    await expect(
      page.frameLocator(`article[data-artboard-id="${id}"] iframe`).getByRole("heading", { name: "Общий холст", exact: true }),
    ).toHaveText("Общий холст");
  }
  await expect(page.locator('article.artboard[data-preview-status="error"]')).toHaveCount(0);
  await expect(page.locator(".artboard-placeholder img")).toHaveCount(0);
  const geometry = await page.locator(".workspace").evaluate((surface) => {
    const bounds = surface.getBoundingClientRect();
    return Array.from(
      surface.querySelectorAll<HTMLElement>("article[data-artboard-id]"),
    ).map((frame) => {
      const rect = frame.getBoundingClientRect();
      return {
        id: frame.dataset.artboardId,
        pageId: frame.dataset.pageId,
        inside:
          rect.left >= bounds.left &&
          rect.top >= bounds.top &&
          rect.right <= bounds.right + 1 &&
          rect.bottom <= bounds.bottom + 1,
      };
    });
  });
  expect(new Set(geometry.map((frame) => frame.pageId)).size).toBe(8);
  expect(geometry.every((frame) => frame.inside)).toBe(true);
  expect(maxConcurrent).toBeLessThanOrEqual(2);
  expect(renderRequests).toBe(76);
  expect([...renderedArtboards].sort()).toEqual([...fixture.artboardIds].sort());
  expect(captureRequests).toBe(0);
  await page.screenshot({ path: `${artifact}/scene-76-desktop.png` });
  const camera = await page.locator(".canvas-space").getAttribute("style");
  const lastId = fixture.artboardIds.at(-1);
  if (!lastId) throw new Error("Large scene has no last frame");
  const lastIframe = page.locator(`article[data-artboard-id="${lastId}"] iframe`);
  const lastUrl = await lastIframe.getAttribute("src");
  const lastBody = page.frameLocator(`article[data-artboard-id="${lastId}"] iframe`).locator("body");
  await lastBody.evaluate((body) => { body.dataset.sceneState = "preserved"; });
  const rendersBeforeSelection = renderRequests;
  await frames.last().locator(".frame-title").click();
  await expect(page.locator("article.artboard.active")).toHaveAttribute(
    "data-artboard-id",
    lastId,
  );
  expect(await page.locator(".canvas-space").getAttribute("style")).toBe(
    camera,
  );
  expect(await lastIframe.getAttribute("src")).toBe(lastUrl);
  await expect(lastBody).toHaveAttribute("data-scene-state", "preserved");
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  expect(renderRequests).toBe(rendersBeforeSelection);
  await expect(frames.locator("iframe")).toHaveCount(76);
  await expect(page.locator("article.artboard.active iframe")).toHaveCount(1);
  await zoomAction(page, "Уместить макет");
  expect(await page.locator(".canvas-space").getAttribute("style")).not.toBe(
    camera,
  );
  await page.locator(".project-menu-toggle").click();
  await page
    .getByRole("button", { name: "Сравнить ревизии", exact: true })
    .click();
  await page.locator(".compare-popover input").fill(before.contentRevision);
  const comparisonRender = page.waitForRequest(
    (request) =>
      request.url().endsWith("/design_render") &&
      request.postDataJSON()?.artboardId === lastId,
  );
  await page
    .locator(".compare-popover")
    .getByRole("button", { name: "Сравнить", exact: true })
    .click();
  expect((await (await comparisonRender).response())?.status()).toBe(200);
  await expect(
    page.getByRole("article", { name: "Сравнение ревизий" }),
  ).toBeVisible();
  await expect(frames).toHaveCount(76);
  await expect(page.locator("article.artboard.active iframe")).toHaveCount(1);
  await expect(page.locator("article.comparison iframe")).toHaveCount(1);
  // Fitting one frame moves most of the scene beyond the 160px mount buffer: those frames
  // keep exact-size placeholders without iframes or raster thumbnails.
  const released = page.locator('article.artboard[data-preview-status="dormant"]');
  await expect.poll(() => released.count()).toBeGreaterThan(0);
  await expect(released.locator("iframe, img")).toHaveCount(0);
  expect(await page.locator("article.artboard[data-artboard-id] iframe").count() + await released.count()).toBe(76);
  await zoomAction(page, "Весь холст");
  // Every frame is visible again, so each remounts its live document.
  await expect(page.locator("iframe")).toHaveCount(77);
  await page.screenshot({ path: `${artifact}/scene-76-compare.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".project-menu-toggle").click();
  const closeComparison = page.getByRole("button", {
    name: "Закрыть сравнение",
    exact: true,
  });
  const closeBounds = await closeComparison.boundingBox();
  expect(closeBounds && closeBounds.x + closeBounds.width <= 390).toBe(true);
  await expect(page.locator("article.artboard[data-artboard-id]")).toHaveCount(
    76,
  );
  await page
    .getByRole("button", { name: "Закрыть сравнение", exact: true })
    .click();
  await zoomAction(page, "Весь холст");
  await page.screenshot({ path: `${artifact}/scene-76-narrow.png` });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
  ).toBe(false);
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      faces: Array.from(document.fonts).map((font) => ({
        family: font.family,
        status: font.status,
        weight: font.weight,
      })),
      latin: document.fonts.check("650 13px Inter", "Helpra"),
      cyrillic: document.fonts.check('650 13px "Inter Cyrillic"', "Привет"),
    };
  });
  expect(fonts.latin && fonts.cyrillic).toBe(true);
  expect(fonts.faces.filter((face) => face.status === "loaded")).toHaveLength(
    2,
  );
  const fontUrls = [
    ...new Set(
      network.filter(
        (url) => url.startsWith(design.controlOrigin) && url.includes(".woff2"),
      ),
    ),
  ];
  expect(fontUrls).toHaveLength(2);
  const fontHashes = await Promise.all(
    fontUrls.map(async (url) => ({
      file: new URL(url).pathname,
      sha256: createHash("sha256")
        .update(await (await page.request.get(url)).body())
        .digest("hex"),
    })),
  );
  expect(fontHashes.map((font) => font.sha256).sort()).toEqual(
    [
      "88df0b5a7bc397dbc13a26bb8b3742cc62cd1c9b0dded57da7832416d6f52f42",
      "eba9487840439a0fa53c9be0541c524bb84b590a7af8c86573ceb1fe19c4bda9",
    ].sort(),
  );
  expect(
    network
      .filter((url) => url.startsWith("http"))
      .every((url) =>
        [design.controlOrigin, design.previewOrigin].includes(
          new URL(url).origin,
        ),
      ),
  ).toBe(true);
  const after = await design.client.operation(
    "design_get_context",
    { workingCopyId: design.workingCopyId, detail: "topology", limit: 200 },
    contextSchema,
  );
  expect(after.contentRevision).toBe(before.contentRevision);
  expect(after.topology).toEqual(before.topology);
  expect(captureRequests).toBe(0);
  await writeFile(
    `${artifact}/scene-results.json`,
    JSON.stringify(
      {
        frames: geometry,
        maxConcurrent,
        renderRequests,
        captureRequests,
        cameraUnchangedOnSelection: true,
        selectedIframeAndDomPreserved: true,
        comparisonRetainsFrames: true,
        sourceUnchanged: true,
        fonts,
        fontHashes,
        noExternalRequests: true,
        contentRevision: before.contentRevision,
        firstLiveMs,
        totalMs: Date.now() - started,
        liveFramesVerified: 76,
        loadedPreviews: await frames.locator("iframe").count(),
        fullLiveRenderDrainMeasured: true,
      },
      null,
      2,
    ),
  );
});

test("explicit canvas-only links override saved other-canvas frames, including empty canvases", async ({
  design,
  page,
}, testInfo) => {
  await design.client.operation(
    "design_mutate_topology",
    {
      workingCopyId: design.workingCopyId,
      operationId: randomUUID(),
      expectedRevision: design.contentRevision,
      kind: "create",
      entity: "canvas",
      value: { name: "Пустой холст" },
    },
    z.json(),
  );
  const context = await design.client.operation(
    "design_get_context",
    { workingCopyId: design.workingCopyId, detail: "topology", limit: 200 },
    z.object({ topology: topologySchema }),
  );
  const empty = context.topology.canvases.find(
    ({ value }) => value.name === "Пустой холст",
  );
  if (!empty) throw new Error("Empty fixture canvas missing");
  await design.client.operation(
    "design_save_ui_state",
    {
      workingCopyId: design.workingCopyId,
      selectedIds: ["artboard-landing-desktop", "canvas-landing"],
      camera: { x: 23, y: 47, zoom: 0.001 },
    },
    z.json(),
  );
  const canvasLink = (id: string) =>
    `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=${id}`;
  await page.goto(canvasLink(empty.value.id));
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.locator(".workspace")).toHaveAttribute("data-canvas-id", empty.value.id);
  await expect(
    page.getByRole("heading", {
      name: "На холсте пока нет макетов",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.locator(".artboard iframe")).toHaveCount(0);
  await expect(page.locator(".canvas-space")).toHaveAttribute(
    "style",
    "transform: translate(23px, 47px) scale(0.001);",
  );
  // The second deep link restores the existing session.
  await page.goto(canvasLink("canvas-admin"));
  await expect(page.locator(".workspace")).toHaveAttribute("data-canvas-id", "canvas-admin");
  await expect(page.getByLabel("Ключ доступа", { exact: true })).toHaveCount(0);
  await expect(page.locator("article.artboard[data-artboard-id]")).toHaveCount(
    2,
  );
  await expect(page.locator("article.artboard.active")).toHaveAttribute(
    "data-artboard-id",
    /artboard-admin/,
  );
  await page.screenshot({
    path: `${dirname(testInfo.project.outputDir)}/canvas-link.png`,
  });
});
