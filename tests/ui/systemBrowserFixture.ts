import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page, type TestInfo } from "@playwright/test";
import type { DesignScenario } from "../e2e/fixture.js";
import { systemBrowserResultSchema } from "../../src/contracts/system-browser.schemas.js";
import { contextSchema } from "../../src/ui/models.js";

export async function savedSystemFixture(design: DesignScenario) {
  const mirror = process.env.HELPRA_SYSTEM_UI_MIRROR;
  if (!mirror)
    throw new Error(
      "HELPRA_SYSTEM_UI_MIRROR must point to the real saved native Helpra system mirror.",
    );
  // Copy into the disposable scenario only. Never write to the source mirror.
  await cp(mirror, join(design.projectRoot, "design-system"), {
    recursive: true,
  });
  const context = await design.client.operation(
    "design_get_context",
    { workingCopyId: design.workingCopyId },
    contextSchema,
  );
  const saved = await design.client.operation(
    "design_get_system",
    { workingCopyId: design.workingCopyId, browser: { kind: "catalog" } },
    systemBrowserResultSchema,
  );
  if (saved.browser.kind !== "catalog")
    throw new Error("Expected saved browser catalog");
  if (saved.contentRevision !== context.contentRevision)
    throw new Error("Fixture source changed while saving the catalog");
  return { ...saved, catalog: saved.browser };
}

export async function connectSystem(page: Page, design: DesignScenario) {
  await page.goto(
    `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&canvasId=canvas-landing`,
  );
  await page.getByPlaceholder("Ключ доступа к сервису").fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await page.locator(".workspace").waitFor();
}

export async function openSystem(page: Page) {
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await page
    .locator(".project-menu")
    .getByRole("button", { name: "Дизайн-система", exact: true })
    .click();
  await page.locator(".system-document").waitFor();
}

export async function systemSection(page: Page, name: string) {
  const trigger = page.getByRole("button", { name: "Разделы", exact: true });
  if (await trigger.isVisible()) await trigger.click();
  await page
    .locator(".system-section-links")
    .getByRole("link", { name: new RegExp(`^${name}(?:\\s|$)`) })
    .click();
}

export async function captureSystem(page: Page, info: TestInfo, name: string) {
  if (name.includes("components")) {
    const height = page.viewportSize()?.height ?? 0;
    for (const region of await page.locator(".system-component-frame").all()) {
      const bounds = await region.boundingBox();
      if (!bounds || bounds.y >= height || bounds.y + bounds.height <= 100)
        continue;
      const iframe = region.locator("iframe");
      await expect(iframe).toBeVisible();
      await expect(
        iframe.contentFrame().locator("#root > *").first(),
      ).toBeVisible();
      await iframe.contentFrame().locator("body").evaluate(async (element) => {
        await element.ownerDocument.fonts.ready;
      });
    }
  }
  const root =
    process.env.HELPRA_UI_ARTIFACT_DIR ?? info.outputPath("evidence");
  await mkdir(join(root, "captures"), { recursive: true });
  await page.screenshot({
    path: join(root, "captures", `${name}.png`),
    animations: "disabled",
  });
}

export async function changeSystemGroups(design: DesignScenario) {
  const filename = join(design.projectRoot, "design-system/tokens.json");
  const tokens = JSON.parse(await readFile(filename, "utf8")) as Record<
    string,
    unknown
  >;
  delete tokens.radius;
  tokens.customFixture = {
    label: "Плотность",
    tokens: [
      {
        name: "density-comfortable",
        value: { light: "source light", dark: "source dark" },
        usage: "Новая группа из сохранённого источника.",
      },
    ],
  };
  await writeFile(filename, JSON.stringify(tokens));
  return design.client.operation(
    "design_get_context",
    { workingCopyId: design.workingCopyId },
    contextSchema,
  );
}
