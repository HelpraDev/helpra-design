import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Route } from "@playwright/test";
import { TOKEN_STORAGE_KEY } from "../../src/ui/authStorage.js";
import { threadCoreSchema } from "../../src/contracts/review.js";
import { contextSchema } from "../../src/ui/models.js";
import { test, expect } from "../e2e/fixture.js";
import { applySchema } from "../e2e/schemas.js";
import { pickCommentTarget } from "./comment-target.js";

test.use({ actionTimeout: 15_000 });

test("PageChooser stays opaque on hover and new comments show their saved pin immediately", async ({
  design,
  page,
}) => {
  await page.goto(
    `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`,
  );
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();

  const frame = page.frameLocator("article.artboard.active iframe");
  await expect(
    frame.getByRole("button", { name: "Start your workspace", exact: true }),
  ).toBeVisible();

  // 1. PageChooser must stay opaque in both idle and :hover states (no bleed-through).
  const chooser = page.locator(".page-chooser");
  const chooserButton = chooser.locator("> .button");
  await expect(chooserButton).toBeVisible();

  const readSurface = () =>
    chooser.evaluate((container) => {
      const button = container.querySelector(":scope > .button");
      if (!(button instanceof HTMLElement)) throw new Error("Missing chooser button");
      const containerStyle = getComputedStyle(container);
      const buttonStyle = getComputedStyle(button);
      const containerBox = container.getBoundingClientRect();
      const buttonBox = button.getBoundingClientRect();
      return {
        containerBg: containerStyle.backgroundColor,
        buttonBg: buttonStyle.backgroundColor,
        sameBounds:
          Math.abs(containerBox.left - buttonBox.left) < 1 &&
          Math.abs(containerBox.top - buttonBox.top) < 1 &&
          Math.abs(containerBox.width - buttonBox.width) < 1 &&
          Math.abs(containerBox.height - buttonBox.height) < 1,
      };
    });

  const idleSurface = await readSurface();
  expect(idleSurface.containerBg).toBe("rgb(44, 44, 44)");
  expect(idleSurface.sameBounds).toBe(true);

  await chooserButton.hover();
  const hoverSurface = await readSurface();
  expect(hoverSurface.containerBg).toBe("rgb(44, 44, 44)");
  expect(hoverSurface.sameBounds).toBe(true);

  // 2. Creating a comment must render the saved pin immediately, even before design_list_comments finishes.
  await page
    .getByRole("button", { name: "Оставить комментарий", exact: true })
    .click();
  await pickCommentTarget(
    page,
    frame.getByRole("button", { name: "Start your workspace", exact: true }),
  );
  const composer = page.locator(".canvas-comment-composer");
  await expect(composer).toBeVisible();
  await composer
    .getByRole("textbox", { name: "Текст комментария" })
    .fill("Мгновенный пин после сохранения");
  await composer.getByRole("button", { name: "Новый комментарий", exact: true }).click();
  await composer.getByLabel("Сохранить снимок области").uncheck();

  let releaseList = () => {};
  let listStartedResolve = () => {};
  const listStarted = new Promise<void>((resolve) => {
    listStartedResolve = resolve;
  });
  const listHeld = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let heldOnce = false;
  const holdCommentsList = async (route: Route) => {
    if (!heldOnce) {
      heldOnce = true;
      listStartedResolve();
      await listHeld;
    }
    await route.continue();
  };
  await page.route("**/api/operations/design_list_comments", holdCommentsList);

  try {
    const createdPromise = page.waitForResponse((response) =>
      response.url().endsWith("/design_create_comment"),
    );
    await composer
      .getByRole("button", { name: "Добавить комментарий", exact: true })
      .click();
    const createdResponse = await createdPromise;
    expect(createdResponse.status()).toBe(200);
    const created = z
      .object({ ok: z.literal(true), data: threadCoreSchema })
      .parse(await createdResponse.json()).data;

    await listStarted;

    // Composer closes and saved pin appears immediately while design_list_comments is still in-flight!
    await expect(composer).toHaveCount(0);
    const pin = page.locator(`.comment-pin[data-thread-id="${created.id}"]`);
    await expect(pin).toBeVisible();

    const listFinished = page.waitForResponse((response) =>
      response.url().endsWith("/design_list_comments"),
    );
    releaseList();
    expect((await listFinished).status()).toBe(200);

    // Pin remains visible and opens the saved discussion without toggling comment mode.
    await expect(pin).toBeVisible();
    await pin.click();
    await expect(page.locator(".canvas-thread-popup")).toContainText(
      "Мгновенный пин после сохранения",
    );
  } finally {
    releaseList();
    await page.unroute("**/api/operations/design_list_comments", holdCommentsList);
  }
});

