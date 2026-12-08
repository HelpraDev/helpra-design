import { pickCommentTarget } from "./comment-target.js";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { createServer, type Server } from "node:https";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, type Locator, type Route, type TestInfo } from "@playwright/test";
import { z } from "zod";
import { createService } from "../../src/service/index.js";
import { createThreadInputSchema, threadCoreSchema } from "../../src/contracts/review.js";

import { serverFixture } from "../service/server-harness.js";

test.use({ ignoreHTTPSErrors: true, actionTimeout: 15_000 });

async function expectClearance(popup: Locator, panel: Locator | null, controls: Locator[], info: TestInfo, name: string) {
  await expect(popup).toBeVisible();
  if (panel) await expect(panel).toBeVisible();
  const overlaps = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  if (panel) await expect.poll(async () => {
    const popupBounds = await popup.boundingBox();
    const panelBounds = await panel.boundingBox();
    return popupBounds && panelBounds ? overlaps(popupBounds, panelBounds) : true;
  }, { message: `${name}: popup intersects the panel` }).toBe(false);
  const popupBounds = await popup.boundingBox();
  const panelBounds = panel ? await panel.boundingBox() : null;
  const viewport = popup.page().viewportSize();
  if (!popupBounds || !viewport || (panel && !panelBounds)) throw new Error("Missing popup, panel or viewport bounds");
  expect(popupBounds.x).toBeGreaterThanOrEqual(0);
  expect(popupBounds.y).toBeGreaterThanOrEqual(0);
  expect(popupBounds.x + popupBounds.width).toBeLessThanOrEqual(viewport.width);
  expect(popupBounds.y + popupBounds.height).toBeLessThanOrEqual(viewport.height);
  const controlBounds = [];
  for (const control of controls) {
    await control.scrollIntoViewIfNeeded();
    await expect(control).toBeVisible();
    const bounds = await control.boundingBox();
    if (!bounds) throw new Error(`Missing ${name} control bounds`);
    if (panelBounds) expect(overlaps(bounds, panelBounds), `${name}: control intersects the panel`).toBe(false);
    const hit = await control.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return target === element || Boolean(target && element.contains(target));
    });
    expect(hit, `${name}: control is obscured`).toBe(true);
    controlBounds.push(bounds);
  }
  await writeFile(info.outputPath(`${name}-bounds.json`), JSON.stringify({ viewport, popupBounds, panelBounds, controlBounds }, null, 2));
}

