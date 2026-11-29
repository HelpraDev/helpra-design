import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "../e2e/fixture.js";
import {
  captureSystem,
  changeSystemGroups,
  connectSystem,
  openSystem,
  savedSystemFixture,
  systemSection,
} from "./systemBrowserFixture.js";

test.use({
  channel: "chrome",
  permissions: ["clipboard-read", "clipboard-write"],
  actionTimeout: 15_000,
});
test.skip(
  !process.env.HELPRA_SYSTEM_UI_MIRROR,
  "Requires the real saved system mirror; synthetic previews are not visual evidence.",
);

test("saved Helpra source is a readable document with bounded real previews and preserved canvas context", async ({
  page,
  design,
}, info) => {
  const saved = await savedSystemFixture(design);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const selectedReads: string[] = [];
  let active = 0,
    peak = 0;
  const pending = new Set<unknown>();
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    let selected = path.startsWith("/api/resources/");
    if (path === "/api/operations/design_get_system") {
      const input = request.postDataJSON() as { browser?: { kind: string } };
      if (input.browser && input.browser.kind !== "catalog") {
        selected = true;
        selectedReads.push(input.browser.kind);
      }
    }
    if (selected) {
      pending.add(request);
      active += 1;
      peak = Math.max(peak, active);
    }
  });
  const finished = (request: unknown) => {
    if (pending.delete(request)) active -= 1;
  };
  page.on("requestfinished", finished);
  page.on("requestfailed", finished);
  await connectSystem(page, design);
  const canvas = page.locator(".canvas-space");
  const workspace = await page.locator(".workspace").boundingBox();
  if (!workspace) throw new Error("Canvas unavailable");
  await page.mouse.move(workspace.x + workspace.width - 120, workspace.y + 200);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(workspace.x + workspace.width - 70, workspace.y + 240, {
    steps: 4,
  });
  await page.mouse.up({ button: "right" });
  const camera = await canvas.evaluate(
    (element) => getComputedStyle(element).transform,
  );
  await expect
    .poll(() => new URL(page.url()).searchParams.has("artboardId"))
    .toBe(true);
  const route = page.url();
  const selection = await page
    .locator("article.artboard.active")
    .getAttribute("data-artboard-id");
  await openSystem(page);
  await expect(
    page.getByRole("heading", { name: "Принципы", exact: true }),
  ).toBeVisible();
  await expect(
    page.frameLocator('iframe[aria-label="Cover — светлая тема"]').locator(".name"),
  ).toHaveText("Helpra");
  await expect(page.locator(".system-cover iframe")).toHaveAttribute(
    "sandbox",
    "allow-scripts allow-same-origin",
  );
  expect(selectedReads.filter((kind) => kind === "preview")).toHaveLength(1);
  expect(await page.locator(".system-component-frame iframe").count()).toBe(0);
  await captureSystem(page, info, "desktop-overview");

  await systemSection(page, "Цвета");
  const color = page.locator("#system-token-color");
  const original = JSON.parse(
    await readFile(
      join(design.projectRoot, "design-system/tokens.json"),
      "utf8",
    ),
  ) as {
    color: {
      tokens: Array<{ name: string; value: { light: string; dark: string } }>;
    };
  };
  const background = original.color.tokens.find((token) => token.name === "bg");
  if (!background) throw new Error("Actual bg source token missing");
  const bg = color.getByRole("row").filter({
    has: page.locator('th[scope="row"] > code', { hasText: /^bg$/ }),
  });
  await expect(bg).toContainText(background.value.light);
  await expect(bg).toContainText(background.value.dark);
  await bg
    .getByRole("button", { name: new RegExp(`Скопировать bg, светлая тема`) })
    .click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    background.value.light,
  );
  await expect(page.locator(".system-copy-status")).toBeEmpty();
  await expect(
    page.locator('.system-section-links a[aria-current="location"]'),
  ).toContainText("Цвета");
  await captureSystem(page, info, "desktop-colors");

  await systemSection(page, "Типографика");
  const sample = page.locator(".system-type-example > p").first();
  await expect(sample).toHaveText("Возврат и обмен");
  await expect
    .poll(() =>
      sample.evaluate((element) => getComputedStyle(element).fontFamily),
    )
    .toContain("HelpraSystem-");
  await captureSystem(page, info, "desktop-typography");
  await systemSection(page, "Отступы");
  await captureSystem(page, info, "desktop-spacing");
  await expect(page.locator("#system-token-radius")).toBeAttached();
  const spacingBox = await page.locator("#system-token-spacing").boundingBox();
  const readerBox = await page.locator(".system-reader").boundingBox();
  if (!spacingBox || !readerBox)
    throw new Error("Document sections unavailable");
  await page.mouse.move(readerBox.x + 20, readerBox.y + 100);
  await page.mouse.wheel(0, spacingBox.height + 32);
  await expect(
    page.locator('.system-section-links a[aria-current="location"]'),
  ).toContainText("Скругления");
  await captureSystem(page, info, "desktop-radius");
  await systemSection(page, "Тени");
  await captureSystem(page, info, "desktop-shadows");
  await systemSection(page, "Размер шрифта");
  await captureSystem(page, info, "desktop-font-scale");
  await systemSection(page, "Движение");
  await captureSystem(page, info, "desktop-motion-composer");

  await systemSection(page, "Композер и панели");
  const composerBox = await page
    .locator("#system-token-composer")
    .boundingBox();
  if (!composerBox) throw new Error("Composer source section unavailable");
  await page.mouse.move(readerBox.x + 20, readerBox.y + 100);
  await page.mouse.wheel(0, composerBox.height + 32);
  await expect(
    page.locator('.system-section-links a[aria-current="location"]'),
  ).toContainText("Компоненты");
  const buttonFrame = page.frameLocator(
    'iframe[aria-label="Button — светлая тема"]',
  );
  await expect(
    buttonFrame.getByRole("button", { name: "Сохранить", exact: true }),
  ).toBeVisible();
  expect(await buttonFrame.locator("html").getAttribute("data-theme")).toBe(
    "light",
  );
  expect(
    await buttonFrame.locator("html").evaluate(
      (element) =>
        (
          element.ownerDocument.defaultView as unknown as {
            React: { version: string };
          }
        ).React.version,
    ),
  ).toBe("18.3.1");
  expect(
    new URL(
      (await page
        .locator('iframe[aria-label="Button — светлая тема"]')
        .getAttribute("src")) ?? "",
    ).origin,
  ).toBe(design.previewOrigin);
  await captureSystem(page, info, "desktop-components-light");
  await page
    .getByRole("combobox", { name: "Тема превью компонентов", exact: true })
    .selectOption("dark");
  await expect(
    page
      .frameLocator('iframe[aria-label="Button — тёмная тема"]')
      .getByRole("button", { name: "Сохранить", exact: true }),
  ).toBeVisible();
  await captureSystem(page, info, "desktop-components-dark");

  await systemSection(page, "Ассеты");
  await expect(page.locator(".system-assets img").first()).toBeVisible();
  await captureSystem(page, info, "desktop-assets");
  await systemSection(page, "Файлы");
  await expect(page.locator(".system-file-list > li")).toHaveCount(
    saved.catalog.files.length,
  );
  const tokenFile = page
    .locator(".system-file-list button")
    .filter({ hasText: /^tokens\.json/ });
  await tokenFile.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.locator(".system-file-text")).toContainText('"composer"');
  await captureSystem(page, info, "desktop-source-file-dialog");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Скачать файл", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("tokens.json");
  await page.getByRole("button", { name: "Закрыть окно", exact: true }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".system-browser")).toHaveClass(/narrow/);
  await page.getByRole("button", { name: "Разделы", exact: true }).click();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("searchbox", {
      name: "Поиск в дизайн-системе",
      exact: true,
    }),
  ).toBeFocused();
  await captureSystem(page, info, "mobile-navigation-focus");
  await page.keyboard.press("Escape");
  await systemSection(page, "Обзор");
  await captureSystem(page, info, "mobile-overview");
  await systemSection(page, "Цвета");
  await expect
    .poll(() =>
      color
        .locator("thead")
        .evaluate((element) => getComputedStyle(element).display),
    )
    .toBe("none");
  await captureSystem(page, info, "mobile-colors");
  await systemSection(page, "Компоненты");
  await expect(
    page
      .frameLocator('iframe[aria-label="Button — тёмная тема"]')
      .getByRole("button", { name: "Сохранить", exact: true }),
  ).toBeVisible();
  await captureSystem(page, info, "mobile-components-dark");
  await page
    .getByRole("combobox", { name: "Тема превью компонентов", exact: true })
    .selectOption("light");
  await expect(
    buttonFrame.getByRole("button", { name: "Сохранить", exact: true }),
  ).toBeVisible();
  const mobilePreview = await page
    .locator(".system-component-frame")
    .first()
    .boundingBox();
  if (!mobilePreview) throw new Error("Mobile component viewport missing");
  expect(mobilePreview.x + mobilePreview.width).toBeLessThanOrEqual(390);
  await expect(
    page.getByRole("button", { name: "Разделы", exact: true }),
  ).toBeInViewport();
  await captureSystem(page, info, "mobile-components-light");
  await systemSection(page, "Ассеты");
  await expect(page.locator(".system-assets img").first()).toBeVisible();
  await captureSystem(page, info, "mobile-assets");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );

  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.locator(".system-browser")).toHaveClass(/wide/);
  const search = page.getByRole("searchbox", {
    name: "Поиск в дизайн-системе",
    exact: true,
  });
  await search.fill("composer-max-lines");
  await expect(page.locator(".system-section-links a")).toHaveCount(1);
  await expect(page.locator("#system-token-composer")).toContainText(
    "composer-max-lines",
  );
  await search.fill("no-matching-source-fixture");
  await expect(
    page.getByRole("heading", { name: "Ничего не найдено", exact: true }),
  ).toBeVisible();
  await captureSystem(page, info, "desktop-search-empty");
  await page
    .getByRole("button", { name: "Очистить поиск", exact: true })
    .click();
  await page.getByRole("button", { name: "На холст", exact: true }).click();
  expect(page.url()).toBe(route);
  await expect(canvas).toHaveCSS("transform", camera);
  expect(
    await page
      .locator("article.artboard.active")
      .getAttribute("data-artboard-id"),
  ).toBe(selection);
  expect(errors).toEqual([]);
  expect(peak).toBeLessThanOrEqual(2);
  await writeFile(
    info.outputPath("system-behavior.json"),
    JSON.stringify(
      {
        savedRevision: saved.contentRevision,
        systemDigest: saved.systemDigest,
        fileCount: saved.catalog.files.length,
        previewCount: saved.catalog.previews.length,
        maxConcurrentSourceReads: peak,
        initialPreviewCount: 1,
        canvasCameraPreserved: true,
        canvasRoutePreserved: true,
        errors,
      },
      null,
      2,
    ),
  );
});

