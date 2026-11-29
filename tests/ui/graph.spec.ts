import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Page, TestInfo } from "@playwright/test";
import { contextSchema } from "../../src/ui/models.js";
import { test, expect, type DesignScenario } from "../e2e/fixture.js";
import { graphDescriptions, graphFixture } from "./graphFixture.js";
import { publishedViewer, seedViewerProjects } from "./viewerFixture.js";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

async function screenshot(page: Page, info: TestInfo, name: string) {
  const artifacts = dirname(info.project.outputDir);
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, `${name}.png`) });
}
async function open(page: Page, design: DesignScenario) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.frameLocator("article.artboard.active iframe").getByRole("heading").first()).toBeVisible();
}
async function createEmpty(design: DesignScenario, entity: "page" | "canvas", name: string) {
  const context = await design.client.operation("design_get_context", { workingCopyId: design.workingCopyId }, contextSchema);
  await design.client.operation("design_mutate_topology", {
    workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: context.contentRevision,
    kind: "create", entity, ...(entity === "page" ? { parentId: "canvas-landing" } : {}), value: { name },
  }, z.object({ contentRevision: z.string() }));
}

test("published graph stays contextual and follows only verified native IDs without moving the camera", async ({ page, design }, info) => {
  await createEmpty(design, "page", "Пустая страница");
  await createEmpty(design, "canvas", "Пустой холст");
  const seeded = await seedViewerProjects(design);
  const transport = await publishedViewer(page, design, seeded.publication);
  const graph = await graphFixture(page, design);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page, design);
  expect(graph.submitted).toHaveLength(0);
  await expect(page.getByText(graphDescriptions["artboard-landing-desktop"], { exact: true })).toHaveCount(0);
  const camera = await page.locator(".canvas-space").getAttribute("style");
  const frames = await page.locator("article.artboard").evaluateAll((elements) => elements.map((element) => element.getAttribute("style")));
  await screenshot(page, info, "graph-closed");
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  const chooser = page.locator(".page-menu");
  await expect(chooser.getByText(graphDescriptions["canvas-landing"], { exact: true })).toBeVisible();
  await expect(chooser.getByText(graphDescriptions["page-landing"], { exact: true })).toBeVisible();
  await expect(chooser.getByRole("combobox", { name: "Страница", exact: true })).toHaveAccessibleDescription(graphDescriptions["page-landing"]);
  expect(graph.submitted).toHaveLength(1);
  expect(graph.submitted[0]?.limit).toBe(3);
  expect(await page.locator(".canvas-space").getAttribute("style")).toBe(camera);
  await screenshot(page, info, "graph-chooser");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  const metadata = page.getByRole("region", { name: "Метаданные дизайна", exact: true });
  await expect(metadata.getByText(graphDescriptions["artboard-landing-desktop"], { exact: true })).toBeVisible();
  await expect(metadata.getByRole("heading", { name: "Связи по исходникам", exact: true })).toBeVisible();
  await expect(metadata.getByText("Неоднозначная цель · overview", { exact: true })).toBeVisible();
  await expect(metadata.getByRole("link")).toHaveCount(0);
  await expect(metadata.getByRole("button", { name: /landing mobile/ })).toHaveCount(1);
  expect(graph.submitted).toHaveLength(2);
  await expect(metadata.getByRole("button", { name: "Показать ещё", exact: true })).toBeVisible();
  expect(graph.submitted.some((input) => input.cursor)).toBe(false);
  await screenshot(page, info, "graph-properties-complete");
  await metadata.getByRole("button", { name: "Показать ещё", exact: true }).click();
  await expect(metadata.getByText("Дополнительная неактивная кнопка", { exact: true })).toBeVisible();
  expect(graph.submitted).toHaveLength(3);
  expect(graph.submitted[2]).toMatchObject({ nodeId: "artboard-landing-desktop", limit: 50, cursor: "fixture-after-context", contentRevision: graph.submitted[1]?.contentRevision });
  await expect(metadata.getByRole("button", { name: "Показать ещё", exact: true })).toHaveCount(0);
  await screenshot(page, info, "graph-properties-references");
  const related = metadata.getByRole("button", { name: /landing mobile/ });
  await related.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("article.artboard.active")).toHaveAttribute("data-artboard-id", "artboard-landing-mobile");
  await expect(metadata.getByText(graphDescriptions["artboard-landing-mobile"], { exact: true })).toBeVisible();
  await expect(metadata.getByRole("button", { name: /landing desktop/ })).toBeVisible();
  expect(await page.locator(".canvas-space").getAttribute("style")).toBe(camera);
  expect(await page.locator("article.artboard").evaluateAll((elements) => elements.map((element) => element.getAttribute("style")))).toEqual(frames);
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  await chooser.getByRole("combobox", { name: "Страница", exact: true }).selectOption({ label: "Пустая страница" });
  await expect(chooser.getByText("Описание: Пустая страница.", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect(metadata.getByText("Описание: Пустая страница.", { exact: true })).toBeVisible();
  await expect(page.getByText("В выбранном холсте или странице нет макетов для просмотра.", { exact: true })).toBeVisible();
  await expect(page.getByText("Добавьте макет из исходного HTML или React-компонента.", { exact: true })).toHaveCount(0);
  await screenshot(page, info, "graph-empty-page-properties");
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  await chooser.getByRole("combobox", { name: "Холст", exact: true }).selectOption({ label: "Пустой холст" });
  await expect(chooser.getByText("Описание: Пустой холст.", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect(metadata.getByText("Описание: Пустой холст.", { exact: true })).toBeVisible();
  await expect(page.getByText("В выбранном холсте или странице нет макетов для просмотра.", { exact: true })).toBeVisible();
  await screenshot(page, info, "graph-empty-canvas-properties");
  expect(transport.submitted.every((operation) => transport.operations.includes(operation))).toBe(true);
  expect(errors).toEqual([]);
  await info.attach("graph-queries", { body: JSON.stringify(graph.submitted, null, 2), contentType: "application/json" });
});

test("local old revisions expose missing metadata without losing existing frame controls", async ({ page, design }, info) => {
  await createEmpty(design, "page", "Пустая локальная страница");
  await open(page, design);
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  const metadata = page.getByRole("region", { name: "Метаданные дизайна", exact: true });
  await expect(metadata.getByText("Описание для этого объекта не добавлено.", { exact: true })).toBeVisible();
  await expect(metadata).toContainText("Метаданные этой ревизии отсутствуют.");
  await expect(page.getByRole("button", { name: "Параметры рамки", exact: true })).toBeVisible();
  await screenshot(page, info, "graph-properties-missing-local");
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await page.getByRole("button", { name: "Холст и страница", exact: true }).click();
  await page.locator(".page-menu").getByRole("combobox", { name: "Страница", exact: true }).selectOption({ label: "Пустая локальная страница" });
  await page.keyboard.press("Escape");
  await expect(page.getByText("Добавьте макет из исходного HTML или React-компонента.", { exact: true })).toBeVisible();
});

test("partial metadata wraps at a narrow viewport and a foreign revision cannot label the selection", async ({ page, design }, info) => {
  const graph = await graphFixture(page, design);
  graph.partial();
  await open(page, design);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  const metadata = page.getByRole("region", { name: "Метаданные дизайна", exact: true });
  await expect(metadata.getByText("Описание для этого объекта не добавлено.", { exact: true })).toBeVisible();
  await expect(metadata).toContainText("Описания:");
  const bounds = await metadata.boundingBox();
  if (!bounds) throw new Error("Metadata panel is unavailable");
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  expect(await metadata.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await screenshot(page, info, "graph-properties-partial-narrow");
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  graph.wrongRevision();
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect(metadata.getByText("Метаданные другой ревизии", { exact: true })).toBeVisible();
  await expect(metadata.getByRole("button", { name: /landing mobile/ })).toHaveCount(0);
  await screenshot(page, info, "graph-properties-foreign-revision");
});


test("a hidden properties panel does not query graph when the selected frame changes", async ({ page, design }) => {
  const graph = await graphFixture(page, design);
  await open(page, design);
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect.poll(() => graph.submitted.length).toBe(1);
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await page.getByRole("button", { name: "landing mobile", exact: true }).click();
  await expect(page.locator('article[data-artboard-id="artboard-landing-mobile"]')).toHaveClass(/active/);
  await expect(page.locator('article[data-artboard-id="artboard-landing-mobile"] iframe')).toHaveCount(1, { timeout: 60_000 });
  expect(graph.submitted).toHaveLength(1);
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect.poll(() => graph.submitted.length).toBe(2);
  expect(graph.submitted[1]?.nodeId).toBe("artboard-landing-mobile");
});