test("a human creates and reopens a published element comment through the UI", async ({ page }, info) => {
  const fixture = await serverFixture();
  let service: Awaited<ReturnType<typeof createService>> | undefined;
  let control: Server | undefined;
  let preview: Server | undefined;
  try {
    const keyPath = join(fixture.directory, "key.pem");
    const certPath = join(fixture.directory, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
    const tls = { key: await readFile(keyPath), cert: await readFile(certPath) };
    const proxy = (target: () => string | undefined) => createServer(tls, (incoming, outgoing) => {
      const origin = target();
      if (!origin) { outgoing.writeHead(503); outgoing.end(); return; }
      const forwarded = request(new URL(incoming.url ?? "/", origin), { method: incoming.method, headers: incoming.headers }, (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      });
      forwarded.on("error", () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
      incoming.pipe(forwarded);
    });
    async function listen(server: Server): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing local proxy address");
      return `https://localhost:${address.port}`;
    }
    control = proxy(() => service?.controlListenerOrigin);
    preview = proxy(() => service?.previewListenerOrigin);
    fixture.server.controlOrigin = await listen(control);
    fixture.server.previewOrigin = await listen(preview);
    service = await createService(fixture);

    const originals = service.operations;
    async function original(workingCopyId: string, threadId: string) {
      const result = await originals.execute("design_screenshot_comment", { workingCopyId, threadId, mode: "original" }, { kind: "agent", trustedLocal: false });
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    }
    await page.goto(fixture.server.controlOrigin);
    await page.reload();
    const key = page.getByLabel("Ключ доступа", { exact: true });
    await expect(key).toBeVisible();
    const connect = page.getByRole("button", { name: "Подключиться", exact: true });
    let identityRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/identity") identityRequests += 1;
    });
    await connect.click();
    expect(await key.evaluate((element) => element instanceof HTMLInputElement && element.validity.valueMissing)).toBe(true);
    await expect(key).toBeFocused();
    expect(identityRequests).toBe(0);
    await key.fill("   ");
    await connect.click();
    await expect(page.getByRole("alert")).toContainText("Введите ключ доступа.");
    expect(identityRequests).toBe(0);
    await key.fill("invalid-fixture-key");
    const invalidIdentity = page.waitForResponse((response) => response.url().endsWith("/api/identity"));
    await connect.click();
    expect((await invalidIdentity).ok()).toBe(false);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(key).toHaveValue("invalid-fixture-key");
    await page.reload();
    await expect(key).toBeVisible();
    await writeFile(info.outputPath("connection-reload-state.json"), JSON.stringify({
      nonemptyAfterReload: await key.evaluate((element) => element instanceof HTMLInputElement && element.value.length > 0),
    }));
    // Model a restored password value without dispatching input/change; its actual source is unknown.
    await key.evaluate((element, value) => {
      if (!(element instanceof HTMLInputElement)) throw new Error("Expected password input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (!setter) throw new Error("Missing native input setter");
      setter.call(element, value);
    }, fixture.token);
    expect(await key.evaluate((element) => element instanceof HTMLInputElement && element.value.length > 0)).toBe(true);
    await page.screenshot({ path: info.outputPath("connection-restored.png") });
    await expect(connect).toBeEnabled({ timeout: 3000 });
    const identityResponse = page.waitForResponse((response) => response.url().endsWith("/api/identity"));
    await connect.click();
    const identity = z.object({ ok: z.literal(true), data: z.object({ actor: z.literal("human"), mode: z.literal("server"), operations: z.array(z.string()) }) }).parse(await (await identityResponse).json());
    expect(identity.data.operations).toContain("design_create_comment");
    await expect(page.getByRole("heading", { name: "Опубликованные проекты", exact: true })).toBeVisible();
    async function openLanding() {
      const project = page.locator(".project-accordion-item").first();
      await project.locator(".project-row-trigger").click();
      await project.locator(".project-canvas-main").or(project.locator(".project-empty-canvases button")).first().click();
    }
    await openLanding();
    const board = page.locator("article.artboard.active");
    const frame = board.locator("iframe");
    await expect(frame).toHaveCount(1, { timeout: 60_000 });
    await expect(board.locator(".preview-loading")).toHaveCount(0, { timeout: 60_000 });
    const place = page.getByRole("button", { name: "Оставить комментарий", exact: true });
    const list = page.getByRole("button", { name: "Все комментарии", exact: true });
    await expect(place).toBeEnabled();
    await expect(list).toBeEnabled();
    await page.locator(".app-header").screenshot({ path: info.outputPath("published-human-header.png") });
    await page.getByRole("button", { name: "Свойства", exact: true }).click();
    const panel = page.locator(".minimal-inspector, .discussions-panel");
    await frame.contentFrame().getByRole("button", { name: "Start your workspace", exact: true }).click();
    await expect(panel.locator(".selection-title")).toContainText("button");
    await place.click();
    const composer = page.locator(".canvas-comment-composer");
    await expect(composer).toBeVisible();
    await composer.getByRole("textbox", { name: "Текст комментария" }).fill("QA: проверить выбранную кнопку");
    await composer.getByRole("button", { name: "Новый комментарий", exact: true }).click();
    await expect(composer.locator(".comment-target")).toContainText("hero-primary-control");
    await expect(composer.getByLabel("Сохранить снимок области")).toBeChecked();
    const created = page.waitForResponse((response) => response.url().endsWith("/design_create_comment"), { timeout: 60_000 });
    await composer.getByRole("button", { name: "Добавить комментарий", exact: true }).click();
    const response = await created;
    expect(response.status()).toBe(200);
    const thread = z.object({ ok: z.literal(true), data: threadCoreSchema.extend({ originalCapturePending: z.literal(true) }) }).parse(await response.json()).data;
    const createdInput = createThreadInputSchema.parse(response.request().postDataJSON());
    expect(await original(createdInput.workingCopyId, thread.id)).toMatchObject({ mimeType: "image/png", renderId: createdInput.observed.renderId, artboardId: thread.target.artboardId, rect: thread.target.rect });
    expect(thread.target).toMatchObject({ kind: "node", nodeId: "hero-primary-control", artboardId: "artboard-landing-desktop" });
    await expect(page.locator(".canvas-thread-popup")).toHaveCount(0);
    await page.locator(`.comment-pin[data-thread-id="${thread.id}"]`).click();
    await expect(page.locator(".canvas-thread-popup")).toContainText("QA: проверить выбранную кнопку");

    await page.reload();
    const picker = page.getByRole("heading", { name: "Опубликованные проекты", exact: true });
    await expect(page.locator(".workspace").or(picker)).toBeVisible({ timeout: 60_000 });
    await expect(key).toHaveCount(0);
    if (await picker.isVisible()) await openLanding();
    await expect(board.locator("iframe")).toHaveCount(1, { timeout: 60_000 });
    if (!(await list.getAttribute("aria-expanded") === "true")) await list.click();
    const row = page.locator(`.discussion-row[data-thread-id="${thread.id}"] .discussion-row-body`);
    await expect(row).toContainText("QA: проверить выбранную кнопку");
    await row.click();
    const popup = page.locator(".canvas-thread-popup");
    await expect(popup).toContainText("QA: проверить выбранную кнопку");
    await popup.getByRole("button", { name: "Контекст и проверка", exact: true }).click();
    await expect(popup).toContainText("Сохранённый снимок сценария");
    await page.getByRole("button", { name: "Свойства", exact: true }).click();
    await expect(panel.locator(".selection-title")).toContainText("button");
    const workspace = page.locator(".workspace");
    const bounds = await workspace.boundingBox();
    if (!bounds) throw new Error("Workspace is unavailable");
    await page.mouse.click(bounds.x + 6, bounds.y + 6);
    await expect(panel.locator(".selection-title")).toHaveCount(0);
    await expect(popup).toContainText("QA: проверить выбранную кнопку");
    await list.click();
    await expect(list).toHaveAttribute("aria-expanded", "true");
    await list.click();
    await expect(list).toHaveAttribute("aria-expanded", "false");
    await expect(panel).not.toBeVisible();

    // Hold real inspections without altering their inputs or responses: an anonymous
    // imported node is a region target and must not depend on source enrichment.
    let releaseInspection = () => {};
    const heldInspection = new Promise<void>((resolve) => { releaseInspection = resolve; });
    let inspectionRequests = 0;
    const inspect = async (route: Route) => {
      inspectionRequests += 1;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([heldInspection, new Promise<void>((resolve) => { timeout = setTimeout(resolve, 5000); })]);
      } finally {
        clearTimeout(timeout);
        await route.abort().catch(() => {});
      }
    };
    await page.route("**/api/operations/design_inspect", inspect);
    try {
      const mobile = page.locator('article[data-artboard-id="artboard-landing-mobile"]');
      await expect(mobile.locator("iframe")).toHaveCount(1, { timeout: 60_000 });
      await page.locator(".zoom-readout button").click();
      await page.getByRole("button", { name: "По экрану", exact: true }).click();
      if (await place.getAttribute("aria-pressed") !== "true") await place.click();
      const anonymous = mobile.locator("iframe").contentFrame().locator("p.eyebrow").first();
      expect(await anonymous.getAttribute("data-design-id")).toBeNull();
      const rect = await anonymous.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return { x: bounds.x + window.scrollX, y: bounds.y + window.scrollY, width: bounds.width, height: bounds.height };
      });
      await pickCommentTarget(page, anonymous);
      await expect(mobile).toHaveClass(/active/);
      const regionComposer = page.locator(".canvas-comment-composer");
      const text = regionComposer.getByRole("textbox", { name: "Текст комментария" });
      await text.fill("QA: регион во втором макете");
      await regionComposer.getByRole("button", { name: "Новый комментарий", exact: true }).click();
      await expect(regionComposer.locator(".comment-target")).toContainText("Область макета");
      await expect(regionComposer.locator(".comment-target small")).toHaveText("Цель: landing mobile");
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await page.screenshot({ path: info.outputPath("anonymous-comment.png") });
      const submit = regionComposer.getByRole("button", { name: "Добавить комментарий", exact: true });
      await expect(submit).toBeEnabled({ timeout: 3000 });
      expect(inspectionRequests).toBe(0);
      await expect(regionComposer.getByLabel("Сохранить снимок области")).toBeChecked();
      const saved = page.waitForResponse((reply) => reply.url().endsWith("/design_create_comment"), { timeout: 60_000 });
      await submit.click();
      const reply = await saved;
      expect(reply.status()).toBe(200);
      const input = createThreadInputSchema.parse(reply.request().postDataJSON());
      expect(input.target).toMatchObject({ kind: "region", artboardId: "artboard-landing-mobile", rect: { width: 1, height: 1 } });
      expect(Math.abs(input.target.rect!.x - (rect.x + rect.width / 2))).toBeLessThanOrEqual(2);
      expect(Math.abs(input.target.rect!.y - (rect.y + rect.height / 2))).toBeLessThanOrEqual(2);
      expect(input.target.nodeId).toBeUndefined();
      expect(input.observed.renderId).toBe((await mobile.locator("iframe").getAttribute("src"))?.split("/")[4]);
      expect(input.changeScope).toEqual({ kind: "artboard", artboardId: "artboard-landing-mobile" });
      expect(input.captureOriginal).toBe(true);
      const savedThread = z.object({ ok: z.literal(true), data: threadCoreSchema.extend({ originalCapturePending: z.literal(true) }) }).parse(await reply.json()).data;
      expect(savedThread.target).toEqual(input.target);
      expect(await original(input.workingCopyId, savedThread.id)).toMatchObject({ mimeType: "image/png", rect: input.target.rect, renderId: input.observed.renderId, artboardId: input.target.artboardId });
      await expect(page.locator(".canvas-thread-popup")).toHaveCount(0);
      await page.locator(`.comment-pin[data-thread-id="${savedThread.id}"]`).click();
      await expect(page.locator(".canvas-thread-popup")).toContainText("QA: регион во втором макете");
      await list.click();
      await expect(page.locator(`.discussion-row[data-thread-id="${savedThread.id}"]`)).toHaveCount(1);
      await expect(page.locator(`.discussion-row[data-thread-id="${thread.id}"]`)).toHaveCount(1);
      await expect(page.getByText("Сервис вернул ответ в неизвестном формате.")).toHaveCount(0);

      const another = mobile.locator("iframe").contentFrame().locator("p.lead");
      expect(await another.getAttribute("data-design-id")).toBeNull();
      const pinnedRect = await another.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return { x: bounds.x + window.scrollX, y: bounds.y + window.scrollY, width: bounds.width, height: bounds.height };
      });
      await list.click();
      await page.getByRole("toolbar", { name: "Инструменты редактора" }).getByRole("button", { name: "Инспектор", exact: true }).click();
      await another.click();
      await place.click();
      if (await list.getAttribute("aria-expanded") !== "true") await list.click();
      const pinnedComposer = page.locator(".canvas-comment-composer");
      const pinnedText = pinnedComposer.getByRole("textbox", { name: "Текст комментария" });
      await pinnedText.fill("QA: регион после снятия выделения");
      await expect(pinnedComposer.getByRole("button", { name: "Добавить комментарий", exact: true })).toBeEnabled();
      await page.screenshot({ path: info.outputPath("comment-with-discussions.png") });
      const composerControls = [pinnedText, pinnedComposer.getByRole("button", { name: "Добавить комментарий", exact: true }), pinnedComposer.getByRole("button", { name: "Закрыть комментарий", exact: true })];
      await expectClearance(pinnedComposer, panel, composerControls, info, "composer-desktop");
      await page.setViewportSize({ width: 2048, height: 1162 });
      await expectClearance(pinnedComposer, panel, composerControls, info, "composer-wide");
      await page.screenshot({ path: info.outputPath("composer-wide.png") });
      await list.click();
      await expect(panel).not.toBeVisible();
      await expectClearance(pinnedComposer, null, composerControls, info, "composer-wide-closed");
      await list.click();
      await expectClearance(pinnedComposer, panel, composerControls, info, "composer-wide-reopened");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(pinnedText).toHaveValue("QA: регион после снятия выделения");
      await list.click();
      await expect(list).toHaveAttribute("aria-expanded", "false");
      await expectClearance(pinnedComposer, null, composerControls, info, "composer-desktop-closed");
      await page.mouse.click(bounds.x + 6, bounds.y + 6);
      await expect(pinnedText).toHaveValue("QA: регион после снятия выделения");
      await expect(pinnedComposer.getByRole("button", { name: "Добавить комментарий", exact: true })).toBeEnabled();
      await pinnedComposer.getByRole("button", { name: "Новый комментарий", exact: true }).click();
      await pinnedComposer.getByLabel("Сохранить снимок области").uncheck();
      const pinnedSaved = page.waitForResponse((reply) => reply.url().endsWith("/design_create_comment"), { timeout: 60_000 });
      await pinnedComposer.getByRole("button", { name: "Добавить комментарий", exact: true }).click();
      const pinnedReply = await pinnedSaved;
      expect(pinnedReply.status()).toBe(200);
      const pinnedInput = createThreadInputSchema.parse(pinnedReply.request().postDataJSON());
      expect(pinnedInput.target).toMatchObject({ kind: "region", artboardId: "artboard-landing-mobile", rect: pinnedRect });
      expect(pinnedInput.observed.renderId).toBe(input.observed.renderId);
      const pinnedThread = z.object({ ok: z.literal(true), data: threadCoreSchema }).parse(await pinnedReply.json()).data;
      expect(pinnedThread.target).toEqual(pinnedInput.target);
      expect(new Set([thread.id, savedThread.id, pinnedThread.id]).size).toBe(3);
      await list.click();
      await expect(page.locator(`.discussion-row[data-thread-id="${pinnedThread.id}"]`)).toHaveCount(1);
      await expect(page.locator(".discussion-row")).toHaveCount(3);
      await expect(page.getByText("Сервис вернул ответ в неизвестном формате.")).toHaveCount(0);
      await page.locator(`.discussion-row[data-thread-id="${pinnedThread.id}"] .discussion-row-body`).click();
      const regionThread = page.locator(".canvas-thread-popup");
      await regionThread.getByRole("textbox", { name: "Ответ в обсуждении" }).fill("Черновик ответа");
      await expect(regionThread.getByRole("button", { name: "Сохранить", exact: true })).toBeEnabled();
      const threadControls = [regionThread.getByRole("textbox", { name: "Ответ в обсуждении" }), regionThread.getByRole("button", { name: "Сохранить", exact: true }), regionThread.getByRole("button", { name: "Закрыть комментарий", exact: true })];
      await expectClearance(regionThread, panel, threadControls, info, "thread-desktop");
      await page.setViewportSize({ width: 2048, height: 1162 });
      await expectClearance(regionThread, panel, threadControls, info, "thread-wide");
      await page.screenshot({ path: info.outputPath("thread-wide.png") });
      await list.click();
      await expect(panel).not.toBeVisible();
      await expectClearance(regionThread, null, threadControls, info, "thread-wide-closed");
      await list.click();
      await expectClearance(regionThread, panel, threadControls, info, "thread-wide-reopened");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(regionThread.getByRole("textbox", { name: "Ответ в обсуждении" })).toHaveValue("Черновик ответа");
      await list.click();
      await expectClearance(regionThread, null, threadControls, info, "thread-desktop-closed");

      await regionThread.getByRole("button", { name: "Закрыть комментарий", exact: true }).click();
      await page.locator(".zoom-readout button").click();
      await page.getByRole("button", { name: "По экрану", exact: true }).click();
      if (await place.getAttribute("aria-pressed") !== "true") await place.click();
      const stable = page.locator('article[data-artboard-id="artboard-landing-desktop"] iframe').contentFrame().getByRole("button", { name: "Start your workspace", exact: true });
      await pickCommentTarget(page, stable);
      const stableComposer = page.locator(".canvas-comment-composer");
      await stableComposer.getByRole("textbox", { name: "Текст комментария" }).fill("Не отправлять до проверки ID");
      await expect.poll(() => inspectionRequests).toBeGreaterThan(0);
      await expect(stableComposer.getByRole("button", { name: "Добавить комментарий", exact: true })).toBeDisabled();

      await page.getByRole("toolbar", { name: "Инструменты редактора" }).getByRole("button", { name: "Инспектор", exact: true }).click();
      const beforeInspection = inspectionRequests;
      const inspectedAnonymous = page.locator('article[data-artboard-id="artboard-landing-desktop"] iframe').contentFrame().locator("p.lead");
      expect(await inspectedAnonymous.getAttribute("data-design-id")).toBeNull();
      await inspectedAnonymous.click();
      await expect.poll(() => inspectionRequests).toBeGreaterThan(beforeInspection);
      await place.click();
      const transitioned = page.locator(".canvas-comment-composer");
      await transitioned.getByRole("textbox", { name: "Текст комментария" }).fill("QA: из инспектора в комментарий");
      await expect(transitioned.getByRole("button", { name: "Добавить комментарий", exact: true })).toBeEnabled({ timeout: 3000 });
    } finally {
      releaseInspection();
      await page.unroute("**/api/operations/design_inspect", inspect);
    }
  } finally {
    await page.close();
    await service?.close();
    await Promise.all([control, preview].map(server => server && new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    await rm(fixture.directory, { recursive: true, force: true });
  }
});
