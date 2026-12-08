import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { z } from "zod";
import {
  annotationListResultSchema,
  type AnnotationValue,
} from "../../src/contracts/annotations.js";
import { contextSchema, topologySchema } from "../../src/ui/models.js";
import { test, expect, type DesignScenario } from "../e2e/fixture.js";
import { applySchema } from "../e2e/schemas.js";

test.use({ actionTimeout: 15_000 });

const mutationSchema = applySchema.extend({ pageId: z.string(), annotationId: z.string() });
const item = (page: Page, id: string) => page.locator(`[data-annotation-id="${id}"]`);
const content = (page: Page, id: string) => item(page, id).locator(".annotation-content");
const property = (page: Page, name: string) => page.getByRole(
  ["X", "Y", "Ширина", "Размер текста", "Насыщенность"].includes(name) ? "spinbutton" : "textbox",
  { name, exact: true },
);

async function context(design: DesignScenario) {
  return design.client.operation("design_get_context", {
    workingCopyId: design.workingCopyId, detail: "topology", limit: 200,
  }, contextSchema.extend({ topology: topologySchema }));
}

async function list(design: DesignScenario, pageId: string) {
  return design.client.operation("design_list_annotations", {
    workingCopyId: design.workingCopyId, pageId,
  }, annotationListResultSchema);
}

async function agentCreate(design: DesignScenario, pageId: string, value: AnnotationValue) {
  const current = await context(design);
  return design.agent.operation("design_mutate_annotation", {
    workingCopyId: design.workingCopyId, operationId: randomUUID(),
    expectedRevision: current.contentRevision, pageId, kind: "create", value,
  }, mutationSchema);
}

async function emptyPage(design: DesignScenario, name: string) {
  const before = await context(design);
  await design.client.operation("design_mutate_topology", {
    workingCopyId: design.workingCopyId, operationId: randomUUID(),
    expectedRevision: before.contentRevision, kind: "create", entity: "page",
    parentId: "canvas-landing", value: { name },
  }, applySchema);
  const after = await context(design);
  const found = after.topology.pages.find(({ value }) => value.name === name);
  if (!found) throw new Error("Owned annotation fixture page was not created");
  return found.value.id;
}

