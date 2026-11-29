import { pickCommentTarget } from "./comment-target.js";
import { dirname } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { Page } from "@playwright/test";
import { test, expect } from "../e2e/fixture.js";
import { captureSchema } from "../e2e/schemas.js";

test.use({ actionTimeout: 15_000 });

async function projectAction(page: Page, name: string) {
  await page.locator(".project-menu-toggle").click();
  await page.getByRole("button", { name, exact: true }).click();
}

async function selectArtboard(page: Page, name: RegExp) {
  await projectAction(page, "Открыть навигацию");
  await page.getByRole("treeitem", { name }).click();
}

async function zoomAction(page: Page, name: string) {
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
  await page.getByRole("button", { name, exact: true }).click();
  if (name === "Увеличить масштаб" || name === "Уменьшить масштаб")
    await page.getByRole("button", { name: "Масштаб", exact: true }).click();
}

async function measureThreadPopup(page: Page) {
  return page.locator(".canvas-thread-popup").evaluate((popup) => {
    const header = popup.querySelector(".canvas-comment-heading");
    const close = popup.querySelector('[aria-label="Закрыть комментарий"]');
    const summary = Array.from(popup.querySelectorAll("summary")).find(
      (element) => element.textContent?.trim() === "Контекст и проверка",
    );
    const viewControls = document.querySelector(".zoom-control");
    const tools = document.querySelector(".editor-toolbar");
    if (!header || !close || !summary || !viewControls || !tools)
      throw new Error("Thread popup or fixed controls are unavailable");
    const bounds = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    };
    const overlap = (
      first: ReturnType<typeof bounds>,
      second: ReturnType<typeof bounds>,
    ) => {
      const width = Math.max(0, Math.min(first.right, second.right) - Math.max(first.left, second.left));
      const height = Math.max(0, Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top));
      return width * height;
    };
    const popupBounds = bounds(popup);
    const headerBounds = bounds(header);
    const closeBounds = bounds(close);
    const summaryBounds = bounds(summary);
    const viewBounds = bounds(viewControls);
    const toolBounds = bounds(tools);
    return {
      viewport: { width: innerWidth, height: innerHeight },
      popup: popupBounds,
      header: headerBounds,
      close: closeBounds,
      summary: summaryBounds,
      viewControls: viewBounds,
      tools: toolBounds,
      popupViewOverlap: overlap(popupBounds, viewBounds),
      popupToolsOverlap: overlap(popupBounds, toolBounds),
      headerViewOverlap: overlap(headerBounds, viewBounds),
      closeViewOverlap: overlap(closeBounds, viewBounds),
      summaryToolsOverlap: overlap(summaryBounds, toolBounds),
    };
  });
}