test("session persists across reload, remember-me survives new tabs, and Sign Out clears storage", async ({
  design,
  page,
  context,
}) => {
  const editorUrl = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`;
  await page.goto(editorUrl);

  // Default login: saves in sessionStorage only, no cookies, no token in URL.
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.locator(".workspace")).toBeVisible();

  const sessionState = await page.evaluate((key) => ({
    session: sessionStorage.getItem(key),
    local: localStorage.getItem(key),
    cookie: document.cookie,
    href: location.href,
  }), TOKEN_STORAGE_KEY);
  expect(sessionState.session).toBe(design.token);
  expect(sessionState.local).toBeNull();
  expect(sessionState.cookie).toBe("");
  expect(sessionState.href).not.toContain(design.token);

  // Reloading preserves the authenticated session without asking for the key.
  await page.reload();
  await expect(page.locator(".workspace")).toBeVisible();
  await expect(page.getByLabel("Ключ доступа", { exact: true })).toHaveCount(0);

  // Explicit Sign Out from editor project menu clears storage and returns to Connect.
  await page.locator(".project-menu-toggle").click();
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(page.getByLabel("Ключ доступа", { exact: true })).toBeVisible();

  const afterEditorSignOut = await page.evaluate((key) => ({
    session: sessionStorage.getItem(key),
    local: localStorage.getItem(key),
  }), TOKEN_STORAGE_KEY);
  expect(afterEditorSignOut).toEqual({ session: null, local: null });

  await page.reload();
  await expect(page.getByLabel("Ключ доступа", { exact: true })).toBeVisible();

  // Remember-me login saves in localStorage and survives both reload and a brand-new tab.
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page
    .getByLabel("Запомнить ключ в этом браузере", { exact: true })
    .check();
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.locator(".workspace")).toBeVisible();

  const persistentState = await page.evaluate((key) => ({
    session: sessionStorage.getItem(key),
    local: localStorage.getItem(key),
  }), TOKEN_STORAGE_KEY);
  expect(persistentState).toEqual({ session: null, local: design.token });

  const secondTab = await context.newPage();
  try {
    await secondTab.goto(design.controlOrigin);
    await expect(
      secondTab.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();

    // Explicit Sign Out on the project picker screen clears storage and returns to Connect.
    await secondTab.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect(
      secondTab.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    const afterPickerSignOut = await secondTab.evaluate((key) => ({
      session: sessionStorage.getItem(key),
      local: localStorage.getItem(key),
    }), TOKEN_STORAGE_KEY);
    expect(afterPickerSignOut).toEqual({ session: null, local: null });

    await secondTab.reload();
    await expect(
      secondTab.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();

    // Rejected/stale stored token silently clears storage and shows Connect with no error alert.
    await secondTab.evaluate((key) => {
      localStorage.setItem(key, "stale-rotated-token");
    }, TOKEN_STORAGE_KEY);
    await secondTab.reload();
    await expect(
      secondTab.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    await expect(secondTab.getByRole("alert")).toHaveCount(0);
    const afterStale = await secondTab.evaluate((key) => ({
      session: sessionStorage.getItem(key),
      local: localStorage.getItem(key),
    }), TOKEN_STORAGE_KEY);
    expect(afterStale).toEqual({ session: null, local: null });
  } finally {
    await secondTab.close();
  }
});

test("optimistic pin appears before the initial comments list resolves and prior-revision region pins wait for the new revision list", async ({
  design,
  page,
}) => {
  let holdInitialList = true;
  let releaseInitialList = () => {};
  let initialListGate = new Promise<void>((resolve) => {
    releaseInitialList = resolve;
  });
  let holdRev2List = false;
  let releaseRev2List = () => {};
  let rev2ListStarted = () => {};
  const rev2ListStartedPromise = new Promise<void>((resolve) => {
    rev2ListStarted = resolve;
  });
  const rev2ListGate = new Promise<void>((resolve) => {
    releaseRev2List = resolve;
  });

  const routeComments = async (route: Route) => {
    if (holdInitialList) {
      await initialListGate;
    } else if (holdRev2List) {
      rev2ListStarted();
      await rev2ListGate;
    }
    await route.continue();
  };
  await page.route("**/api/operations/design_list_comments", routeComments);

  try {
    await page.goto(
      `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`,
    );
    await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
    await page.getByRole("button", { name: "Подключиться", exact: true }).click();

    const frame = page.frameLocator("article.artboard.active iframe");
    await expect(
      frame.getByRole("button", { name: "Start your workspace", exact: true }),
    ).toBeVisible();

    // Save a comment BEFORE the very first design_list_comments response has resolved (comments === null).
    await page
      .getByRole("button", { name: "Оставить комментарий", exact: true })
      .click();
    const anonymous = frame.locator("p.eyebrow").first();
    await pickCommentTarget(page, anonymous);
    const composer = page.locator(".canvas-comment-composer");
    await expect(composer).toBeVisible();
    await composer
      .getByRole("textbox", { name: "Текст комментария" })
      .fill("Комментарий до загрузки списка");
    await composer.getByRole("button", { name: "Новый комментарий", exact: true }).click();
    await composer.getByLabel("Сохранить снимок области").uncheck();

    const createdPromise = page.waitForResponse((response) =>
      response.url().endsWith("/design_create_comment"),
    );
    await composer
      .getByRole("button", { name: "Добавить комментарий", exact: true })
      .click();
    const created = z
      .object({ ok: z.literal(true), data: threadCoreSchema })
      .parse(await (await createdPromise).json()).data;

    // Even while the initial comments list has never resolved, composer closes and the pin appears immediately.
    await expect(composer).toHaveCount(0);
    const pin = page.locator(`.comment-pin[data-thread-id="${created.id}"]`);
    await expect(pin).toBeVisible();

    // Now advance the project to a new contentRevision while holding the new revision's comments list.
    holdInitialList = false;
    holdRev2List = true;
    releaseInitialList();
    // Reset gate reference so no stale promise holds anything.
    initialListGate = Promise.resolve();

    const currentContext = await design.client.operation(
      "design_get_context",
      { workingCopyId: design.workingCopyId, detail: "summary" },
      contextSchema,
    );
    const rev2ContextPromise = page.waitForResponse(async (response) => {
      if (!response.url().endsWith("/design_get_context") || response.status() !== 200)
        return false;
      const body = z
        .object({ ok: z.literal(true), data: z.object({ contentRevision: z.string() }) })
        .safeParse(await response.json());
      return body.success && body.data.data.contentRevision !== currentContext.contentRevision;
    });
    await design.agent.operation(
      "design_mutate_annotation",
      {
        workingCopyId: design.workingCopyId,
        operationId: randomUUID(),
        expectedRevision: currentContext.contentRevision,
        pageId: "page-landing",
        kind: "create",
        value: {
          kind: "text",
          text: "Revision bump",
          position: { x: 20, y: 20 },
          width: 200,
          fontSize: 16,
          weight: 400,
          italic: false,
          textColor: "#E7E4DE",
        },
      },
      applySchema,
    );
    await rev2ContextPromise;
    await rev2ListStartedPromise;

    // While rev2's comments list is still pending, prior-revision optimistic region pin must NOT appear in frame fallback.
    await expect(page.locator(".frame-comment-pins")).toHaveCount(0);

    // Once rev2's comments list resolves, the persisted prior-revision region pin appears in the frame fallback cleanly.
    const rev2ListFinished = page.waitForResponse((response) =>
      response.url().endsWith("/design_list_comments"),
    );
    holdRev2List = false;
    releaseRev2List();
    expect((await rev2ListFinished).status()).toBe(200);
    await expect(
      page.locator(`.frame-comment-pins .comment-pin[data-thread-id="${created.id}"]`),
    ).toBeVisible();
  } finally {
    holdInitialList = false;
    holdRev2List = false;
    releaseInitialList();
    releaseRev2List();
    await page.unroute("**/api/operations/design_list_comments", routeComments);
  }
});

test("unchecking remember-me mid-login avoids localStorage, cross-tab sign-out syncs remembered tabs, and transient 503 preserves key for retry", async ({
  design,
  page,
  context,
}) => {
  const editorUrl = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`;

  // 1. Unchecking remember-me during an in-flight login must not write to localStorage.
  let releaseLoginIdentity = () => {};
  let loginIdentityStarted = () => {};
  const loginIdentityStartedPromise = new Promise<void>((resolve) => {
    loginIdentityStarted = resolve;
  });
  const loginIdentityGate = new Promise<void>((resolve) => {
    releaseLoginIdentity = resolve;
  });
  let holdLoginOnce = true;
  const holdLoginRoute = async (route: Route) => {
    if (holdLoginOnce) {
      holdLoginOnce = false;
      loginIdentityStarted();
      await loginIdentityGate;
    }
    await route.continue();
  };
  await page.route("**/api/identity", holdLoginRoute);
  try {
    await page.goto(editorUrl);
    await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
    const rememberBox = page.getByLabel("Запомнить ключ в этом браузере", {
      exact: true,
    });
    await rememberBox.check();
    await page.getByRole("button", { name: "Подключиться", exact: true }).click();
    await loginIdentityStartedPromise;
    await rememberBox.uncheck();
    releaseLoginIdentity();
    await expect(page.locator(".workspace")).toBeVisible();

    const afterMidFlightUncheck = await page.evaluate((key) => ({
      session: sessionStorage.getItem(key),
      local: localStorage.getItem(key),
    }), TOKEN_STORAGE_KEY);
    expect(afterMidFlightUncheck).toEqual({
      session: design.token,
      local: null,
    });
  } finally {
    releaseLoginIdentity();
    await page.unroute("**/api/identity", holdLoginRoute);
  }

  // Sign out to start clean for persistent cross-tab + 503 tests.
  await page.locator(".project-menu-toggle").click();
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(page.getByLabel("Ключ доступа", { exact: true })).toBeVisible();

  // 2. Log in with remember-me, then verify transient 503 preserves the remembered key and allows retry.
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page
    .getByLabel("Запомнить ключ в этом браузере", { exact: true })
    .check();
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(page.locator(".workspace")).toBeVisible();

  const fail503 = async (route: Route) => {
    await route.fulfill({
      status: 503,
      json: {
        ok: false,
        error: {
          code: "unauthorized",
          message: "Сервис временно перегружен",
        },
      },
    });
  };
  await page.route("**/api/identity", fail503);
  try {
    await page.reload();
    await expect(page.getByRole("alert")).toContainText("Сервис временно перегружен");
    await expect(page.getByRole("button", { name: "Повторить", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Выйти", exact: true })).toBeVisible();

    // Valid remembered key must remain preserved in localStorage across transient 503!
    const storedDuring503 = await page.evaluate(
      (key) => localStorage.getItem(key),
      TOKEN_STORAGE_KEY,
    );
    expect(storedDuring503).toBe(design.token);
  } finally {
    await page.unroute("**/api/identity", fail503);
  }

  // Clicking «Повторить» after recovery reconnects seamlessly without re-entering the key.
  await page.getByRole("button", { name: "Повторить", exact: true }).click();
  await expect(page.locator(".workspace")).toBeVisible();

  // 3. Cross-tab sign-out race:
  //    - tabMidReconnect is mid-reconnect with the remembered key when Tab A signs out -> must land on Connect.
  //    - tabConnected is already connected with the remembered key -> must disconnect immediately via storage event.
  //    - tabSessionOnly authenticated independently with sessionStorage -> must stay connected.
  const tabConnected = await context.newPage();
  const tabSessionOnly = await context.newPage();
  const tabMidReconnect = await context.newPage();
  let releaseMidReconnect = () => {};
  let midReconnectStarted = () => {};
  const midReconnectStartedPromise = new Promise<void>((resolve) => {
    midReconnectStarted = resolve;
  });
  const midReconnectGate = new Promise<void>((resolve) => {
    releaseMidReconnect = resolve;
  });
  const holdMidReconnect = async (route: Route) => {
    midReconnectStarted();
    await midReconnectGate;
    await route.continue();
  };
  try {
    await tabConnected.goto(design.controlOrigin);
    await expect(
      tabConnected.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();

    await tabSessionOnly.addInitScript(
      ({ key, token }) => {
        sessionStorage.setItem(key, token);
      },
      { key: TOKEN_STORAGE_KEY, token: design.token },
    );
    await tabSessionOnly.goto(design.controlOrigin);
    await expect(
      tabSessionOnly.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();

    await tabMidReconnect.route("**/api/operations/design_list_projects", holdMidReconnect);
    const navPromise = tabMidReconnect.goto(design.controlOrigin);
    await midReconnectStartedPromise;

    // Tab A clicks «Выйти» while tabMidReconnect is mid-reconnect and tabConnected is live.
    await page.locator(".project-menu-toggle").click();
    await page.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect(page.getByLabel("Ключ доступа", { exact: true })).toBeVisible();

    // Release tabMidReconnect's held request after sign-out.
    releaseMidReconnect();
    await navPromise;

    // Both remembered tabs must return to Connect; independent session-only tab stays connected.
    await expect(
      tabMidReconnect.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    await expect(
      tabConnected.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    await expect(
      tabSessionOnly.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();
  } finally {
    releaseMidReconnect();
    await tabMidReconnect
      .unroute("**/api/operations/design_list_projects", holdMidReconnect)
      .catch(() => {});
    await tabMidReconnect.close();
    await tabConnected.close();
    await tabSessionOnly.close();
  }
});

test("stale 401 preserves a replacement key saved in another tab and queued reconnect cannot commit after sign-out", async ({
  design,
  page,
  context,
}) => {
  // 1a. Hold a 401 for an old key, replace localStorage without a storage event so the 401
  //     actually reaches the catch handler, and verify compare-and-clear preserves the replacement key.
  await page.goto(design.controlOrigin);
  await page.evaluate((key) => {
    localStorage.setItem(key, "stale-old-key");
  }, TOKEN_STORAGE_KEY);

  const tabDirect401 = await context.newPage();
  let releaseDirect401 = () => {};
  let direct401Started = () => {};
  const direct401StartedPromise = new Promise<void>((resolve) => {
    direct401Started = resolve;
  });
  const direct401Gate = new Promise<void>((resolve) => {
    releaseDirect401 = resolve;
  });
  const holdDirect401 = async (route: Route) => {
    direct401Started();
    await direct401Gate;
    await route.continue();
  };
  try {
    await tabDirect401.route("**/api/identity", holdDirect401);
    const navDirect = tabDirect401.goto(design.controlOrigin);
    await direct401StartedPromise;

    // Replace localStorage in-tab (no storage event fires) so the 401 response actually settles.
    await tabDirect401.evaluate(
      ({ key, token }) => {
        localStorage.setItem(key, token);
      },
      { key: TOKEN_STORAGE_KEY, token: design.token },
    );
    const direct401Response = tabDirect401.waitForResponse((response) =>
      response.url().endsWith("/api/identity"),
    );
    releaseDirect401();
    await navDirect;
    expect((await direct401Response).status()).toBe(401);

    await expect(
      tabDirect401.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    expect(
      await tabDirect401.evaluate(
        (key) => localStorage.getItem(key),
        TOKEN_STORAGE_KEY,
      ),
    ).toBe(design.token);
  } finally {
    releaseDirect401();
    await tabDirect401.unroute("**/api/identity", holdDirect401).catch(() => {});
    await tabDirect401.close();
  }

  // 1b. Cross-tab replacement while Tab B's 401 is held in-flight: Tab B aborts & shows Connect,
  //     while Tab A remains authenticated with the replacement key intact.
  await page.evaluate((key) => {
    localStorage.setItem(key, "stale-old-key");
  }, TOKEN_STORAGE_KEY);

  const tabStale = await context.newPage();
  let releaseStale401 = () => {};
  let stale401Started = () => {};
  const stale401StartedPromise = new Promise<void>((resolve) => {
    stale401Started = resolve;
  });
  const stale401Gate = new Promise<void>((resolve) => {
    releaseStale401 = resolve;
  });
  const holdStale401 = async (route: Route) => {
    stale401Started();
    await stale401Gate;
    await route.continue();
  };
  try {
    await tabStale.route("**/api/identity", holdStale401);
    const navStale = tabStale.goto(design.controlOrigin);
    await stale401StartedPromise;

    // Tab A logs in with the valid replacement key while Tab B's 401 is still held.
    await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
    await page
      .getByLabel("Запомнить ключ в этом браузере", { exact: true })
      .check();
    await page.getByRole("button", { name: "Подключиться", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();

    releaseStale401();
    await navStale;

    await expect(
      tabStale.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate((key) => localStorage.getItem(key), TOKEN_STORAGE_KEY),
    ).toBe(design.token);
  } finally {
    releaseStale401();
    await tabStale.unroute("**/api/identity", holdStale401).catch(() => {});
    await tabStale.close();
  }

  // 2. Queued reconnect commit race: fire a storage clear right as Tab B's reconnect fetch completes.
  const tabRace = await context.newPage();
  try {
    await tabRace.addInitScript((key) => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        const url =
          typeof args[0] === "string"
            ? args[0]
            : args[0] instanceof URL
              ? args[0].href
              : args[0].url;
        if (url.endsWith("/design_list_projects")) {
          // Schedule storage clear + storage event in the same microtask turn as the JSON resolution
          // to model Tab A signing out after reconnect validation succeeded but before React commits.
          const originalJson = response.json.bind(response);
          response.json = async () => {
            const payload: unknown = await originalJson();
            queueMicrotask(() => {
              const previous = localStorage.getItem(key);
              localStorage.removeItem(key);
              window.dispatchEvent(
                new StorageEvent("storage", {
                  key,
                  oldValue: previous,
                  newValue: null,
                  storageArea: localStorage,
                }),
              );
            });
            return payload;
          };
        }
        return response;
      };
    }, TOKEN_STORAGE_KEY);

    await tabRace.goto(design.controlOrigin);
    await expect(
      tabRace.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    await expect(
      tabRace.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toHaveCount(0);
    expect(
      await tabRace.evaluate((key) => localStorage.getItem(key), TOKEN_STORAGE_KEY),
    ).toBeNull();
  } finally {
    await tabRace.close();
  }
});

test("eagerly queued reconnect cannot render authenticated UI after localStorage clears before commit, and later session-only login survives another tab signing out", async ({
  design,
  page,
  context,
}) => {
  // 1. Seed a remembered key, then clear localStorage AFTER React queues setConnection(updater)
  //    but BEFORE commit and WITHOUT dispatching any storage event.
  await page.goto(design.controlOrigin);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page
    .getByLabel("Запомнить ключ в этом браузере", { exact: true })
    .check();
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Ваши проекты", exact: true }),
  ).toBeVisible();

  const tabEagerRace = await context.newPage();
  try {
    await tabEagerRace.addInitScript((key) => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        const url =
          typeof args[0] === "string"
            ? args[0]
            : args[0] instanceof URL
              ? args[0].href
              : args[0].url;
        if (url.endsWith("/design_list_projects")) {
          const originalJson = response.json.bind(response);
          response.json = async () => {
            const payload: unknown = await originalJson();
            // Wait several microtasks so App's async continuation runs setConnection(updater)
            // (eagerly evaluating it while localStorage still has the token), then clear
            // localStorage right before React flushes the scheduled render, with NO storage event.
            queueMicrotask(() => {
              queueMicrotask(() => {
                queueMicrotask(() => {
                  localStorage.removeItem(key);
                });
              });
            });
            return payload;
          };
        }
        return response;
      };
    }, TOKEN_STORAGE_KEY);

    await tabEagerRace.goto(design.controlOrigin);
    await expect(
      tabEagerRace.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    await expect(
      tabEagerRace.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toHaveCount(0);
    expect(
      await tabEagerRace.evaluate(
        (key) => localStorage.getItem(key),
        TOKEN_STORAGE_KEY,
      ),
    ).toBeNull();
  } finally {
    await tabEagerRace.close();
  }

  // 2. Stale reconnect listener regression:
  //    Tab B reconnects with Tab A's remembered key -> Tab A signs out -> Tab B logs in WITHOUT Remember
  //    (session-only) -> Tab A logs in WITH Remember and signs out again -> Tab B must stay connected!
  await page.goto(design.controlOrigin);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page
    .getByLabel("Запомнить ключ в этом браузере", { exact: true })
    .check();
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Ваши проекты", exact: true }),
  ).toBeVisible();

  const tabSession = await context.newPage();
  try {
    // Tab B auto-reconnects using Tab A's remembered key.
    await tabSession.goto(design.controlOrigin);
    await expect(
      tabSession.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();

    // Tab A signs out -> Tab B returns to Connect.
    await page.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect(page.getByLabel("Ключ доступа", { exact: true })).toBeVisible();
    await expect(
      tabSession.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();

    // Tab B logs back in WITHOUT Remember (sessionStorage only).
    await tabSession.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
    await expect(
      tabSession.getByLabel("Запомнить ключ в этом браузере", { exact: true }),
    ).not.toBeChecked();
    await tabSession
      .getByRole("button", { name: "Подключиться", exact: true })
      .click();
    await expect(
      tabSession.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();

    // Tab A logs back in WITH Remember and signs out again.
    await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
    await page
      .getByLabel("Запомнить ключ в этом браузере", { exact: true })
      .check();
    await page.getByRole("button", { name: "Подключиться", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect(page.getByLabel("Ключ доступа", { exact: true })).toBeVisible();

    // Tab B must remain connected with its independent sessionStorage key intact!
    await expect(
      tabSession.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();
    await expect(
      tabSession.getByLabel("Ключ доступа", { exact: true }),
    ).toHaveCount(0);
    expect(
      await tabSession.evaluate(
        (key) => ({
          session: sessionStorage.getItem(key),
          local: localStorage.getItem(key),
        }),
        TOKEN_STORAGE_KEY,
      ),
    ).toEqual({ session: design.token, local: null });
  } finally {
    await tabSession.close();
  }
});

test("blocked localStorage falls back cleanly to sessionStorage and 503 reconnect error clears on cross-tab sign-out", async ({
  design,
  page,
  context,
}) => {
  // 1. Blocked localStorage write with Remember checked falls back to sessionStorage and opens the picker.
  const tabBlockedLocal = await context.newPage();
  try {
    await tabBlockedLocal.addInitScript(() => {
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key: string, value: string) {
        if (this === window.localStorage) {
          throw new DOMException("Storage blocked", "QuotaExceededError");
        }
        return originalSetItem.call(this, key, value);
      };
    });
    await tabBlockedLocal.goto(design.controlOrigin);
    await tabBlockedLocal
      .getByLabel("Ключ доступа", { exact: true })
      .fill(design.token);
    await tabBlockedLocal
      .getByLabel("Запомнить ключ в этом браузере", { exact: true })
      .check();
    await tabBlockedLocal
      .getByRole("button", { name: "Подключиться", exact: true })
      .click();

    await expect(
      tabBlockedLocal.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();
    expect(
      await tabBlockedLocal.evaluate(
        (key) => ({
          session: sessionStorage.getItem(key),
          local: localStorage.getItem(key),
        }),
        TOKEN_STORAGE_KEY,
      ),
    ).toEqual({ session: design.token, local: null });

    // Reloading still restores from the sessionStorage fallback cleanly.
    await tabBlockedLocal.reload();
    await expect(
      tabBlockedLocal.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();
  } finally {
    await tabBlockedLocal.close();
  }

  // 2a. Queued 503 reconnect error cannot render the retry screen after localStorage clears before commit.
  await page.goto(design.controlOrigin);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page
    .getByLabel("Запомнить ключ в этом браузере", { exact: true })
    .check();
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Ваши проекты", exact: true }),
  ).toBeVisible();

  const tabQueued503 = await context.newPage();
  const return503 = async (route: Route) => {
    await route.fulfill({
      status: 503,
      json: {
        ok: false,
        error: { code: "service_unavailable", message: "Сервис недоступен" },
      },
    });
  };
  try {
    await tabQueued503.route("**/api/identity", return503);
    await tabQueued503.addInitScript((key) => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        const url =
          typeof args[0] === "string"
            ? args[0]
            : args[0] instanceof URL
              ? args[0].href
              : args[0].url;
        if (url.endsWith("/api/identity")) {
          const originalJson = response.json.bind(response);
          response.json = async () => {
            const payload: unknown = await originalJson();
            queueMicrotask(() => {
              queueMicrotask(() => {
                queueMicrotask(() => {
                  const previous = localStorage.getItem(key);
                  localStorage.removeItem(key);
                  window.dispatchEvent(
                    new StorageEvent("storage", {
                      key,
                      oldValue: previous,
                      newValue: null,
                      storageArea: localStorage,
                    }),
                  );
                });
              });
            });
            return payload;
          };
        }
        return response;
      };
    }, TOKEN_STORAGE_KEY);

    await tabQueued503.goto(design.controlOrigin);
    await expect(
      tabQueued503.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    await expect(
      tabQueued503.getByRole("button", { name: "Повторить", exact: true }),
    ).toHaveCount(0);
  } finally {
    await tabQueued503.unroute("**/api/identity", return503).catch(() => {});
    await tabQueued503.close();
  }

  // 2b. Committed 503 retry screen returns immediately to Connect for a remembered tab,
  //     while an independent sessionStorage-only tab on its 503 retry screen stays on Retry and recovers.
  await page.goto(design.controlOrigin);
  await page.getByLabel("Ключ доступа", { exact: true }).fill(design.token);
  await page
    .getByLabel("Запомнить ключ в этом браузере", { exact: true })
    .check();
  await page.getByRole("button", { name: "Подключиться", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Ваши проекты", exact: true }),
  ).toBeVisible();

  const tabRetry503 = await context.newPage();
  const tabSessionRetry503 = await context.newPage();
  try {
    await tabRetry503.route("**/api/identity", return503);
    await tabRetry503.goto(design.controlOrigin);
    await expect(
      tabRetry503.getByRole("button", { name: "Повторить", exact: true }),
    ).toBeVisible();

    await tabSessionRetry503.addInitScript(
      ({ key, token }) => {
        sessionStorage.setItem(key, token);
      },
      { key: TOKEN_STORAGE_KEY, token: design.token },
    );
    await tabSessionRetry503.route("**/api/identity", return503);
    await tabSessionRetry503.goto(design.controlOrigin);
    await expect(
      tabSessionRetry503.getByRole("button", { name: "Повторить", exact: true }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect(page.getByLabel("Ключ доступа", { exact: true })).toBeVisible();

    // Remembered tab drops to Connect; sessionStorage-only tab stays on Retry with its key intact.
    await expect(
      tabRetry503.getByLabel("Ключ доступа", { exact: true }),
    ).toBeVisible();
    await expect(
      tabRetry503.getByRole("button", { name: "Повторить", exact: true }),
    ).toHaveCount(0);

    await expect(
      tabSessionRetry503.getByRole("button", { name: "Повторить", exact: true }),
    ).toBeVisible();
    await expect(
      tabSessionRetry503.getByLabel("Ключ доступа", { exact: true }),
    ).toHaveCount(0);
    expect(
      await tabSessionRetry503.evaluate(
        (key) => sessionStorage.getItem(key),
        TOKEN_STORAGE_KEY,
      ),
    ).toBe(design.token);

    // After 503 recovers, clicking Retry in the sessionStorage-only tab reconnects cleanly!
    await tabSessionRetry503.unroute("**/api/identity", return503);
    await tabSessionRetry503
      .getByRole("button", { name: "Повторить", exact: true })
      .click();
    await expect(
      tabSessionRetry503.getByRole("heading", { name: "Ваши проекты", exact: true }),
    ).toBeVisible();
  } finally {
    await tabRetry503.unroute("**/api/identity", return503).catch(() => {});
    await tabSessionRetry503.unroute("**/api/identity", return503).catch(() => {});
    await tabRetry503.close();
    await tabSessionRetry503.close();
  }
});