async function open(page: Page, design: DesignScenario, pageId: string) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&canvasId=canvas-landing`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await choosePage(page, pageId);
}

async function choosePage(page: Page, pageId: string) {
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  await page.getByRole("combobox", { name: "Страница", exact: true }).selectOption(pageId);
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
}

async function zoom(page: Page, name: string) {
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

async function camera(page: Page) {
  return page.locator(".canvas-space").evaluate((element) => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
}

async function screenshot(page: Page, info: TestInfo, name: string) {
  const artifact = dirname(info.project.outputDir);
  await mkdir(artifact, { recursive: true });
  await page.screenshot({ path: join(artifact, `${name}.png`) });
}

async function geometryArtifact(info: TestInfo, name: string, value: unknown) {
  const artifact = dirname(info.project.outputDir);
  await mkdir(artifact, { recursive: true });
  await writeFile(join(artifact, `${name}.json`), JSON.stringify(value, null, 2));
}

async function drag(page: Page, target: Locator, dx: number, dy: number) {
  const bounds = await target.boundingBox();
  const surface = await page.locator(".workspace").boundingBox();
  if (!bounds || !surface) throw new Error("Annotation drag requires a visible canvas object");
  const x = Math.max(surface.x + 20, bounds.x + 10);
  const y = Math.max(surface.y + 50, bounds.y + 10);
  expect(x).toBeLessThan(Math.min(surface.x + surface.width - 30, bounds.x + bounds.width));
  expect(y).toBeLessThan(Math.min(surface.y + surface.height - 100, bounds.y + bounds.height));
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 5 });
  await page.mouse.up();
}

const textValue = (text: string, x = 0, y = 0): AnnotationValue => ({
  kind: "text", text, position: { x, y }, width: 240,
  fontSize: 16, weight: 400, italic: false, textColor: "#E7E4DE",
});

function sourceRefresh(page: Page, previousRevision: string) {
  return page.waitForResponse(async (response) => {
    if (!response.url().endsWith("/design_get_context") || response.status() !== 200) return false;
    if (response.request().postDataJSON()?.detail !== "topology") return false;
    const parsed = z.object({ data: z.object({ contentRevision: z.string() }) }).safeParse(await response.json());
    return parsed.success && parsed.data.data.contentRevision !== previousRevision;
  });
}

async function nextPaint(page: Page) {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function emptyPoint(page: Page) {
  return page.locator(".workspace").evaluate((surface) => {
    const rect = surface.getBoundingClientRect();
    for (const y of [180, 300, 450, 600]) for (const x of [100, 350, 600, 850]) {
      const point = { x: rect.left + x, y: rect.top + y };
      const hit = document.elementFromPoint(point.x, point.y);
      if (hit?.closest(".workspace") && !hit.closest(".canvas-annotation,article,.popover-panel,.annotation-properties,.canvas-group-label")) return point;
    }
    throw new Error("Owned fixture has no empty placement point");
  });
}

async function createWithTool(page: Page, design: DesignScenario, pageId: string, kind: "text" | "note", text: string) {
  const before = await list(design, pageId);
  await page.getByRole("button", { name: kind === "text" ? "Текст" : "Заметка", exact: true }).click();
  const point = await emptyPoint(page);
  await page.mouse.click(point.x, point.y);
  const editor = page.getByRole("textbox", { name: "Редактировать текст", exact: true });
  await expect(editor).toBeVisible();
  await editor.fill(text);
  await page.getByRole("button", { name: "Сохранить текст", exact: true }).click();
  await expect.poll(async () => (await list(design, pageId)).annotations.some((entry) => entry.text === text)).toBe(true);
  const saved = (await list(design, pageId)).annotations.find((entry) => !before.annotations.some((previous) => previous.id === entry.id));
  if (!saved) throw new Error("Tool creation did not persist a new object");
  expect(saved.kind).toBe(kind);
  return saved;
}

test("page text and note tools save plain text, meaningful properties and cancellation across reload", async ({ design, page }, info) => {
  const pageId = await emptyPage(design, "Annotation authoring");
  const injection = '<img src=x onerror="window.annotationInjected=true">\nПривет 👋';
  const seeded = await agentCreate(design, pageId, textValue(injection));
  await open(page, design, pageId);
  await zoom(page, "Весь холст");
  await expect(content(page, seeded.annotationId)).toHaveText(injection);
  expect(await item(page, seeded.annotationId).locator("img,script").count()).toBe(0);
  expect(await page.evaluate(() => Reflect.get(window, "annotationInjected"))).toBeUndefined();
  const initialRevision = (await context(design)).contentRevision;
  await page.getByRole("button", { name: "Текст", exact: true }).click();
  await page.keyboard.press("Escape");
  expect((await context(design)).contentRevision).toBe(initialRevision);
  await zoom(page, "100%");
  const text = await createWithTool(page, design, pageId, "text", "Text authored in browser\nSecond line");
  const note = await createWithTool(page, design, pageId, "note", "Заметка с холста");
  await item(page, note.id).click();
  const beforePanel = await camera(page);
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect(page.locator(".annotation-properties")).toBeVisible();
  expect(await camera(page)).toEqual(beforePanel);
  for (const [name, value] of Object.entries({
    "Текст объекта": "Сохранённая заметка\nС новой строкой", "Ширина": "320",
    "Размер текста": "24", "Насыщенность": "700", "Цвет текста": "#123456", "Цвет заметки": "#fedcba",
  })) await property(page, name).fill(value);
  await page.getByRole("checkbox", { name: "Курсив", exact: true }).check();
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  await expect.poll(async () => (await list(design, pageId)).annotations.find((entry) => entry.id === note.id)).toMatchObject({
    width: 320, fontSize: 24, weight: 700, italic: true,
    textColor: "#123456", noteFill: "#fedcba", text: "Сохранённая заметка\nС новой строкой",
  });
  await expect(item(page, note.id)).toHaveCSS("font-size", "24px");
  await expect(item(page, note.id)).toHaveCSS("font-weight", "700");
  await expect(item(page, note.id)).toHaveCSS("font-style", "italic");
  await expect(item(page, note.id)).toHaveCSS("color", "rgb(18, 52, 86)");
  await expect(item(page, note.id)).toHaveCSS("background-color", "rgb(254, 220, 186)");
  await screenshot(page, info, "text-note-properties");
  const committed = await list(design, pageId);
  await property(page, "Текст объекта").fill("Cancelled properties draft");
  await page.getByRole("button", { name: "Отменить изменения", exact: true }).click();
  expect(await list(design, pageId)).toEqual(committed);
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  expect(await camera(page)).toEqual(beforePanel);
  await page.reload();
  await choosePage(page, pageId);
  await expect(content(page, text.id)).toHaveText(text.text);
  await expect(content(page, note.id)).toHaveText("Сохранённая заметка\nС новой строкой");
  expect(await list(design, pageId)).toEqual(committed);
  await geometryArtifact(info, "authoring", { pageId, annotations: committed.annotations, camera: await camera(page), plainTextSafe: true, reloadRetained: true });
});

async function reveal(page: Page, target: Locator) {
  const bounds = await target.boundingBox();
  const surface = await page.locator(".workspace").boundingBox();
  if (!bounds || !surface) throw new Error("Expected annotation geometry before panning");
  const dx = surface.x + 250 - bounds.x;
  const dy = surface.y + 200 - bounds.y;
  const start = { x: surface.x + 8, y: surface.y + 8 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(start.x + dx, start.y + dy, { steps: 5 });
  await page.mouse.up({ button: "right" });
}

test("All pages applies page offsets once, fits outlying and annotation-only objects, and drags at 100% and 800%", async ({ design, page }, info) => {
  const pageId = await emptyPage(design, "Offset page");
  const beforeFrame = await context(design);
  await design.client.operation("design_mutate_topology", {
    workingCopyId: design.workingCopyId, operationId: randomUUID(),
    expectedRevision: beforeFrame.contentRevision, kind: "create", entity: "artboard", parentId: pageId,
    value: { name: "Offset frame", viewport: { width: 400, height: 280 }, position: { x: 0, y: 0 }, entrypoint: { kind: "html", path: "src/landing.html" } },
  }, applySchema);
  const onlyId = await emptyPage(design, "Annotation only");
  const moving = await agentCreate(design, pageId, textValue("Offset and zoom geometry", 3000, 80));
  const only = await agentCreate(design, onlyId, { ...textValue("Annotation-only page", -200, 500), kind: "note", textColor: "#3B3937", noteFill: "#fff2b3" });
  await open(page, design, pageId);
  await choosePage(page, "");
  await expect(page.getByRole("button", { name: "Текст", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Заметка", exact: true })).toBeDisabled();
  await zoom(page, "Весь холст");
  const surface = await page.locator(".workspace").boundingBox();
  if (!surface) throw new Error("Expected workspace fit bounds");
  for (const id of [moving.annotationId, only.annotationId]) {
    const bounds = await item(page, id).boundingBox();
    if (!bounds) throw new Error("Fit omitted a page-local annotation");
    expect(bounds.x).toBeGreaterThanOrEqual(surface.x - 1);
    expect(bounds.y).toBeGreaterThanOrEqual(surface.y - 1);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(surface.x + surface.width + 1);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(surface.y + surface.height + 1);
  }
  const secondFrame = page.locator(`article.artboard[data-page-id="${pageId}"]`);
  const offsetY = await secondFrame.evaluate((element) => Number.parseFloat(getComputedStyle(element).getPropertyValue("--artboard-y")));
  expect(offsetY).toBeGreaterThan(0);
  expect(await item(page, moving.annotationId).evaluate((element) => Number.parseFloat((element as HTMLElement).style.top))).toBe(80 + offsetY);
  const framePositions = await page.locator("article.artboard[data-artboard-id]").evaluateAll((elements) => elements.map((element) => ({ id: element.getAttribute("data-artboard-id"), style: element.getAttribute("style") })));
  await screenshot(page, info, "all-pages-fit-annotations");
  const movements = [];
  let logicalHeight: number | undefined;
  for (const percent of [100, 800]) {
    await zoom(page, `${percent}%`);
    await reveal(page, item(page, moving.annotationId));
    const before = (await list(design, pageId)).annotations.find((entry) => entry.id === moving.annotationId);
    if (!before) throw new Error("Missing saved annotation before drag");
    const view = await camera(page);
    expect(view.zoom).toBe(percent / 100);
    const height = await item(page, moving.annotationId).evaluate((element) => (element as HTMLElement).offsetHeight);
    if (logicalHeight !== undefined) expect(height).toBe(logicalHeight);
    logicalHeight = height;
    const requests: unknown[] = [];
    const observe = (request: import("@playwright/test").Request) => {
      if (request.url().endsWith("/design_mutate_annotation")) requests.push(request.postDataJSON());
    };
    page.on("request", observe);
    await drag(page, item(page, moving.annotationId), 64, 40);
    await expect.poll(async () => (await list(design, pageId)).annotations.find((entry) => entry.id === moving.annotationId)?.position.x).toBeCloseTo(before.position.x + 64 / view.zoom, 2);
    const after = (await list(design, pageId)).annotations.find((entry) => entry.id === moving.annotationId);
    expect(after?.position.y).toBeCloseTo(before.position.y + 40 / view.zoom, 2);
    page.off("request", observe);
    expect(requests).toHaveLength(1);
    expect(await camera(page)).toEqual(view);
    const beforeSettings = await camera(page);
    await page.getByRole("button", { name: "Свойства", exact: true }).click();
    await expect(page.locator(".annotation-properties")).toBeVisible();
    expect(await camera(page)).toEqual(beforeSettings);
    await screenshot(page, info, `annotation-${percent}-properties`);
    await page.getByRole("button", { name: "Свойства", exact: true }).click();
    expect(await camera(page)).toEqual(beforeSettings);
    if (percent === 800) {
      const scrollBefore = await page.locator(".workspace").evaluate((element) => ({ left: element.scrollLeft, top: element.scrollTop }));
      await item(page, moving.annotationId).getByRole("button", { name: "Изменить текст", exact: true }).click();
      const inline = page.getByRole("textbox", { name: "Редактировать текст", exact: true });
      await expect(inline).toBeVisible();
      await expect(inline).toBeFocused();
      expect(await camera(page)).toEqual(beforeSettings);
      expect(await page.locator(".workspace").evaluate((element) => ({ left: element.scrollLeft, top: element.scrollTop }))).toEqual(scrollBefore);
      await screenshot(page, info, "annotation-800-inline");
      await page.getByRole("button", { name: "Отменить редактирование", exact: true }).click();
      expect(await camera(page)).toEqual(beforeSettings);
      expect(await page.locator(".workspace").evaluate((element) => ({ left: element.scrollLeft, top: element.scrollTop }))).toEqual(scrollBefore);
    }
    movements.push({ percent, before: before.position, after: after?.position, screenDelta: { x: 64, y: 40 }, camera: view, logicalHeight });
  }
  expect(await page.locator("article.artboard[data-artboard-id]").evaluateAll((elements) => elements.map((element) => ({ id: element.getAttribute("data-artboard-id"), style: element.getAttribute("style") })))).toEqual(framePositions);
  await choosePage(page, onlyId);
  await expect(page.locator("article.artboard")).toHaveCount(0);
  await expect(item(page, only.annotationId)).toBeAttached();
  await zoom(page, "Весь холст");
  await expect(item(page, only.annotationId)).toBeVisible();
  await screenshot(page, info, "annotation-only-page");
  await geometryArtifact(info, "annotation-geometry", { pageId, offsetY, movements, framePositions, annotationOnlyPageId: onlyId, fitIncludesOutlyingAnnotations: true, inlineFocusAt800PreservesCameraAndNativeScroll: true });
});

test("a stale browser draft stays visible without overwriting an agent change; deletion persists", async ({ design, page }, info) => {
  const pageId = await emptyPage(design, "Annotation conflict");
  const seeded = await agentCreate(design, pageId, textValue("Original revision"));
  await open(page, design, pageId);
  await zoom(page, "Весь холст");
  await item(page, seeded.annotationId).click();
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await property(page, "Текст объекта").fill("Unsaved browser draft");
  const before = await list(design, pageId);
  const refresh = sourceRefresh(page, before.contentRevision);
  await design.agent.operation("design_mutate_annotation", {
    workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: before.contentRevision,
    pageId, kind: "update", id: seeded.annotationId, value: { text: "Agent owns newer source" },
  }, mutationSchema);
  await refresh;
  await nextPaint(page);
  await expect(property(page, "Текст объекта")).toHaveValue("Unsaved browser draft");
  const response = page.waitForResponse((entry) => entry.url().endsWith("/design_mutate_annotation"));
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  expect((await response).status()).toBe(409);
  await expect(property(page, "Текст объекта")).toHaveValue("Unsaved browser draft");
  expect((await list(design, pageId)).annotations.find((entry) => entry.id === seeded.annotationId)?.text).toBe("Agent owns newer source");
  await screenshot(page, info, "annotation-stale-draft");
  await page.getByRole("button", { name: "Отменить изменения", exact: true }).click();
  await page.reload();
  await choosePage(page, pageId);
  await zoom(page, "Весь холст");
  await expect(content(page, seeded.annotationId)).toHaveText("Agent owns newer source");
  await zoom(page, "100%");
  await reveal(page, item(page, seeded.annotationId));
  const bounds = await item(page, seeded.annotationId).boundingBox();
  if (!bounds) throw new Error("Expected saved annotation for drag race");
  const start = { x: bounds.x + 10, y: bounds.y + 10 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 64, start.y + 40, { steps: 5 });
  const beforeDragAgent = await list(design, pageId);
  const dragRefresh = sourceRefresh(page, beforeDragAgent.contentRevision);
  const agentPosition = { x: 11, y: 17 };
  await design.agent.operation("design_mutate_annotation", {
    workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: beforeDragAgent.contentRevision,
    pageId, kind: "update", id: seeded.annotationId, value: { position: agentPosition },
  }, mutationSchema);
  await dragRefresh;
  await nextPaint(page);
  const dragResponse = page.waitForResponse((entry) => entry.url().endsWith("/design_mutate_annotation"));
  await page.mouse.up();
  expect((await dragResponse).status()).toBe(409);
  expect((await list(design, pageId)).annotations.find((entry) => entry.id === seeded.annotationId)?.position).toEqual(agentPosition);
  await expect(item(page, seeded.annotationId).getByText(/Исходники изменились/)).toBeVisible();
  await screenshot(page, info, "annotation-stale-drag");
  await item(page, seeded.annotationId).click();
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await page.getByRole("button", { name: "Отменить изменения", exact: true }).click();
  await page.getByRole("button", { name: "Удалить объект", exact: true }).click();
  await expect.poll(async () => (await list(design, pageId)).annotations).toHaveLength(0);
  await page.reload();
  await choosePage(page, pageId);
  await expect(item(page, seeded.annotationId)).toHaveCount(0);
  const afterDelete = await list(design, pageId);
  expect(afterDelete.annotations).toEqual([]);
  const orphanCreated = sourceRefresh(page, afterDelete.contentRevision);
  const orphan = await agentCreate(design, pageId, textValue("Remote deletion base"));
  await orphanCreated;
  await nextPaint(page);
  await zoom(page, "Весь холст");
  await content(page, orphan.annotationId).dblclick();
  const inline = page.getByRole("textbox", { name: "Редактировать текст", exact: true });
  await inline.fill("Preserve this unsaved inline draft");
  await expect(page.locator(".annotation-properties")).toHaveCount(0);
  const beforeOrphan = await list(design, pageId);
  const orphanDeleted = sourceRefresh(page, beforeOrphan.contentRevision);
  await design.agent.operation("design_mutate_annotation", {
    workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: beforeOrphan.contentRevision,
    pageId, kind: "delete", id: orphan.annotationId,
  }, mutationSchema);
  await orphanDeleted;
  await nextPaint(page);
  await expect(inline).toHaveValue("Preserve this unsaved inline draft");
  await expect(page.locator(".canvas-annotation[data-annotation-orphan='true']")).toBeVisible();
  await expect(page.getByRole("heading", { name: "На холсте пока нет макетов", exact: true })).toHaveCount(0);
  await expect(item(page, orphan.annotationId)).toHaveCount(0);
  await expect(page.getByText("Объект удалён из текущей версии. Черновик сохранён локально.", { exact: true })).toBeVisible();
  const deleted = await list(design, pageId);
  expect(deleted.annotations).toEqual([]);
  const orphanSave = page.waitForResponse((entry) => entry.url().endsWith("/design_mutate_annotation"));
  await page.getByRole("button", { name: "Сохранить текст", exact: true }).click();
  expect((await orphanSave).status()).toBe(409);
  await expect(inline).toHaveValue("Preserve this unsaved inline draft");
  expect(await list(design, pageId)).toEqual(deleted);
  await screenshot(page, info, "annotation-orphan-draft");
  await page.getByRole("button", { name: "Отменить редактирование", exact: true }).click();
  await expect(inline).toHaveCount(0);
  await expect(page.locator(".canvas-annotation[data-annotation-orphan='true']")).toHaveCount(0);
  expect(await list(design, pageId)).toEqual(deleted);
  const pageDraftCreated = sourceRefresh(page, deleted.contentRevision);
  const pageDraft = await agentCreate(design, pageId, textValue("Owning page deletion base"));
  await pageDraftCreated;
  await nextPaint(page);
  await zoom(page, "Весь холст");
  await content(page, pageDraft.annotationId).dblclick();
  await inline.fill("Retain draft when the owning page is deleted");
  const beforePageDelete = await context(design);
  const pageDeleteRefresh = sourceRefresh(page, beforePageDelete.contentRevision);
  const cameraBeforePageDelete = await camera(page);
  await design.agent.operation("design_mutate_topology", {
    workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: beforePageDelete.contentRevision,
    kind: "delete", entity: "page", id: pageId,
  }, applySchema);
  await pageDeleteRefresh;
  await nextPaint(page);
  await expect(inline).toHaveValue("Retain draft when the owning page is deleted");
  await expect(inline).toBeVisible();
  await expect(page.locator(".canvas-annotation[data-annotation-orphan='true']")).toBeVisible();
  expect(await camera(page)).toEqual(cameraBeforePageDelete);
  const pageDeleted = await context(design);
  expect(pageDeleted.topology.pages.some(({ value }) => value.id === pageId)).toBe(false);
  await design.client.failure("design_list_annotations", { workingCopyId: design.workingCopyId, pageId }, 404, ["missing_reference"]);
  const deletedPageSave = page.waitForResponse((entry) => entry.url().endsWith("/design_mutate_annotation"));
  await page.getByRole("button", { name: "Сохранить текст", exact: true }).click();
  expect((await deletedPageSave).status()).toBe(409);
  await expect(inline).toHaveValue("Retain draft when the owning page is deleted");
  expect((await context(design)).contentRevision).toBe(pageDeleted.contentRevision);
  expect((await context(design)).topology.pages.some(({ value }) => value.id === pageId)).toBe(false);
  expect(await camera(page)).toEqual(cameraBeforePageDelete);
  await screenshot(page, info, "annotation-deleted-page-draft");
  await page.getByRole("button", { name: "Отменить редактирование", exact: true }).click();
  await expect(inline).toHaveCount(0);
  expect((await context(design)).contentRevision).toBe(pageDeleted.contentRevision);
  await geometryArtifact(info, "annotation-conflict", {
    conflictStatus: 409, staleDraftRetained: true, newerAgentTextPreserved: true,
    heldDragConflictStatus: 409, newerAgentPositionPreserved: agentPosition, failedDragFeedbackVisible: true,
    deletionRetainedAfterReload: true, orphanDraftRetained: true, orphanSaveRejected: 409,
    orphanCancellationClearsLocalDraft: true, remoteDeletionNeverRecreated: true,
    deletedPageDraftRetained: true, deletedPageSaveRejected: 409, deletedPageNeverRecreated: true,
    cameraStableAfterPageDeletion: true,
  });
});

test("failed core refresh preserves a saved draft and keeps conflict retry locked until recovery", async ({ design, page }, info) => {
  const pageId = await emptyPage(design, "Refresh recovery");
  const seeded = await agentCreate(design, pageId, textValue("Before refresh failure"));
  await open(page, design, pageId);
  await zoom(page, "Весь холст");
  await item(page, seeded.annotationId).click();
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  const draft = property(page, "Текст объекта");
  const properties = page.locator(".annotation-properties");
  const savedText = "Saved draft survives a failed core refresh";
  await draft.fill(savedText);

  let refreshMode: "available" | "unavailable" | "conflict" = "unavailable";
  await page.route("**/api/operations/design_get_context", async (route) => {
    if (refreshMode === "unavailable") {
      await route.fulfill({
        status: 503,
        json: { ok: false, error: { code: "service_unavailable", message: "Controlled core refresh failure" } },
      });
    } else if (refreshMode === "conflict" && route.request().postDataJSON()?.detail === "topology" && !route.request().postDataJSON()?.cursor) {
      await route.fulfill({
        status: 409,
        json: { ok: false, error: { code: "source_conflict", message: "Controlled core refresh source conflict" } },
      });
    } else await route.continue();
  });

  const saved = page.waitForResponse((response) => response.url().endsWith("/design_mutate_annotation"));
  await properties.getByRole("button", { name: "Применить", exact: true }).click();
  expect((await saved).status()).toBe(200);
  await expect(page.locator(".global-error")).toContainText("Controlled core refresh failure");
  await nextPaint(page);
  await expect(draft).toBeDisabled();
  await expect(draft).toHaveValue(savedText);
  expect((await list(design, pageId)).annotations.find(({ id }) => id === seeded.annotationId)?.text).toBe(savedText);
  await screenshot(page, info, "annotation-core-refresh-failed");

  refreshMode = "available";
  await page.locator(".global-error").getByRole("button", { name: "Повторить", exact: true }).click();
  await expect(draft).toBeEnabled();
  await expect(draft).toHaveValue(savedText);
  await expect(properties.getByRole("button", { name: "Применить", exact: true })).toBeDisabled();
  await expect(page.locator(".global-error")).toHaveCount(0);

  const conflictText = "Conflict draft survives a core source conflict";
  await draft.fill(conflictText);
  refreshMode = "conflict";
  const beforeAgent = await list(design, pageId);
  await design.agent.operation("design_mutate_annotation", {
    workingCopyId: design.workingCopyId,
    operationId: randomUUID(),
    expectedRevision: beforeAgent.contentRevision,
    pageId,
    kind: "update",
    id: seeded.annotationId,
    value: { width: 360 },
  }, mutationSchema);
  const conflicted = page.waitForResponse((response) => response.url().endsWith("/design_mutate_annotation"));
  await properties.getByRole("button", { name: "Применить", exact: true }).click();
  expect((await conflicted).status()).toBe(409);
  const retry = properties.getByRole("button", { name: "Применить к текущей версии", exact: true });
  await expect(retry).toBeDisabled();
  const rejectedCoreRefresh = page.waitForResponse((response) =>
    response.url().endsWith("/design_get_context") && response.status() === 409 &&
    response.request().postDataJSON()?.detail === "topology" && !response.request().postDataJSON()?.cursor,
  );
  await properties.getByRole("button", { name: "Обновить проект", exact: true }).click();
  expect((await rejectedCoreRefresh).status()).toBe(409);
  await expect(page.locator(".global-error")).toContainText("Controlled core refresh source conflict");
  await nextPaint(page);
  await expect(retry).toBeDisabled();
  await expect(draft).toHaveValue(conflictText);
  await screenshot(page, info, "annotation-conflict-refresh-rejected");

  refreshMode = "available";
  await properties.getByRole("button", { name: "Обновить проект", exact: true }).click();
  await expect(retry).toBeEnabled();
  await expect(draft).toHaveValue(conflictText);
  const retried = page.waitForResponse((response) => response.url().endsWith("/design_mutate_annotation"));
  await retry.click();
  expect((await retried).status()).toBe(200);
  await expect(draft).toBeEnabled();
  await expect(properties.getByRole("button", { name: "Применить", exact: true })).toBeDisabled();
  const recovered = (await list(design, pageId)).annotations.find(({ id }) => id === seeded.annotationId);
  expect(recovered).toMatchObject({ text: conflictText, width: 360 });
  await screenshot(page, info, "annotation-core-refresh-recovered");
  await geometryArtifact(info, "annotation-refresh-recovery", {
    savedDraftRetainedAfterFailedCoreRefresh: true,
    pendingReconcilesAfterSuccessfulRefresh: true,
    conflictStatus: 409,
    retryLockedAfterCoreSourceConflict: true,
    draftRetainedWhileRetryUnlocks: true,
    recovered,
  });
});
