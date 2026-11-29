import { pickCommentTarget } from "./comment-target.js";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createDemoProject } from "../../src/project/index.js";
import { test, expect, type DesignScenario } from "../e2e/fixture.js";
import type { Page } from "@playwright/test";

test.use({ actionTimeout: 10_000 });

async function open(page: Page, design: DesignScenario) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.locator("article.artboard.active iframe")).toHaveCount(1, { timeout: 60_000 });
  await expect(page.locator("article.artboard.active .preview-loading")).toHaveCount(0);
}

test("comment placement and discussions are independent and preserve the list state", async ({ page, design }, info) => {
  await open(page, design);
  const place = page.getByRole("button", { name: "Оставить комментарий", exact: true });
  const list = page.getByRole("button", { name: "Все комментарии", exact: true });
  const panel = page.getByRole("complementary", { name: "Контекстная панель" });
  const selected = await page.locator("article.artboard.active").getAttribute("data-artboard-id");
  await expect(place).toBeEnabled();
  await expect(place).toHaveAttribute("aria-pressed", "false");
  await expect(list).toHaveAttribute("aria-expanded", "false");
  await page.locator(".app-header").screenshot({ path: info.outputPath("header-create-enabled.png") });
  await list.click();
  await expect(panel).toBeVisible();
  await expect(list).toHaveAttribute("aria-expanded", "true");
  await page.getByLabel("Фильтр обсуждений", { exact: true }).selectOption("resolved");
  await list.click();
  await expect(panel).not.toBeVisible();
  await expect(list).toHaveAttribute("aria-expanded", "false");
  await list.click();
  await expect(panel).toBeVisible();
  await expect(page.getByLabel("Фильтр обсуждений", { exact: true })).toHaveValue("resolved");
  await place.click();
  await expect(place).toHaveAttribute("aria-pressed", "true");
  await expect(list).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByLabel("Фильтр обсуждений", { exact: true })).toHaveValue("resolved");
  await pickCommentTarget(page, page.locator("article.artboard.active iframe").contentFrame().getByRole("button", { name: "Start your workspace", exact: true }));
  const draft = page.locator(".canvas-comment-composer").getByRole("textbox", { name: "Текст комментария" });
  await expect(draft).toBeVisible();
  await draft.fill("Неотправленный черновик");
  await list.click();
  await expect(panel).not.toBeVisible();
  await expect(draft).toHaveValue("Неотправленный черновик");
  await list.click();
  await expect(panel).toBeVisible();
  await expect(draft).toHaveValue("Неотправленный черновик");
  await expect(page.getByLabel("Фильтр обсуждений", { exact: true })).toHaveValue("resolved");
  await place.click();
  await expect(place).toHaveAttribute("aria-pressed", "false");
  await expect(list).toHaveAttribute("aria-expanded", "true");
  await panel.getByRole("button", { name: "Инспектор", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(list).toHaveAttribute("aria-expanded", "false");
  await list.click();
  await expect(list).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByLabel("Фильтр обсуждений", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await expect(list).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("button", { name: "Закрыть панель", exact: true })).toBeFocused();
  await list.focus();
  await page.keyboard.press("Space");
  await expect(panel).not.toBeVisible();
  await expect(list).toBeFocused();
  expect(await page.locator("article.artboard.active").getAttribute("data-artboard-id")).toBe(selected);
});

test("missing comment capability keeps the action disabled with a keyboard-readable explanation", async ({ page, design }, info) => {
  const identitySchema = z.object({ ok: z.literal(true), data: z.object({ operations: z.array(z.string()) }).passthrough() });
  await page.route("**/api/identity", async (route) => {
    const response = await route.fetch();
    const identity = identitySchema.parse(await response.json());
    identity.data.operations = identity.data.operations.filter((name) => name !== "design_create_comment");
    await route.fulfill({ response, json: identity });
  });
  await open(page, design);
  const place = page.getByRole("button", { name: "Оставить комментарий", exact: true });
  const list = page.getByRole("button", { name: "Все комментарии", exact: true });
  await expect(place).toBeDisabled();
  await expect(place).toHaveAccessibleDescription("Создание комментариев недоступно с текущими правами.");
  await expect(list).toBeEnabled();
  await page.locator(".app-header").screenshot({ path: info.outputPath("header-create-unavailable.png") });
  await place.focus();
  await expect(place).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(place).toHaveAttribute("aria-pressed", "false");
  await expect(list).toHaveAttribute("aria-expanded", "false");
  await list.click();
  await expect(page.getByRole("complementary", { name: "Контекстная панель" })).toBeVisible();
});


test("a detached draft cannot submit against a later render of the same artboard", async ({ page, design }) => {
  await open(page, design);
  const frame = page.locator("article.artboard.active iframe");
  const previousSrc = await frame.getAttribute("src");
  await page.getByRole("button", { name: "Оставить комментарий", exact: true }).click();
  await pickCommentTarget(page, frame.contentFrame().getByRole("button", { name: "Start your workspace", exact: true }));
  const composer = page.locator(".canvas-comment-composer");
  const draft = composer.getByRole("textbox", { name: "Текст комментария" });
  await draft.fill("Сохранить текст после обновления");
  const workspace = page.locator(".workspace");
  const bounds = await workspace.boundingBox();
  if (!bounds) throw new Error("Missing workspace");
  await page.mouse.click(bounds.x + 6, bounds.y + 6);
  await expect(draft).toHaveValue("Сохранить текст после обновления");
  await appendFile(join(design.projectRoot, "src/landing.html"), "\n<!-- changed source revision -->\n");
  await expect.poll(() => frame.getAttribute("src"), { timeout: 60_000 }).not.toBe(previousSrc);
  await expect(draft).toHaveValue("Сохранить текст после обновления");
  await expect(composer.getByRole("button", { name: "Добавить комментарий", exact: true })).toBeDisabled();
  await expect(composer).toContainText("скопируйте текст и выберите элемент заново");
});

test("review mutations refresh comments without waiting for the scene", async ({ page, design }, info) => {
  await open(page, design);
  const frame = page.locator("article.artboard.active iframe");
  const originalFrame = await frame.getAttribute("src");
  const camera = await page.locator(".canvas-space").getAttribute("style");
  let releaseContext = () => {};
  const heldContext = new Promise<void>((resolve) => { releaseContext = resolve; });
  await page.route("**/api/operations/design_get_context", async (route) => {
    await heldContext;
    await route.continue().catch(() => {});
  });
  try {
    await page.getByRole("button", { name: "Оставить комментарий", exact: true }).click();
    await pickCommentTarget(page, frame.contentFrame().getByRole("button", { name: "Start your workspace", exact: true }));
    const composer = page.locator(".canvas-comment-composer");
    await composer.getByRole("textbox", { name: "Текст комментария" }).fill("Refresh isolation");
    await composer.getByText("Параметры комментария", { exact: true }).click();
    await composer.getByLabel("Сохранить снимок области").uncheck();
    await composer.getByRole("button", { name: "Добавить комментарий", exact: true }).click();
    await expect(composer).toHaveCount(0);
    await expect(page.locator(".canvas-thread-popup")).toHaveCount(0);
    await page.locator(".comment-pin").click();
    const popup = page.locator(".canvas-thread-popup");
    await expect(popup).toContainText("Refresh isolation");
    const reply = popup.getByRole("textbox", { name: "Ответ в обсуждении" });
    await reply.fill("Reply without scene refresh");
    await popup.getByRole("button", { name: "Отправить ответ", exact: true }).click();
    await expect(popup).toContainText("Reply without scene refresh");
    await expect(reply).toHaveValue("");
    await reply.focus();
    await expect(reply).toBeFocused();
    await popup.getByRole("button", { name: "Закрыть обсуждение", exact: true }).click();
    await expect(popup.getByRole("button", { name: "Открыть снова", exact: true })).toBeEnabled();
    expect(await frame.getAttribute("src")).toBe(originalFrame);
    expect(await page.locator(".canvas-space").getAttribute("style")).toBe(camera);
    await page.screenshot({ path: info.outputPath("comment-refresh.png") });

    // A successful mutation followed by a failed read must retain its CAS version.
    await page.route("**/api/operations/design_list_comments", (route) => route.abort());
    await popup.getByRole("button", { name: "Открыть снова", exact: true }).click();
    await expect(popup).toContainText("Изменение сохранено, но список обсуждений не обновлён");
    await expect(popup.getByRole("button", { name: "Закрыть обсуждение", exact: true })).toBeEnabled();
    await page.unroute("**/api/operations/design_list_comments");
    await reply.fill("Next version survives read failure");
    await popup.getByRole("button", { name: "Отправить ответ", exact: true }).click();
    await expect(popup).toContainText("Next version survives read failure");
    await expect(reply).toHaveValue("");

    // Mutation failures preserve the draft, and never trigger a retry POST.
    let failedPosts = 0;
    await page.route("**/api/operations/design_reply_comment", (route) => {
      failedPosts += 1;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "thread_conflict", message: "Fixture thread conflict" } }) });
    });
    await reply.fill("Keep this draft");
    await popup.getByRole("button", { name: "Отправить ответ", exact: true }).click();
    await expect(popup).toContainText("Fixture thread conflict");
    await expect(reply).toHaveValue("Keep this draft");
    expect(failedPosts).toBe(1);
    releaseContext();
    await page.unroute("**/api/operations/design_get_context");
    // A real source edit still reaches the existing full refresh via SSE.

    await appendFile(join(design.projectRoot, "src/landing.html"), "\n<!-- refresh source -->\n");
    await expect.poll(() => frame.getAttribute("src"), { timeout: 60_000 }).not.toBe(originalFrame);
    await page.unroute("**/api/operations/design_reply_comment");
    const otherRoot = join(design.root, "other-project");
    await createDemoProject(otherRoot);
    let releaseReply = () => {};
    const heldReply = new Promise<void>((resolve) => { releaseReply = resolve; });
    let replySaved = false;
    await page.route("**/api/operations/design_reply_comment", async (route) => {
      const response = await route.fetch();
      replySaved = true;
      await heldReply;
      await route.fulfill({ response }).catch(() => {});
    });
    await reply.fill("Late reply belongs to the previous project");
    await popup.getByRole("button", { name: "Отправить ответ", exact: true }).click();
    await expect.poll(() => replySaved).toBe(true);
    try {
      await page.getByTitle("Действия проекта", { exact: true }).click();
      await page.locator(".project-menu").getByRole("button", { name: "Открыть папку", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Открыть проект", exact: true });
      await dialog.getByLabel("Папка проекта", { exact: true }).fill(otherRoot);
      const oldFrame = await frame.getAttribute("src");
      const opened = page.waitForResponse((response) => response.url().endsWith("/design_open_project"));
      await dialog.getByRole("button", { name: "Открыть", exact: true }).click();
      const nextProject = z.object({ ok: z.literal(true), data: z.object({ workingCopyId: z.string() }) }).parse(await (await opened).json());
      expect(nextProject.data.workingCopyId).not.toBe(design.workingCopyId);
      await expect(dialog).not.toBeVisible();
      await expect.poll(() => frame.getAttribute("src"), { timeout: 60_000 }).not.toBe(oldFrame);
      releaseReply();
      await page.getByRole("button", { name: "Все комментарии", exact: true }).click();
      await expect(page.locator(".thread-list-item")).toHaveCount(0);
      await expect(popup).toHaveCount(0);
    } finally {
      releaseReply();
    }

  } finally {
    releaseContext();
    await page.unroute("**/api/operations/design_get_context");
  }
});