test("editor preserves prototype and camera; Helpra desktop, narrow, system, library and real preview captures", async ({
  design,
  page,
}, testInfo) => {
  const artifact = dirname(testInfo.project.outputDir);
  await mkdir(artifact, { recursive: true });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(design.controlOrigin);
  await page.screenshot({ path: `${artifact}/entry-desktop.png` });
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await page
    .getByRole("button", { name: new RegExp(design.projectId) })
    .click();
  await selectArtboard(page, /landing desktop/);
  const frame = page.frameLocator("article.artboard.active iframe");
  await expect(
    frame.getByRole("button", { name: "Start your workspace", exact: true }),
  ).toBeVisible();
  await zoomAction(page, "Весь холст");
  await expect(page.locator("article.artboard iframe")).toHaveCount(2);
  await expect(
    page
      .frameLocator('article[data-artboard-id="artboard-landing-mobile"] iframe')
      .getByRole("button", { name: "Start your workspace", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".artboard-placeholder img")).toHaveCount(0);
  await page.screenshot({ path: `${artifact}/editor-canvas-all.png` });
  await zoomAction(page, "Уместить макет");
  await projectAction(page, "Открыть навигацию");
  await expect(
    page.getByRole("treeitem", { name: /landing desktop/ }).locator(".."),
  ).toHaveCSS("box-shadow", "none");
  await page.getByRole("button", { name: "Закрыть навигацию", exact: true }).click();
  await page.screenshot({ path: `${artifact}/editor-desktop.png` });
  await page.locator(".project-menu-toggle").click();
  await page.screenshot({ path: `${artifact}/project-menu.png` });
  await page.locator(".project-menu-toggle").click();
  await page.getByRole("button", { name: "Просмотр", exact: true }).click();
  await frame
    .getByRole("button", { name: "Start your workspace", exact: true })
    .click();
  await expect(frame.locator("#notice")).toHaveText(
    "Your workspace is ready to begin.",
  );
  const iframeUrl = await page.locator("article.artboard.active iframe").getAttribute("src");
  await page.getByRole("button", { name: "Комментарии", exact: true }).click();
  await expect(frame.locator("#notice")).toHaveText(
    "Your workspace is ready to begin.",
  );
  expect(await page.locator("article.artboard.active iframe").getAttribute("src")).toBe(
    iframeUrl,
  );
  await pickCommentTarget(page, frame.getByRole("button", { name: "Start your workspace", exact: true }));
  await page.getByText("Параметры комментария", { exact: true }).click();
  await expect(page.getByLabel("ID компонента", { exact: true })).toHaveValue(
    "component-button",
  );
  await page
    .getByLabel("Текст комментария", { exact: true })
    .fill("Проверьте общий primary Button во всех холстах.");
  const created = page.waitForResponse((response) =>
    response.url().endsWith("/design_create_comment"),
  );
  await page
    .getByRole("button", { name: "Добавить комментарий", exact: true })
    .click();
  expect((await created).status()).toBe(200);
  await expect(page.locator(".canvas-comment-composer")).toHaveCount(0);
  await expect(page.locator(".canvas-thread-popup")).toHaveCount(0);
  await page.locator(".comment-pin").click();
  await expect(
    page
      .locator(".thread-messages p")
      .getByText("Проверьте общий primary Button во всех холстах.", {
        exact: true,
      }),
  ).toBeVisible();
  await page.screenshot({ path: `${artifact}/editor-comment.png` });
  const commentLists = await Promise.all(
    [
      {},
      { pageId: "page-landing" },
      { pageId: "page-landing", status: "open" },
    ].map((query) =>
      design.client.operation(
        "design_list_comments",
        { workingCopyId: design.workingCopyId, ...query },
        z.json(),
      ),
    ),
  );
  await writeFile(
    `${artifact}/comment-lists-debug.json`,
    JSON.stringify(commentLists, null, 2),
  );
  const handoffResponsePromise = page.waitForResponse((response) =>
    response.url().endsWith("/design_prepare_handoff"),
  );
  await page.getByRole("button", { name: "Все комментарии", exact: true }).click();
  await page.getByText("Передать агенту", { exact: true }).click();
  await page
    .getByRole("button", { name: "Все открытые на странице", exact: true })
    .click();
  const handoffResponse = await handoffResponsePromise;
  await writeFile(
    `${artifact}/handoff-debug.json`,
    JSON.stringify(
      {
        input: handoffResponse.request().postDataJSON(),
        result: await handoffResponse.json(),
      },
      null,
      2,
    ),
  );
  await expect(
    page.getByLabel("Контекст для агента", { exact: true }),
  ).toHaveValue(/component-button/);
  const handoff = await page
    .getByLabel("Контекст для агента", { exact: true })
    .inputValue();
  expect(handoff).toContain(design.workingCopyId);
  expect(handoff).toContain("threadVersion");
  await page.getByRole("button", { name: "Закрыть", exact: true }).click();
  await projectAction(page, "Дизайн-система");
  await expect(page.getByRole("heading", { name: /Helpra/ })).toBeVisible();
  await expect(page.getByRole("rowheader", { name: "foundation.color.brand.copper", exact: true })).toBeVisible();
  await page.screenshot({ path: `${artifact}/system-desktop.png` });
  await page.getByRole("link", { name: /^Файлы/ }).click();
  await expect(page.getByRole("button", { name: /^rules\/.+\.md / })).toHaveCount(13);
  await page.screenshot({ path: `${artifact}/system-rules.png` });
  await projectAction(page, "Компоненты");
  await page.getByLabel("Каталог компонентов").getByRole("button", { name: /^Button\s/ }).click();
  await expect(
    page.getByRole("heading", { name: "Button", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Использования и документация", exact: true })
    .click();
  await expect(page.locator(".usage-list button").first()).toBeVisible();
  await page.screenshot({ path: `${artifact}/components-desktop.png` });
  await selectArtboard(page, /landing desktop/);
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await page.getByRole("button", { name: "Просмотр", exact: true }).click();
  await zoomAction(page, "Увеличить масштаб");
  const zoom = await page.locator(".zoom-control>span").first().textContent();
  await expect
    .poll(async () => {
      const saved = await design.client.operation(
        "design_list_projects",
        {},
        z.object({
          projects: z.array(
            z.object({
              workingCopyId: z.string(),
              uiState: z
                .object({ camera: z.object({ zoom: z.number() }) })
                .optional(),
            }),
          ),
        }),
      );
      return saved.projects.find(
        (entry) => entry.workingCopyId === design.workingCopyId,
      )?.uiState?.camera.zoom;
    })
    .toBeCloseTo(Number(zoom?.replace("%", "")) / 100, 1);
  await page.reload();
  await expect(page.locator(".zoom-control>span").first()).toHaveText(
    zoom ?? "",
  );
  await expect(page.getByLabel("Ключ доступа", { exact: true })).toHaveCount(0);
  await projectAction(page, "Открыть навигацию");
  await expect(
    page.getByRole("treeitem", { name: /landing desktop/ }),
  ).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Закрыть навигацию", exact: true }).click();
  await expect(page.locator("article.artboard.active iframe")).toHaveCount(1);
  await zoomAction(page, "Весь холст");
  await expect(page.locator("article.artboard iframe")).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await zoomAction(page, "Уместить макет");
  await page.screenshot({ path: `${artifact}/editor-narrow.png` });
  await page.locator(".project-menu-toggle").click();
  await expect(
    page.getByRole("button", { name: "Импорт", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: `${artifact}/actions-narrow.png` });
  await page.getByRole("button", { name: "Импорт", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Импортировать макет", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Закрыть окно", exact: true }).click();
  await page.locator(".project-menu-toggle").click();
  await page.getByRole("button", { name: "Проверить", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Проверить проект", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Закрыть окно", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Экспорт", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Все комментарии", exact: true }).click();
  await page.locator(".thread-preview").first().click();
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await page.getByText("Контекст и проверка", { exact: true }).click();
  await expect(
    page.getByText("Сохранённый снимок сценария", { exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: `${artifact}/editor-comment-narrow.png` });
  await expect(page.locator(".message p").first()).toHaveCSS(
    "font-size",
    "15px",
  );
  const reply = page.getByLabel("Ответ в обсуждении", { exact: true });
  await expect(reply).toHaveCSS("font-size", "16px");
  await reply.scrollIntoViewIfNeeded();
  const popupGeometry = await measureThreadPopup(page);
  await writeFile(
    `${artifact}/thread-popup-geometry-narrow.json`,
    JSON.stringify(popupGeometry, null, 2),
  );
  await page.screenshot({ path: `${artifact}/editor-reply-narrow.png` });
  expect(popupGeometry.popupViewOverlap).toBe(0);
  expect(popupGeometry.popupToolsOverlap).toBe(0);
  expect(popupGeometry.headerViewOverlap).toBe(0);
  expect(popupGeometry.closeViewOverlap).toBe(0);
  expect(popupGeometry.popup.left).toBeGreaterThanOrEqual(0);
  expect(popupGeometry.popup.right).toBeLessThanOrEqual(popupGeometry.viewport.width);
  const cameraBeforeClose = await page.locator(".canvas-space").getAttribute("style");
  await page
    .getByRole("button", { name: "Закрыть комментарий", exact: true })
    .click();
  await expect(page.locator(".canvas-thread-popup")).toHaveCount(0);
  expect(await page.locator(".canvas-space").getAttribute("style")).toBe(cameraBeforeClose);
  await writeFile(
    `${artifact}/thread-popup-close-narrow.json`,
    JSON.stringify({ closed: true, cameraUnchanged: true }, null, 2),
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
  ).toBe(false);
  await projectAction(page, "Открыть навигацию");
  await expect(
    page.getByRole("tree", { name: "Холсты, страницы и макеты", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: `${artifact}/navigation-narrow.png` });
  await expect(page.getByLabel("Найти макет", { exact: true })).toHaveCSS(
    "font-size",
    "16px",
  );
  await expect(
    page.getByRole("treeitem", { name: /landing desktop/ }),
  ).toHaveCSS("font-size", "15px");
  await page.getByRole("button", { name: "Закрыть навигацию", exact: true }).click();
  await projectAction(page, "Дизайн-система");
  const foundation = page.getByRole("table", { name: /^foundation:/ });
  await expect(foundation).toBeVisible();
  await page.screenshot({ path: `${artifact}/system-narrow.png` });
  await expect(foundation.getByRole("rowheader").first().locator("code")).toHaveCSS(
    "font-size",
    "14px",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
  ).toBe(false);
  const colorValue = foundation.getByRole("button", { name: /^Скопировать / }).first().locator("code");
  await expect(colorValue).toHaveCSS("overflow-wrap", "anywhere");
  await expect(foundation.getByRole("cell").first()).toHaveCSS("display", "block");
  await page.setViewportSize({ width: 900, height: 900 });
  await page.locator(".project-menu-toggle").click();
  await expect(
    page.getByRole("button", { name: "Импорт", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Проверить", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Экспорт", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: `${artifact}/editor-medium.png` });
  for (const id of [
    "artboard-landing-desktop",
    "artboard-landing-mobile",
    "artboard-app-desktop",
    "artboard-app-mobile",
    "artboard-admin-desktop",
    "artboard-admin-mobile",
  ]) {
    const capture = await design.client.operation(
      "design_screenshot_artboard",
      {
        workingCopyId: design.workingCopyId,
        artboardId: id,
        contentRevision: design.contentRevision,
      },
      captureSchema,
    );
    const response = await design.client.request(capture.resource.url);
    await writeFile(
      `${artifact}/demo-${id}.png`,
      Buffer.from(await response.arrayBuffer()),
    );
    await writeFile(
      `${artifact}/demo-${id}.json`,
      JSON.stringify(capture, null, 2),
    );
  }
  expect(errors).toEqual([]);
  await writeFile(
    `${artifact}/interaction-results.json`,
    JSON.stringify(
      {
        iframeUrlStableAcrossMode: true,
        statePreserved: true,
        cameraPersisted: true,
        canvasLiveIframes: 2,
        noHorizontalOverflowAt390: true,
        errors,
      },
      null,
      2,
    ),
  );
});
