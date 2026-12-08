import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { createComment } from './comments.js';
import { expect, test } from './fixture.js';

test('Escape cancels a cold project dialog without giving the late chunk focus', async ({ page, design }) => {
  const projectChunk = /\/assets\/ProjectDialog-[^/]+\.js$/;
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(projectChunk, async route => {
    await pending;
    await route.continue();
  });
  await page.goto(design.controlOrigin);
  const add = page.getByRole('button', { name: 'Добавить', exact: true });
  const form = page.getByRole('dialog', { name: 'Новый проект' });
  try {
    await add.click();
    await page.getByRole('menuitem', { name: 'Новый проект', exact: true }).click();
    await expect(add).toBeFocused();
    await delay(1500);
    await expect(form).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(add).toBeFocused();
    const loaded = page.waitForResponse(projectChunk);
    release();
    const response = await loaded;
    expect(response.ok()).toBe(true);
    await response.finished();
    // Wait for the module map and Suspense retry after the held response.
    await page.evaluate(url => import(url), response.url());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(form).toHaveCount(0);
    await expect(add).toBeFocused();
  } finally {
    release();
  }
  await add.click();
  await page.getByRole('menuitem', { name: 'Новый проект', exact: true }).click();
  await expect(form.getByRole('heading', { name: 'Новый проект' })).toBeFocused();
});

