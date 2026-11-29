import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import { annotationListResultSchema } from "../../src/contracts/annotations.js";
import { contextSchema, registrySchema } from "../../src/ui/models.js";
import { createService } from "../../src/service/index.js";
import { createDemoProject } from "../../src/project/index.js";
import { ScenarioClient } from "../e2e/http-client.js";
import { test, expect } from "../e2e/fixture.js";
import {
  publishedViewer,
  seedViewerProjects,
  viewerPreviewOrigin,
} from "./viewerFixture.js";

test.use({ actionTimeout: 15_000 });
const diagnostics = new WeakMap<Page, unknown[]>();
test.beforeEach(async ({ page }) => {
  const entries: unknown[] = [];
  diagnostics.set(page, entries);
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning")
      entries.push({
        type: message.type(),
        text: message.text().replace(/https?:\/\/\S+/g, "[URL]"),
      });
  });
  page.on("response", (response) => {
    if (response.status() < 400) return;
    const url = new URL(response.url());
    entries.push({
      type: "response",
      status: response.status(),
      path: url.pathname.replace(/render-[a-f0-9-]{36}/g, "[render]"),
      queryKeys: [...url.searchParams.keys()],
    });
  });
  page.on("requestfailed", (request) => {
    const url = new URL(request.url());
    entries.push({
      type: "requestfailed",
      path: url.pathname.replace(/render-[a-f0-9-]{36}/g, "[render]"),
      failure: request.failure()?.errorText,
    });
  });
});
test.afterEach(async ({ page }, info) => {
  await info.attach("viewer-diagnostics", {
    body: JSON.stringify(diagnostics.get(page) ?? [], null, 2),
    contentType: "application/json",
  });
});

async function screenshot(page: Page, info: TestInfo, name: string) {
  const artifacts = dirname(info.project.outputDir);
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, `${name}.png`) });
}

async function connect(page: Page, token: string) {
  await page.getByLabel("Ключ доступа", { exact: true }).fill(token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
}

async function projectAction(page: Page, name: string) {
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await page
    .locator(".project-menu")
    .getByRole("button", { name, exact: true })
    .click();
}

async function zoom(page: Page, name: string) {
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

test("local editor keeps actions and approved flat composition", async ({
  design,
  page,
}, info) => {
  const baseline = process.env.HELPRA_UI_BASELINE_DIR;
  if (baseline) {
    const root = join(design.root, "baseline-project");
    await createDemoProject(root);
    const reference = await createService({
      stateDir: join(design.root, "baseline-state"),
      token: design.token,
      controlPort: 0,
      previewPort: 0,
      uiDir: baseline,
    });
    try {
      const client = new ScenarioClient(reference.controlOrigin, design.token);
      const project = await client.operation(
        "design_open_project",
        { rootPath: root },
        contextSchema,
      );
      await page.goto(
        `${reference.controlOrigin}/?workingCopyId=${project.workingCopyId}`,
      );
      await screenshot(page, info, "baseline-login");
      await connect(page, design.token);
      await expect(
        page
          .frameLocator("article.artboard.active iframe")
          .getByRole("heading")
          .first(),
      ).toBeVisible();
      await screenshot(page, info, "baseline-local-canvas");
      await page.getByTitle("Действия проекта", { exact: true }).click();
      await screenshot(page, info, "baseline-local-menu");
    } finally {
      await reference.close();
    }
  }
  await page.goto(
    `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`,
  );
  await screenshot(page, info, "viewer-login");
  await connect(page, design.token);
  await expect(
    page
      .frameLocator("article.artboard.active iframe")
      .getByRole("heading")
      .first(),
  ).toBeVisible();
  await screenshot(page, info, "local-canvas");
  await page.getByTitle("Действия проекта", { exact: true }).click();
  for (const name of [
    "Новый проект",
    "Открыть папку",
    "Клонировать",
    "Импорт",
    "Проверить",
  ])
    await expect(
      page.locator(".project-menu").getByRole("button", { name, exact: true }),
    ).toBeVisible();
  await screenshot(page, info, "local-menu");
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Оставить комментарий", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Заметка", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: /Параметры рамки:/ }).first(),
  ).toBeVisible();
});

