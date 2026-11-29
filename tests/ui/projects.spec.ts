import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { APIResponse, Page, Route } from "@playwright/test";
import { z } from "zod";
import { manifestSchema } from "../../src/contracts/project.js";
import { createDemoProject } from "../../src/project/index.js";
import { registrySchema } from "../../src/ui/models.js";
import { test, expect } from "../e2e/fixture.js";

async function nameProject(root: string, name: string) {
  const path = join(root, "design.manifest.json");
  const manifest = manifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
  await writeFile(path, JSON.stringify({ ...manifest, name }));
}

async function projectAction(page: Page, name: string) {
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await page.locator(".project-menu").getByRole("button", { name, exact: true }).click();
}

test("opening a folder refreshes named recent projects and read failures retain the list for retry", async ({ design, page }, info) => {
  await nameProject(design.projectRoot, "Business catalog");
  const worksRoot = join(design.root, "works-project");
  await createDemoProject(worksRoot);
  await nameProject(worksRoot, "Works catalog");
  let listReads = 0;
  let failNextRead = false;
  await page.route("**/api/operations/design_list_projects", async (route) => {
    listReads += 1;
    if (failNextRead) {
      failNextRead = false;
      await route.fulfill({ status: 503, json: {
        ok: false,
        error: { code: "service_unavailable", message: "Controlled project list refresh failure" },
      } });
    } else if (listReads === 1) {
      const response = await route.fetch();
      const envelope = z.object({ ok: z.literal(true), data: registrySchema }).parse(await response.json());
      await route.fulfill({ response, json: {
        ...envelope,
        data: { projects: envelope.data.projects.map((copy) => ({ ...copy, lastOpenedAt: "2001-01-01T12:00:00Z" })) },
      } });
    } else await route.continue();
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Business catalog");
  await projectAction(page, "Открыть папку");
  const dialog = page.getByRole("dialog", { name: "Открыть проект", exact: true });
  await dialog.getByLabel("Папка проекта", { exact: true }).fill(worksRoot);
  await dialog.getByRole("button", { name: "Открыть", exact: true }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Works catalog");
  await projectAction(page, "Все проекты");
  const recent = page.locator(".recent-list");
  await expect(recent.locator("button")).toHaveCount(2);
  await expect(recent.locator("strong")).toHaveText(["Business catalog", "Works catalog"]);
  await expect(recent).not.toContainText("2001");
  expect(listReads).toBe(2);
  const artifacts = dirname(info.project.outputDir);
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, "recent-projects-after-open.png") });

  await recent.getByRole("button", { name: /Works catalog/ }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Works catalog");
  failNextRead = true;
  await projectAction(page, "Все проекты");
  await expect(page.getByRole("alert")).toContainText("Controlled project list refresh failure");
  await expect(recent.locator("strong")).toHaveText(["Business catalog", "Works catalog"]);
  const recovered = page.waitForResponse((response) => response.url().endsWith("/design_list_projects"));
  await page.getByRole("button", { name: "Повторить", exact: true }).click();
  expect((await recovered).status()).toBe(200);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(recent.locator("strong")).toHaveText(["Business catalog", "Works catalog"]);
  expect(listReads).toBe(4);
  await recent.getByRole("button", { name: /Business catalog/ }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Business catalog");
});

test("older project-list responses cannot replace a newer list or restore an obsolete error", async ({ design, page }) => {
  await nameProject(design.projectRoot, "Business catalog");
  const worksRoot = join(design.root, "works-project");
  await createDemoProject(worksRoot);
  await nameProject(worksRoot, "Works catalog");
  let holdNextRead = false;
  const held: { route: Route; response: APIResponse }[] = [];
  await page.route("**/api/operations/design_list_projects", async (route) => {
    if (holdNextRead) {
      holdNextRead = false;
      held.push({ route, response: await route.fetch() });
    } else await route.continue();
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Business catalog");

  holdNextRead = true;
  await projectAction(page, "Все проекты");
  await expect.poll(() => held.length).toBe(1);
  await page.getByRole("button", { name: "Открыть папку", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Открыть проект", exact: true });
  await dialog.getByLabel("Папка проекта", { exact: true }).fill(worksRoot);
  await dialog.getByRole("button", { name: "Открыть", exact: true }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Works catalog");
  await projectAction(page, "Все проекты");
  const recent = page.locator(".recent-list");
  await expect(recent.locator("strong")).toHaveText(["Business catalog", "Works catalog"]);
  const oldSuccess = held.shift();
  if (!oldSuccess) throw new Error("Expected the older project-list request to remain held");
  const successResponse = page.waitForResponse((response) => response.url().endsWith("/design_list_projects"));
  await oldSuccess.route.fulfill({ response: oldSuccess.response });
  await (await successResponse).finished();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(recent.locator("strong")).toHaveText(["Business catalog", "Works catalog"]);

  await recent.getByRole("button", { name: /Works catalog/ }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Works catalog");
  holdNextRead = true;
  await projectAction(page, "Все проекты");
  await expect.poll(() => held.length).toBe(1);
  await recent.getByRole("button", { name: /Business catalog/ }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Business catalog");
  const newerResponse = page.waitForResponse((response) => response.url().endsWith("/design_list_projects"));
  await projectAction(page, "Все проекты");
  const newest = await newerResponse;
  expect(newest.status()).toBe(200);
  await newest.finished();
  await expect(recent.locator("strong")).toHaveText(["Business catalog", "Works catalog"]);
  const oldFailure = held.shift();
  if (!oldFailure) throw new Error("Expected the older failed project-list request to remain held");
  const failedResponse = page.waitForResponse((response) => response.url().endsWith("/design_list_projects"));
  await oldFailure.route.fulfill({ status: 503, json: {
    ok: false,
    error: { code: "service_unavailable", message: "Obsolete project list failure" },
  } });
  await (await failedResponse).finished();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(recent.locator("strong")).toHaveText(["Business catalog", "Works catalog"]);
});
