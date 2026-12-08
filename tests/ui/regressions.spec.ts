import { test, expect } from "../e2e/fixture.js";
import { renderSchema } from "../e2e/schemas.js";
import { threadSchema } from "../e2e/comments.js";

test.use({ actionTimeout: 15_000 });

test("reply identity and region coordinates stay with their own target", async ({
  design,
  page,
}) => {
  const render = await design.client.operation(
    "design_render",
    {
      workingCopyId: design.workingCopyId,
      artboardId: "artboard-landing-desktop",
    },
    renderSchema,
  );
  const threads = [];
  for (const [nodeId, body] of [
    ["hero-primary", "Primary review"],
    ["hero-secondary", "Secondary review"],
  ]) {
    threads.push(
      await design.client.operation(
        "design_create_comment",
        {
          workingCopyId: design.workingCopyId,
          target: {
            projectId: design.projectId,
            artboardId: "artboard-landing-desktop",
            kind: "node",
            nodeId,
          },
          changeScope: { kind: "component", componentId: "component-button" },
          body,
          observed: {
            contentRevision: render.contentRevision,
            renderId: render.renderId,
            theme: render.theme,
            scenario: render.scenario,
            viewport: render.viewport,
            scroll: { x: 0, y: 0 },
          },
        },
        threadSchema,
      ),
    );
  }
  await page.goto(
    `${design.controlOrigin}?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${threads[0]?.id}`,
  );
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await page
    .getByLabel("Ответ в обсуждении", { exact: true })
    .fill("Draft for primary only");
  await page.getByRole("button", { name: "Все комментарии", exact: true }).click();
  await page
    .locator(".thread-preview")
    .filter({ hasText: "Secondary review" })
    .click();
  await page.getByRole("button", { name: "Закрыть панель", exact: true }).click();
  await expect(
    page.getByLabel("Ответ в обсуждении", { exact: true }),
  ).toHaveValue("");
  await expect(
    page.locator(".canvas-thread-popup").getByRole("button", { name: "Сохранить", exact: true }),
  ).toHaveCount(0);
  await page
    .getByLabel("Ответ в обсуждении", { exact: true })
    .fill("Reply to secondary");
  const reply = page.waitForResponse((response) =>
    response.url().endsWith("/design_reply_comment"),
  );
  await page
    .getByRole("button", { name: "Сохранить", exact: true })
    .click();
  const sent = (await reply).request().postDataJSON();
  expect(sent.threadId).toBe(threads[1]?.id);
  expect(sent.body).toBe("Reply to secondary");
  await page.getByRole("button", { name: "Закрыть комментарий", exact: true }).click();

  const frame = page.frameLocator("article.artboard.active iframe");
  await expect(
    frame.getByRole("button", { name: "Start your workspace", exact: true }),
  ).toBeVisible();
  await frame
    .getByRole("button", { name: "Start your workspace", exact: true })
    .click();
  await page.getByRole("button", { name: "Новый комментарий", exact: true }).click();
  await expect(page.getByLabel("ID компонента", { exact: true })).toHaveValue(
    "component-button",
  );
  const scroll = await frame.locator("body").evaluate(() => {
    window.scrollTo(0, 160);
    return { x: window.scrollX, y: window.scrollY };
  });
  await page.getByRole("button", { name: "Закрыть комментарий", exact: true }).click();
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
  await page.getByRole("button", { name: "Уместить макет", exact: true }).click();
  await page.getByRole("button", { name: "Область", exact: true }).click();
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
  await page
    .getByRole("button", { name: "Увеличить масштаб", exact: true })
    .click();
  await page.getByRole("button", { name: "Масштаб", exact: true }).click();
  const overlay = page.locator(".region-overlay");
  const bounds = await overlay.boundingBox();
  if (!bounds) throw new Error("Region overlay is unavailable");
  const sx = bounds.width / render.viewport.width;
  const sy = bounds.height / render.viewport.height;
  expect(bounds.x + 100 * sx).toBeGreaterThanOrEqual(0);
  await page.mouse.move(bounds.x + 100 * sx, bounds.y + 80 * sy);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 300 * sx, bounds.y + 220 * sy, { steps: 6 });
  await page.mouse.up();
  await page.getByRole("button", { name: "Новый комментарий", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "Область изменения", exact: true }),
  ).toHaveValue("artboard");
  expect(new URL(page.url()).searchParams.has("nodeId")).toBe(false);
  expect(new URL(page.url()).searchParams.has("instanceId")).toBe(false);
  await page
    .getByLabel("Текст комментария", { exact: true })
    .fill("Region keeps its own scope and document coordinates");
  const created = page.waitForResponse((response) =>
    response.url().endsWith("/design_create_comment"),
  );
  await page
    .getByRole("button", { name: "Добавить комментарий", exact: true })
    .click();
  const input = (await created).request().postDataJSON();
  expect(input.target.kind).toBe("region");
  expect(input.changeScope).toEqual({
    kind: "artboard",
    artboardId: "artboard-landing-desktop",
  });
  expect(input.target.rect.x).toBeCloseTo(100 + scroll.x, 0);
  expect(input.target.rect.y).toBeCloseTo(80 + scroll.y, 0);
  expect(input.target.rect.width).toBeCloseTo(200, 0);
  expect(input.target.rect.height).toBeCloseTo(140, 0);
  expect(input.observed.scroll).toEqual(scroll);
});
