import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDemoProject } from "../../src/project/index.js";
import { test, expect } from "../e2e/fixture.js";

test("registers a shared design system, opens it in SystemView, and resolves missing_design_system banner", async ({ design, page }) => {
  const browserErrors: string[] = [];
  const expectedMissingSystemErrors: string[] = [];
  let openingUnregisteredSystem = false;
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const expectedMissingSystem = openingUnregisteredSystem
      && message.location().url === `${design.controlOrigin}/api/operations/design_open_project`
      && message.text().includes("404");
    (expectedMissingSystem ? expectedMissingSystemErrors : browserErrors).push(message.text());
  });
  page.on("pageerror", (error) => browserErrors.push(error.message));
  const dsRoot = join(design.root, "shared-ds");
  await cp(join(design.projectRoot, "design-system"), dsRoot, { recursive: true });
  const dsSystemPath = join(dsRoot, "system.json");
  const dsSystem = JSON.parse(await readFile(dsSystemPath, "utf8")) as Record<string, unknown>;
  dsSystem.id = "helpra-ds";
  dsSystem.name = "Helpra Shared DS";
  await writeFile(dsSystemPath, JSON.stringify(dsSystem, null, 2) + "\n");

  const linkedProjectRoot = join(design.root, "linked-project");
  await createDemoProject(linkedProjectRoot);
  await rm(join(linkedProjectRoot, "design-system"), { recursive: true, force: true });
  await mkdir(join(linkedProjectRoot, "design-system"), { recursive: true });
  await writeFile(join(linkedProjectRoot, "design-system/README.md"), "# Shared DS\n");
  const manifestPath = join(linkedProjectRoot, "design.manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.projectId = "project-linked-ui";
  manifest.name = "Linked Catalog";
  manifest.designSystemRef = {
    systemId: "helpra-ds",
    repo: "git@example.org:team/design-system.git",
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  await page.goto(design.controlOrigin);
  await expect(page.getByRole("heading", { name: "Ваши проекты" })).toBeVisible();

  // Attempt to open the linked project before its DS is registered -> shows connect button
  await page.getByRole("button", { name: "Новый проект" }).click();
  const openDialog = page.getByRole("dialog", { name: "Новый проект", exact: true });
  await openDialog.getByRole("tab", { name: "Существующий", exact: true }).click();
  await openDialog.getByLabel("Папка проекта", { exact: true }).fill(linkedProjectRoot);
  openingUnregisteredSystem = true;
  await openDialog.getByRole("button", { name: "Открыть", exact: true }).click();
  await expect(openDialog.getByRole("button", { name: "Подключить папку helpra-ds", exact: true })).toBeVisible();
  openingUnregisteredSystem = false;
  expect(expectedMissingSystemErrors).toHaveLength(1);

  // Connect the missing DS directly from the banner button -> opens linked project automatically
  await openDialog.getByRole("button", { name: "Подключить папку helpra-ds", exact: true }).click();
  const dsDialog = page.getByRole("dialog", { name: "Подключить helpra-ds", exact: true });
  await dsDialog.getByLabel("Папка дизайн-системы", { exact: true }).fill(dsRoot);
  await dsDialog.getByRole("button", { name: "Подключить", exact: true }).click();
  await expect(page.locator(".project-switch strong")).toHaveText("Linked Catalog");

  // Go back to picker, switch to Дизайн-системы tab, verify counter and open in SystemView
  await page.getByLabel("Все проекты", { exact: true }).click();
  await page.getByRole("tab", { name: /Дизайн-системы/ }).click();
  const dsList = page.locator(".ds-catalog-list");
  await expect(dsList).toContainText("Helpra Shared DS");
  await expect(dsList).toContainText("Подключено проектов: 1");

  await dsList.locator(".ds-catalog-main").first().click();
  await expect(page.locator(".ds-shell")).toBeVisible();
  await expect(page.locator("#system-trigger")).toContainText("Helpra Shared DS");
  expect(browserErrors).toEqual([]);
});