test("a newly saved custom group replaces an absent group without a UI edit", async ({
  page,
  design,
}) => {
  await savedSystemFixture(design);
  await changeSystemGroups(design);
  await connectSystem(page, design);
  await openSystem(page);
  await expect(page.locator(".system-section-links")).toContainText(
    "Плотность",
  );
  await expect(page.locator(".system-section-links")).not.toContainText(
    "Скругления",
  );
  await systemSection(page, "Плотность");
  await expect(page.locator("#system-token-customFixture")).toContainText(
    "source light",
  );
  await expect(page.locator("#system-token-customFixture")).toContainText(
    "source dark",
  );
});

test("catalog error is distinct from empty source and retry recovers", async ({
  page,
  design,
}, info) => {
  await savedSystemFixture(design);
  let mode: "error" | "empty" | "real" = "error";
  let releaseCatalog = () => {};
  const catalogGate = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });
  await page.route("**/api/operations/design_get_system", async (route) => {
    const input = route.request().postDataJSON() as {
      browser?: { kind: string };
    };
    if (input.browser?.kind !== "catalog" || mode === "real")
      return route.fallback();
    if (mode === "error") {
      await catalogGate;
      return route.fulfill({
        json: {
          ok: false,
          error: {
            code: "fixture_unavailable",
            message: "Сохранённый источник временно недоступен.",
          },
        },
      });
    }
    const response = await route.fetch();
    const envelope = (await response.json()) as {
      ok: boolean;
      data: { browser: unknown };
    };
    await route.fulfill({
      response,
      json: {
        ...envelope,
        data: {
          ...envelope.data,
          browser: {
            kind: "catalog",
            manifest: null,
            tokens: null,
            files: [],
            previews: [],
          },
        },
      },
    });
  });
  await connectSystem(page, design);
  await page.getByTitle("Действия проекта", { exact: true }).click();
  await page
    .locator(".project-menu")
    .getByRole("button", { name: "Дизайн-система", exact: true })
    .click();
  await expect(
    page.getByRole("progressbar", {
      name: "Загрузка дизайн-системы",
      exact: true,
    }),
  ).toBeVisible();
  await captureSystem(page, info, "desktop-source-loading");
  releaseCatalog();
  await expect(
    page.getByRole("heading", {
      name: "Не удалось открыть дизайн-систему",
      exact: true,
    }),
  ).toBeVisible();
  await captureSystem(page, info, "desktop-source-error");
  mode = "real";
  await page.getByRole("button", { name: "Повторить", exact: true }).click();
  await expect(page.locator(".system-section-links")).toContainText("Цвета");
  await page.getByRole("button", { name: "На холст", exact: true }).click();
  mode = "empty";
  await openSystem(page);
  await expect(
    page.getByRole("heading", {
      name: "В системе пока нет содержимого",
      exact: true,
    }),
  ).toBeVisible();
  await captureSystem(page, info, "desktop-source-empty");
});
