import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { TOKEN_STORAGE_KEY } from '../../src/ui/authStorage.js';
import { test, expect } from './fixture.js';

test('clean browser context on local 127.0.0.1 enters Helpra Design (H02) immediately without token prompt or Sign out button', async ({
  design,
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    // Root URL opens H02 Home directly without asking for access key
    await page.goto(design.controlOrigin);
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await expect(page.getByLabel('Ключ доступа', { exact: true })).toHaveCount(0);
    // H02 contract: Sign out button must be absent from DOM in loopback mode
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toHaveCount(0);

    // Direct project URL opens the canvas editor immediately without asking for access key
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
    await expect(page.locator('article.artboard.active')).toBeVisible();
    await expect(page.getByLabel('Ключ доступа', { exact: true })).toHaveCount(0);

    // Returning to Home keeps H02 without Sign out button
    await page.locator('.project-menu-toggle').click();
    await page.locator('.project-menu').getByRole('button', { name: 'Все проекты', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('token-gated service (loopbackAutoAuth: false / H01 flow) requires access key and shows Sign out button', async ({
  browser,
}) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'helpra-token-required-e2e-'));
  const root = path.join(dir, 'project');
  await createDemoProject(root);
  const service = await createService({
    stateDir: path.join(dir, 'state'),
    controlPort: 0,
    previewPort: 0,
    loopbackAutoAuth: false,
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    const project = await service.workspace.openProject({ rootPath: root });
    await page.goto(service.controlOrigin);
    await expect(page.getByLabel('Ключ доступа', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Ключ доступа', { exact: true })).toBeFocused();

    // Entering an invalid token is rejected
    await page.getByLabel('Ключ доступа', { exact: true }).fill('invalid-token-value');
    await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
    await expect(page.locator('[role="alert"], .notice.error')).toBeVisible();

    // Entering a valid token opens H01 Home with visible Sign out button
    await page.getByLabel('Ключ доступа', { exact: true }).fill(service.token);
    await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toBeVisible();

    // Explicit sign-out lands back on the connect screen without auto-reconnect loop
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await expect(page.getByLabel('Ключ доступа', { exact: true })).toBeVisible();

    // Re-authenticating to a direct project URL enters the canvas cleanly
    await page.goto(`${service.controlOrigin}/?workingCopyId=${project.workingCopyId}`);
    await page.getByLabel('Ключ доступа', { exact: true }).fill(service.token);
    await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
    await expect(page.locator('article.artboard.active')).toBeVisible();
  } finally {
    await context.close();
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [pending, delayedRequest] of [
  ['identity', '**/api/identity'],
  ['the project list', '**/api/operations/design_list_projects'],
] as const) {
  test(`a remembered session returns to login on cross-tab sign-out while ${pending} is pending`, async ({ context, page }) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'helpra-remote-signout-'));
    const service = await createService({ stateDir: path.join(directory, 'state'), loopbackAutoAuth: false });
    const reconnectingTab = await context.newPage();
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });

    try {
      await page.goto(service.controlOrigin);
      await page.getByLabel('Ключ доступа', { exact: true }).fill(service.token);
      await page.getByLabel('Запомнить ключ в этом браузере', { exact: true }).check();
      await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
      const signOut = page.getByRole('button', { name: 'Выйти', exact: true });
      await expect(signOut).toBeVisible();

      await reconnectingTab.route(delayedRequest, async route => {
        await held;
        await route.continue();
      }, { times: 1 });
      const requested = reconnectingTab.waitForRequest(delayedRequest);
      await reconnectingTab.goto(service.controlOrigin);
      await requested;
      await expect(reconnectingTab.getByRole('status').filter({ hasText: 'Загрузка…' })).toHaveCount(1);
      await expect(reconnectingTab.locator('.startup-splash')).toBeVisible();
      await signOut.click();

      const login = reconnectingTab.getByLabel('Ключ доступа', { exact: true });
      await expect(login).toBeVisible();
      release();
      await reconnectingTab.unrouteAll({ behavior: 'wait' });
      await expect(login).toBeVisible();
    } finally {
      release();
      await reconnectingTab.close();
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('clearing a stale remembered key during another tab’s loopback boot keeps both tabs signed in', async ({ design, context, page }) => {
  const seed = `${design.controlOrigin}/seed-stale-key`;
  await page.route(seed, route => route.fulfill({ contentType: 'text/html', body: '<title>Seed stale key</title>' }));
  await page.goto(seed);
  await page.evaluate(key => localStorage.setItem(key, 'stale-remembered-key'), TOKEN_STORAGE_KEY);

  const other = await context.newPage();
  await other.addInitScript(key => {
    window.addEventListener('storage', event => {
      if (event.key === key && event.newValue === null) sessionStorage.setItem('stale-key-cleared', 'true');
    });
  }, TOKEN_STORAGE_KEY);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await other.route('**/api/identity', async route => { await held; await route.continue(); }, { times: 1 });
  try {
    const identifying = other.waitForRequest('**/api/identity');
    await other.goto(design.controlOrigin);
    await identifying;
    await page.goto(design.controlOrigin);
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await other.waitForFunction(() => sessionStorage.getItem('stale-key-cleared') === 'true');
    release();
    for (const tab of [page, other]) {
      await expect(tab.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
      await expect(tab.getByLabel('Ключ доступа', { exact: true })).toHaveCount(0);
      await expect(tab.getByRole('button', { name: 'Выйти', exact: true })).toHaveCount(0);
    }
    expect(await page.evaluate(key => localStorage.getItem(key), TOKEN_STORAGE_KEY)).toBeNull();
  } finally { release(); await other.close(); }
});

test('Electron host mode ignores a stale key and opens Home and the canvas', async ({ browser }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-electron-auth-'));
  const root = path.join(directory, 'project');
  await createDemoProject(root);
  const service = await createService({ stateDir: path.join(directory, 'state'), electronEmbed: true });
  const page = await browser.newPage();
  try {
    const project = await service.workspace.openProject({ rootPath: root });
    await page.addInitScript(({ key, origin }) => {
      if (location.origin === origin) localStorage.setItem(key, 'stale-electron-key');
    }, { key: TOKEN_STORAGE_KEY, origin: service.controlOrigin });
    await page.goto(service.controlOrigin);
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await expect(page.getByLabel('Ключ доступа', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toHaveCount(0);
    await page.goto(`${service.controlOrigin}/?workingCopyId=${project.workingCopyId}`);
    await expect(page.locator('article.artboard.active')).toBeVisible();
    await expect(page.getByLabel('Ключ доступа', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toHaveCount(0);
  } finally {
    await page.close();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});