test("published viewer keeps live inspection and reads while all mutation paths stay unavailable", async ({
  design,
  page,
}, info) => {
  const seeded = await seedViewerProjects(design);
  const transport = await publishedViewer(page, design, seeded.publication, "read-only");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(design.controlOrigin);
  await connect(page, design.token);
  await expect(
    page.getByRole("heading", { name: "Опубликованные проекты", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".recent-list>button")).toHaveCount(2);
  await expect(page.locator(".recent-list")).toContainText(
    "Business · example-org/design-assets dev · bbbbbbbbbbbb · Актуально",
  );
  await expect(page.locator(".recent-list")).toContainText(
    "Works · example-org/design-assets dev · bbbbbbbbbbbb · Актуально",
  );
  for (const name of ["Новый проект", "Открыть папку", "Клонировать"])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  await screenshot(page, info, "published-project-picker");
  await page
    .locator(".recent-list>button")
    .filter({ hasText: "Business" })
    .click();
  const frame = page.frameLocator("article.artboard.active iframe");
  await expect(
    frame.getByRole("button", { name: "Start your workspace", exact: true }),
  ).toBeVisible();
  expect(
    await page.locator("article.artboard.active iframe").getAttribute("src"),
  ).toMatch(new RegExp(`^${viewerPreviewOrigin}/renders/`));
  await screenshot(page, info, "published-canvas");
  await page.getByTitle("Действия проекта", { exact: true }).click();
  const menu = page.locator(".project-menu");
  for (const name of [
    "Импорт",
    "Проверить",
    "Новый проект",
    "Открыть папку",
    "Клонировать",
  ])
    await expect(menu.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  await expect(menu).toContainText("Просмотр · только чтение");
  await expect(menu).toContainText("Проверено");
  await screenshot(page, info, "published-project-menu");
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await expect(page.getByRole("button", { name: "Оставить комментарий", exact: true })).toBeDisabled();
  for (const name of ["Текст", "Заметка"])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  await expect(
    page.getByRole("button", { name: /Параметры рамки:/ }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Холст и страница", exact: true })
    .click();
  for (const name of ["Новая страница", "Новый макет", "Создать холст"])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  await screenshot(page, info, "published-page-chooser");
  await page
    .getByRole("button", { name: "Открыть навигацию", exact: true })
    .click();
  await expect(page.getByRole("button", { name: /^Действия:/ })).toHaveCount(0);
  await page
    .getByRole("treeitem", { name: "Overview", exact: true })
    .first()
    .dblclick();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Закрыть навигацию", exact: true })
    .click();
  await zoom(page, "Весь холст");
  const note = page.locator(
    `[data-annotation-id="${seeded.annotation.annotationId}"]`,
  );
  await expect(note).toBeVisible();
  const before = await design.client.operation(
    "design_list_annotations",
    { workingCopyId: design.workingCopyId, pageId: "page-landing" },
    annotationListResultSchema,
  );
  await note.dblclick();
  await note.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Backspace");
  const box = await note.boundingBox();
  if (!box) throw new Error("Published note unavailable");
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + 60, { steps: 5 });
  await page.mouse.up();
  await expect(
    page.getByRole("textbox", { name: "Редактировать текст", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Изменить текст", exact: true }),
  ).toHaveCount(0);
  expect(
    await design.client.operation(
      "design_list_annotations",
      { workingCopyId: design.workingCopyId, pageId: "page-landing" },
      annotationListResultSchema,
    ),
  ).toEqual(before);
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect(
    page.getByRole("complementary", { name: "Контекстная панель" }),
  ).toContainText("Published note · read only");
  await screenshot(page, info, "published-note-read-only");
  await page
    .getByRole("button", { name: "Закрыть панель", exact: true })
    .click();
  await frame
    .getByRole("button", { name: "Start your workspace", exact: true })
    .click();
  await page.getByRole("button", { name: "Свойства", exact: true }).click();
  await expect(page.locator(".selected-text")).toContainText(
    "Start your workspace",
  );
  await expect(
    page.getByRole("button", { name: "Комментировать", exact: true }),
  ).toHaveCount(0);
  await screenshot(page, info, "published-dom-inspection");
  await page
    .getByRole("button", { name: "Закрыть панель", exact: true })
    .click();
  const cameraBefore = await page
    .locator(".canvas-space")
    .evaluate((element) => getComputedStyle(element).transform);
  const surface = await page.locator(".workspace").boundingBox();
  if (!surface) throw new Error("Workspace unavailable");
  await page.mouse.move(surface.x + surface.width - 80, surface.y + 180);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(surface.x + surface.width - 35, surface.y + 210, {
    steps: 5,
  });
  await page.mouse.up({ button: "right" });
  await expect
    .poll(() =>
      page
        .locator(".canvas-space")
        .evaluate((element) => getComputedStyle(element).transform),
    )
    .not.toBe(cameraBefore);
  const cameraAfter = await page
    .locator(".canvas-space")
    .evaluate((element) => getComputedStyle(element).transform);
  await expect
    .poll(
      async () =>
        (
          await design.client.operation(
            "design_list_projects",
            {},
            registrySchema,
          )
        ).projects.find((copy) => copy.workingCopyId === design.workingCopyId)
          ?.uiState?.camera.x,
    )
    .not.toBe(0);
  await page
    .getByRole("button", { name: "Все комментарии", exact: true })
    .click();
  await page.getByRole("button", { name: /Increase primary button/ }).click();
  await expect(page.locator(".thread-messages")).toContainText(
    "Increase primary button corner radius",
  );
  await expect(
    page.getByRole("textbox", { name: "Ответ в обсуждении", exact: true }),
  ).toHaveCount(0);
  for (const name of [
    "Отправить ответ",
    "Закрыть обсуждение",
    "Открыть снова",
    "Вернуть в работу",
  ])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  await screenshot(page, info, "published-thread-read-only");
  await page
    .getByRole("button", { name: "Закрыть комментарий", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Закрыть панель", exact: true })
    .click();
  await projectAction(page, "История ревизий");
  await expect(
    page.getByRole("button", { name: "Восстановить", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByLabel("Ревизия для сравнения", { exact: true }),
  ).toBeVisible();
  await projectAction(page, "Холст");
  expect(
    await page
      .locator(".canvas-space")
      .evaluate((element) => getComputedStyle(element).transform),
  ).toBe(cameraAfter);
  await projectAction(page, "Снимок");
  const capture = page.getByRole("dialog", {
    name: "Снимок макета",
    exact: true,
  });
  await capture
    .getByRole("button", { name: "Сделать снимок", exact: true })
    .click();
  await expect(
    capture.getByRole("button", { name: "Скачать PNG", exact: true }),
  ).toBeVisible();
  await screenshot(page, info, "published-capture");
  const download = page.waitForEvent("download");
  await capture
    .getByRole("button", { name: "Скачать PNG", exact: true })
    .click();
  expect((await download).suggestedFilename()).toMatch(/\.png$/);
  await capture.getByRole("button", { name: "Закрыть", exact: true }).click();
  await page.getByRole("button", { name: "Экспорт", exact: true }).click();
  const exportDialog = page.getByRole("dialog", {
    name: "Экспорт проекта",
    exact: true,
  });
  await expect(exportDialog).toBeVisible();
  await exportDialog
    .getByRole("button", { name: "Подготовить экспорт", exact: true })
    .click();
  await expect(exportDialog.locator(".download-result a")).toHaveCount(1);
  const exportDownload = page.waitForEvent("download");
  await exportDialog.locator(".download-result a").click();
  expect((await exportDownload).suggestedFilename()).toMatch(/\.png$/);
  await screenshot(page, info, "published-export");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Закрыть", exact: true })
    .click();
  await page.reload();
  await expect(page.locator(".workspace")).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".canvas-space")
        .evaluate((element) => getComputedStyle(element).transform),
    )
    .toBe(cameraAfter);
  await projectAction(page, "Все проекты");
  await page
    .locator(".recent-list>button")
    .filter({ hasText: "Works" })
    .click();
  await expect(
    page
      .frameLocator("article.artboard.active iframe")
      .getByRole("heading")
      .first(),
  ).toBeVisible();
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await expect(page.locator(".project-menu")).toContainText(
    "Works · example-org/design-assets dev · bbbbbbbbbbbb · Актуально",
  );
  await screenshot(page, info, "published-works-git");
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot(page, info, "published-narrow");
  const actions = await page.locator(".header-actions").boundingBox();
  if (!actions) throw new Error("Viewer header actions unavailable");
  expect(actions.x + actions.width).toBeLessThanOrEqual(390);
  const projectButton = await page
    .locator(".project-menu-toggle")
    .boundingBox();
  if (!projectButton) throw new Error("Viewer project switch unavailable");
  expect(projectButton.x + projectButton.width).toBeLessThanOrEqual(actions.x);
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await screenshot(page, info, "published-narrow-menu");
  expect(
    transport.submitted.every((operation) =>
      transport.operations.includes(operation),
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
});
