import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import { test, expect } from "../e2e/fixture.js";
import { publishedViewer, seedViewerProjects } from "./viewerFixture.js";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

async function screenshot(page: Page, info: TestInfo, name: string) {
  const artifacts = dirname(info.project.outputDir);
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, `${name}.png`) });
}

test("idle published list expires a failed check and refreshes pending, served and error status", async ({
  page,
  design,
}, info) => {
  const baseTime = Date.parse("2026-11-14T12:00:00.000Z");
  const checkedAt = baseTime + 1000;
  await page.clock.install({ time: baseTime });
  await page.clock.pauseAt(checkedAt);
  const seeded = await seedViewerProjects(design);
  for (const publication of seeded.publication)
    publication.checkedAt = new Date(checkedAt).toISOString();
  const transport = await publishedViewer(page, design, seeded.publication);
  let reads = 0;
  let failRefresh = false;
  await page.route(`${design.controlOrigin}/api/operations/design_list_projects`, async (route) => {
    reads += 1;
    if (failRefresh) {
      await route.fulfill({
        status: 503,
        json: {
          ok: false,
          error: { code: "service_unavailable", message: "Controlled publication refresh failure" },
        },
      });
    } else await route.fallback();
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(design.controlOrigin);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  const recent = page.locator(".recent-list");
  const business = recent.getByRole("button").filter({ hasText: "Business" });
  const works = recent.getByRole("button").filter({ hasText: "Works" });
  for (const row of [business, works]) await expect(row).toContainText("Актуально");
  expect(reads).toBe(1);
  await screenshot(page, info, "publication-picker-current");

  failRefresh = true;
  await page.clock.fastForward(15 * 60_000);
  await expect(page.getByRole("alert")).toContainText("Controlled publication refresh failure");
  for (const row of [business, works]) await expect(row).toContainText("Актуально");
  const readsAtBoundary = reads;
  await page.clock.fastForward(1);
  for (const row of [business, works]) {
    await expect(row).toContainText("Проверка устарела");
    await expect(row).not.toContainText("Актуально");
    await expect(row).toContainText("bbbbbbbbbbbb");
    await expect(row).toContainText("Проверено");
  }
  expect(reads).toBe(readsAtBoundary);
  await screenshot(page, info, "publication-picker-expired-failed-refresh");

  failRefresh = false;
  const checkedAfterExpiry = new Date(checkedAt + 15 * 60_000 + 1).toISOString();
  for (const publication of seeded.publication) {
    publication.checkedAt = checkedAfterExpiry;
    publication.lastAttempt = "pending";
    publication.freshness = "update_pending";
    publication.observedRevision = "c".repeat(40);
  }
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  for (const row of [business, works]) {
    await expect(row).toContainText("Ожидается обновление");
    await expect(row).toContainText("bbbbbbbbbbbb");
    await expect(row).not.toContainText("dev · cccccccccccc");
  }
  await expect(page.getByRole("alert")).toHaveCount(0);
  await screenshot(page, info, "publication-picker-pending");

  for (const publication of seeded.publication) {
    publication.source.gitCommit = "c".repeat(40);
    publication.guide.version = `git:${"c".repeat(40)}`;
    publication.lastAttempt = "ok";
    publication.freshness = "current";
  }
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  for (const row of [business, works]) {
    await expect(row).toContainText("Актуально");
    await expect(row).toContainText("dev · cccccccccccc");
  }
  await screenshot(page, info, "publication-picker-updated");

  for (const publication of seeded.publication) {
    publication.lastAttempt = "error";
    publication.freshness = "error";
    publication.errorCode = "fetch_failed";
  }
  const readsBeforeTimer = reads;
  await page.clock.fastForward(60_000);
  for (const row of [business, works]) {
    await expect(row).toContainText("Ошибка обновления");
    await expect(row).toContainText("dev · cccccccccccc");
  }
  expect(reads).toBeGreaterThan(readsBeforeTimer);
  await screenshot(page, info, "publication-picker-error");
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot(page, info, "publication-picker-error-narrow");
  expect(await recent.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(transport.submitted.every((operation) => operation === "design_list_projects")).toBe(true);
  expect(errors).toEqual([]);
  await info.attach("publication-refresh-count", {
    body: JSON.stringify({ reads, readsAtBoundary, readsBeforeTimer }),
    contentType: "application/json",
  });
});