for (const language of ['ru', 'en'] as const) {
  for (const theme of ['dark', 'light'] as const) {
    test(`cold Home dialogs open with stable size and localized copy in ${theme} ${language}`, async ({ page, design }, info) => {
      await setCanvasPreferences(page, theme, language);
      let releaseProject = () => {};
      const projectPending = new Promise<void>(resolve => { releaseProject = resolve; });
      const projectChunk = /\/assets\/ProjectDialog-[^/]+\.js$/;
      await page.route(projectChunk, async route => {
        await projectPending;
        await route.continue();
      });
      await page.goto(design.controlOrigin);
      const openedDialogs = await page.evaluateHandle(() => {
        const opened: number[] = [];
        const observer = new MutationObserver(records => {
          for (const { addedNodes } of records) for (const node of addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            const dialog = node.matches('[role="dialog"]') ? node : node.querySelector<HTMLElement>('[role="dialog"]');
            if (dialog) opened.push(dialog.offsetHeight);
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return { opened, observer };
      });
      const add = page.getByRole('button', { name: language === 'ru' ? 'Добавить' : 'Add', exact: true });
      const title = language === 'ru' ? 'Новый проект' : 'New project';
      const requested = page.waitForRequest(projectChunk);
      const form = page.getByRole('dialog', { name: title });
      try {
        await add.click();
        await requested;
        await page.getByRole('menuitem', { name: title, exact: true }).click();
        await expect(add).toBeFocused();
        expect(await form.count()).toBe(0);
      } finally {
        releaseProject();
      }
      const heading = form.getByRole('heading', { name: title });
      await expect(heading).toBeFocused();
      const height = await form.evaluate(el => el instanceof HTMLElement ? el.offsetHeight : 0);
      expect(height).toBeGreaterThan(250);
      const opened = await openedDialogs.evaluate(({ opened, observer }) => { observer.disconnect(); return opened; });
      await openedDialogs.dispose();
      expect(opened).toEqual([height]);
      await info.attach('new-project-dialog', { body: JSON.stringify({ opened, focused: await heading.evaluate(el => document.activeElement === el) }), contentType: 'application/json' });
      await page.keyboard.press('Escape');
      await expect(form).toHaveCount(0);
      await expect(add).toBeFocused();

      let releaseMcp = () => {};
      const mcpPending = new Promise<void>(resolve => { releaseMcp = resolve; });
      await page.route(/\/assets\/McpSettingsDialog-[^/]+\.js$/, async route => {
        await mcpPending;
        await route.continue();
      });
      const mcpDialog = page.getByRole('dialog', { name: language === 'ru' ? 'Настройки MCP' : 'MCP settings' });
      const mcpBody = page.getByTestId('mcp-settings-dialog');
      try {
        await page.getByTestId('home-mcp-settings-btn').click();
        await expect(mcpDialog).toBeVisible();
        await expect(mcpBody).toHaveCount(0);
      } finally {
        releaseMcp();
      }
      await expect(mcpDialog.locator(mcpBody)).toBeVisible();
    });

    test(`Home history, context focus and MCP tabs in ${theme} ${language}`, async ({ page, design }) => {
      const systemPath = join(design.root, 'catalog-system');
      await cp(join(design.projectRoot, 'design-system'), systemPath, { recursive: true });
      const { systemId } = await design.client.operation('design_register_design_system', { rootPath: systemPath }, z.object({ systemId: z.string() }));
      await design.client.operation('design_set_project_design_system', {
        workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, designSystemId: systemId,
      }, z.object({ contentRevision: z.string() }));
      await setCanvasPreferences(page, theme, language);
      await page.goto(design.controlOrigin);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const home = page.locator('.home-page');
      const row = home.locator('.project-row-main').first();
      const focusColor = theme === 'light' ? 'rgb(130, 120, 115)' : 'rgb(158, 146, 139)';
      await row.focus();
      await page.keyboard.press('Shift+F10');
      const menu = page.getByRole('menu');
      await expect(menu).toBeFocused();
      await expect(menu).toHaveCSS('outline-style', 'solid');
      await expect(menu).toHaveCSS('outline-width', '1px');
      await expect(menu).toHaveCSS('outline-color', focusColor);
      await expect(menu).toHaveCSS('border-top-width', '0px');
      await page.keyboard.press('ArrowDown');
      await expect(menu).toHaveAttribute('aria-activedescendant', /-0$/);
      await expect(menu.locator('.active')).toHaveCSS('outline-style', 'none');
      await page.keyboard.press('ArrowDown');
      await expect(menu).toHaveAttribute('aria-activedescendant', /-1$/);
      await expect(menu.getByRole('menuitem', { name: /О проекте|About project/ })).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(menu).toBeHidden();
      await expect(row).toBeFocused();

      await page.emulateMedia({ forcedColors: 'active' });
      await page.keyboard.press('Shift+F10');
      const highlight = await menu.evaluate(element => {
        const probe = element.ownerDocument.createElement('span');
        probe.style.color = 'Highlight';
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(menu).toHaveCSS('outline-style', 'solid');
      await expect(menu).toHaveCSS('outline-width', '1px');
      await expect(menu).toHaveCSS('outline-color', highlight);
      await page.keyboard.press('Escape');
      await page.emulateMedia({ forcedColors: 'none' });

      await row.focus();
      await page.keyboard.press('Shift+F10');
      await expect(menu).toHaveCSS('outline-style', 'solid');
      await expect(menu).toHaveCSS('outline-width', '1px');
      await expect(menu).toHaveCSS('outline-color', focusColor);
      await page.keyboard.press('Escape');
      await expect(row).toBeFocused();
      await row.click({ button: 'right' });
      await expect(menu).toBeFocused();
      await expect(menu).toHaveCSS('outline-style', 'none');
      await expect(menu).toHaveCSS('border-width', '0px');
      await page.keyboard.press('ArrowDown');
      await expect(menu).toHaveCSS('outline-style', 'solid');
      await expect(menu).toHaveCSS('outline-color', focusColor);
      const blank = await home.boundingBox();
      if (!blank) throw new Error('Missing Home bounds');
      const point = { x: blank.x + blank.width - 8, y: blank.y + blank.height - 8 };
      expect(await page.evaluate(({ x, y }) => !document.elementFromPoint(x, y)
        ?.closest('button, a, input, [tabindex]'), point)).toBe(true);
      await page.mouse.click(point.x, point.y);
      await expect(menu).toBeHidden();
      await expect(row).toBeFocused();

      await page.keyboard.press('Shift+F10');
      const expandProject = home.locator('.project-row-trigger').first();
      await expandProject.locator('svg').click();
      await expect(menu).toBeHidden();
      await expect(expandProject).toBeFocused();
      await expandProject.click();

      await row.click();
      const workspace = page.locator('.workspace');
      await expect(workspace).toBeVisible();
      await expect(workspace).not.toHaveAttribute('data-canvas-opening');
      await expect(workspace.frameLocator('[data-preview-layer="current"]:not([data-preview-entering]) iframe')
        .first().locator('body')).toBeVisible();
      const canvasUrl = page.url();
      const historyBeforeSystem = await page.evaluate(() => history.length);
      await page.locator('.project-menu-toggle').click();
      await page.locator('.project-menu').getByRole('button', { name: /^(Дизайн-система|Design system)$/ }).click();
      await expect(page.locator('.ds-workspace')).toBeVisible();
      const systemUrl = page.url();
      await page.goBack();
      await expect(workspace).toBeVisible();
      await expect(page).toHaveURL(canvasUrl);
      expect(await page.evaluate(() => history.length)).toBe(historyBeforeSystem + 1);
      await page.goForward();
      await expect(page.locator('.ds-workspace')).toBeVisible();
      await expect(page).toHaveURL(systemUrl);
      await page.goBack();
      await expect(workspace).toBeVisible();
      await expect(workspace).not.toHaveAttribute('data-canvas-opening');
      const zoom = page.getByRole('button', { name: /^(Масштаб|Zoom)$/ });
      await zoom.click();
      await page.locator('.zoom-presets').getByRole('button', { name: '100%', exact: true }).click();
      await expect(zoom).toHaveText('100%');
      await workspace.focus();
      await page.keyboard.press('Shift+Digit1');
      await expect(zoom).not.toHaveText('100%');
      await page.locator('.canvas-breadcrumb-trigger').click();
      const nav = page.getByTestId('canvas-nav-panel');
      await nav.locator('.canvas-nav-page-row').first().click({ button: 'right' });
      await expect(menu.getByRole('menuitem', { name: /Переименовать|Rename/ })).toBeVisible();
      await expect(menu.getByRole('menuitem', { name: /Поднять выше|Move up/ })).toBeDisabled();
      await expect(menu.getByRole('menuitem', { name: /^(Удалить|Delete)$/ })).toBeDisabled();
      await page.keyboard.press('Escape');
      await nav.locator('.canvas-nav-artboard-btn').first().click({ button: 'right' });
      await menu.getByRole('menuitem', { name: /Просмотр макета|Play artboard/ }).click();
      const fullscreen = page.getByTestId('fullscreen-play-overlay');
      await expect(fullscreen).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(fullscreen).toHaveCount(0);
      await page.goBack();
      await expect(home).toBeVisible();
      await page.goForward();
      await expect(page.locator('.workspace')).toBeVisible();
      await page.goBack();
      await home.locator('.recent-card').first().click({ button: 'right' });
      await expect(menu.getByRole('menuitem', { name: /Открыть|Open/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await home.getByRole('tab', { name: /Дизайн-системы|Design systems/ }).click();
      await home.locator('.ds-catalog-main').first().click({ button: 'right' });
      await menu.getByRole('menuitem', { name: /^(Открыть|Open)$/ }).click();
      await expect(page.locator('.ds-workspace')).toBeVisible();
      await page.goBack();
      await expect(home.locator('.ds-catalog-main').first()).toBeVisible();

      for (const width of [1440, 900, 640, 390]) {
        await page.setViewportSize({ width, height: 800 });
        await page.getByTestId('home-mcp-settings-btn').click();
        const list = page.getByTestId('mcp-settings-dialog').getByRole('tablist', {
          name: language === 'ru' ? 'Клиент MCP' : 'MCP client',
        });
        await expect(list.getByRole('tab')).toHaveText(['Claude', 'Codex', 'Cursor', 'JSON']);
        expect(await list.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await list.getByRole('tab', { name: 'JSON' }).click();
        await expect(list.getByRole('tab', { name: 'JSON' })).toHaveAttribute('aria-selected', 'true');
        await page.keyboard.press('Escape');
        await expect(list).toBeHidden();
      }
      await expect(page.locator('[title]')).toHaveCount(0);
      await home.getByRole('tab', { name: /Проекты|Projects/ }).click();
      await home.locator('.project-row-trigger').first().click();
      const linkedSystem = home.locator('.project-linked-system-main').first();
      await linkedSystem.click({ button: 'right' });
      await expect(menu.getByRole('menuitem', { name: /^(Открыть|Open)$/ })).toBeEnabled();
      await expect(menu.getByRole('menuitem', { name: /О проекте|About project/ })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await linkedSystem.press('Enter');
      await expect(page.locator('.ds-workspace')).toBeVisible();
    });

    test(`canvas context focus returns to the navigator row in ${theme} ${language}`, async ({ page, design }) => {
      await setCanvasPreferences(page, theme, language);
      await page.goto(design.controlOrigin);
      await page.locator('.home-page .project-row-main').first().click();
      await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
      await page.locator('.canvas-breadcrumb-trigger').click();
      const row = page.getByTestId('canvas-nav-panel').locator('.canvas-nav-artboard-btn').first();
      const menu = page.getByRole('menu');
      await row.focus();
      await page.keyboard.press('Shift+F10');
      await expect(menu).toBeFocused();
      await expect(menu).toHaveCSS('outline-style', 'solid');

      const point = { x: 1375, y: 180 };
      expect(await page.evaluate(({ x, y }) => {
        const hit = document.elementFromPoint(x, y);
        return Boolean(hit?.closest('.workspace') && !hit.closest('article, button, a, [role="menu"], [data-canvas-overlay]'));
      }, point)).toBe(true);
      await page.mouse.click(point.x, point.y);
      await expect(menu).toBeHidden();
      await expect(row).toBeFocused();

      await page.keyboard.press('Shift+F10');
      await expect(menu).toBeFocused();
      const grid = page.getByTestId('toggle-dot-grid');
      await grid.locator('svg').click();
      await expect(menu).toBeHidden();
      await expect(grid).toBeFocused();
    });
  }
}

test('creation disables empty names and stays open until the pending request completes', async ({ page, design }) => {
  await page.goto(design.controlOrigin);
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Новый проект', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const submit = dialog.getByRole('button', { name: 'Создать проект', exact: true });
  await expect(submit).toBeDisabled();
  const name = dialog.getByRole('textbox', { name: 'Имя проекта' });
  await name.fill('  ');
  await expect(submit).toBeDisabled();
  await name.fill('Project awaiting response');

  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  const endpoint = '**/api/operations/design_create_project';
  await page.route(endpoint, async route => {
    const response = await route.fetch();
    await pending;
    await route.fulfill({ response });
  });
  try {
    const sent = page.waitForRequest(endpoint);
    await submit.click();
    await sent;
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Отмена', exact: true })).toBeDisabled();
    expect(new URL(page.url()).search).toBe('');
  } finally {
    release();
  }
  await expect(page.locator('.workspace')).toBeVisible();
  await expect(dialog).toBeHidden();
  await page.goBack();
  await expect(page.locator('.home-page')).toBeVisible();
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Новый проект', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Имя проекта' }).fill('project awaiting response');
  await submit.click();
  await expect(dialog.getByText('Проект с таким названием уже существует.')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Открыть существующий', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Папка проекта' }).fill(join(design.root, 'missing-project'));
  const opened = page.waitForResponse('**/api/operations/design_open_project');
  await dialog.getByRole('button', { name: 'Открыть', exact: true }).click();
  expect((await opened).status()).toBe(404);
  await expect(dialog.getByText('Папка не найдена', { exact: false })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.goForward();
  await expect(page.locator('.workspace')).toBeVisible();
});

test('a Home refresh started before creation cannot erase the new Browser Forward route', async ({ page, design }) => {
  await page.goto(design.controlOrigin);
  const home = page.locator('.home-page');
  await home.locator('.project-row-main').first().click();
  await expect(page.locator('.workspace')).toBeVisible();
  const projects = '**/api/operations/design_list_projects';
  let release = () => {};
  let responseReady = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const stale = new Promise<void>(resolve => { responseReady = resolve; });
  await page.route(projects, async route => {
    const response = await route.fetch();
    responseReady();
    await hold;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.getByRole('button', { name: 'Все проекты', exact: true }).click();
    await stale;
    await home.getByRole('button', { name: 'Добавить', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Новый проект', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: 'Имя проекта' }).fill('Project after catalog refresh');
    const refreshed = page.waitForResponse(projects);
    await dialog.getByRole('button', { name: 'Создать проект', exact: true }).click();
    await expect(page.locator('.project-switch strong')).toHaveText('Project after catalog refresh');
    const createdId = new URL(page.url()).searchParams.get('workingCopyId');
    expect(createdId).toBeTruthy();
    const registry = z.object({ data: z.object({ projects: z.array(z.object({ workingCopyId: z.string() })) }) });
    const freshCatalog = registry.parse(await (await refreshed).json()).data.projects;
    expect(freshCatalog.some(copy => copy.workingCopyId === createdId)).toBe(true);
    const delivered = page.waitForResponse(projects);
    release();
    const staleCatalog = registry.parse(await (await delivered).json()).data.projects;
    expect(staleCatalog.some(copy => copy.workingCopyId === createdId)).toBe(false);
    await page.goBack();
    await expect(home).toBeVisible();
    await page.goForward();
    await expect(page.locator('.project-switch strong')).toHaveText('Project after catalog refresh');
    expect(new URL(page.url()).searchParams.get('workingCopyId')).toBe(createdId);
  } finally {
    release();
  }
});

test('copying a navigator page link excludes the open discussion and unrelated URL fields', async ({ page, design }) => {
  const thread = await createComment(design);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: design.controlOrigin });
  const query = new URLSearchParams({
    workingCopyId: design.workingCopyId,
    artboardId: 'artboard-landing-desktop',
    threadId: thread.id,
  });
  await page.goto(`${design.controlOrigin}/?${query}`);
  await expect(page.locator('.canvas-thread-popup')).toHaveAttribute('data-thread-id', thread.id);
  await page.evaluate(() => {
    const url = new URL(location.href);
    url.searchParams.set('tracking', 'discard');
    url.hash = 'discard';
    history.replaceState(history.state, '', url);
  });
  await page.locator('.canvas-breadcrumb-trigger').click();
  await page.getByTestId('canvas-nav-panel').locator('.canvas-nav-page-row').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Скопировать ссылку' }).click();
  const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(link.origin).toBe(design.controlOrigin);
  expect(link.hash).toBe('');
  expect(Object.fromEntries(link.searchParams)).toEqual({
    workingCopyId: design.workingCopyId,
    canvasId: 'canvas-landing',
    pageId: 'page-landing',
    artboardId: 'artboard-landing-desktop',
  });
});
