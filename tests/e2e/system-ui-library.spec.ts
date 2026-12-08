import { mkdir, writeFile } from 'node:fs/promises';
import { uiPackageSeed } from '../../src/service/external/git/ui-package-seed.js';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { externalIntegrationApi, gitAutoSyncViewSchema, gitImportPath, gitProfileSchema, uiLibraryViewSchema } from '../../src/contracts/external-integrations.js';
import { systemsPath, uiLibraryPath } from '../../src/contracts/system-ui-library.js';
import { result } from '../fixtures/external-account.js';
import { openModalListbox, signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { gitCreationFixture, importProfile, importRepository } from '../fixtures/git-creation.js';
import { gitCreationHttp, importedProject, importedSystem } from '../fixtures/git-creation-http.js';

async function systemDialog(page: Page) {
  await page.getByRole('tab', { name: /Дизайн-системы/ }).click();
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Новая дизайн-система' });
  const menu = page.getByRole('menuitem', { name: 'Создать дизайн-систему', exact: true });
  await expect(dialog.or(menu)).toBeVisible();
  if (await menu.isVisible()) await menu.click();
  return dialog;
}

async function assertFooter(dialog: Locator, page: Page) {
  const viewport = page.viewportSize();
  const box = await dialog.boundingBox();
  if (!viewport || !box) throw new Error('Missing dialog geometry');
  for (const label of ['Отмена', 'Импортировать']) {
    const button = await dialog.getByRole('button', { name: label, exact: true }).boundingBox();
    if (!button) throw new Error('Missing dialog button');
    expect(button.y).toBeGreaterThanOrEqual(box.y);
    expect(button.y + button.height).toBeLessThanOrEqual(Math.min(viewport.height, box.y + box.height));
  }
}

async function openLibraryListbox(dialog: Locator, section: Locator, label: string) {
  const field = section.getByRole('combobox', { name: label, exact: true });
  await field.click();
  const id = await field.getAttribute('aria-controls');
  if (!id) throw new Error('No library listbox');
  const popup = dialog.page().getByRole('listbox').and(dialog.page().locator(`[id=${JSON.stringify(id)}]`));
  await expect(popup).toHaveAttribute('data-modal-portal', await dialog.getAttribute('data-modal-id') ?? '');
  return popup;
}

async function chooseGit(dialog: Locator) {
  await dialog.getByRole('radio', { name: 'Из Git', exact: true }).click();
  await (await openModalListbox(dialog, 'Git-профиль')).getByRole('option', { name: importProfile.label }).click();
  await (await openModalListbox(dialog, 'Репозиторий')).getByRole('option', { name: importRepository }).click();
  const folder = dialog.getByRole('combobox', { name: 'Папка в репозитории', exact: true });
  await folder.fill('designs/system');
  await folder.press('Tab');
}

for (const theme of ['dark', 'light'] as const) {
  test(`UI library source and synchronization in ${theme}`, async ({ browser }, info) => {
    test.setTimeout(90_000);
    const git = await gitCreationFixture({ emptySecond: true });
    const studio = theme === 'dark' ? await externalEditorFixture({ tls: true, integrationNetwork: git.provider.network }) : undefined;
    const local = !studio ? await gitCreationHttp(git, 'local') : undefined;
    const tlsBrowser = await studio?.launchBrowser();
    const origin = studio?.controlOrigin ?? local?.local?.controlOrigin;
    if (!origin) throw new Error('Missing browser fixture');
    const context = await (tlsBrowser ?? browser).newContext({ colorScheme: theme, locale: 'ru', viewport: { width: 1280, height: 720 } });
    try {
      const headers = (await studio?.session('admin'))?.headers ?? {};
      const profile = result(studio ? await studio.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile)
        : await local?.request(externalIntegrationApi.profiles, 'POST', importProfile) ?? { status: 500, body: '' }, gitProfileSchema);
      const remote = path.join(git.provider.directory, importRepository + '.git');
      const descriptor = 'designs/system/system.json';
      const original = JSON.parse(await gitFixtureCommand(remote, 'show', 'main:' + descriptor));
      await git.provider.advanceMain(10, descriptor, JSON.stringify({ ...original, uiLibrary: {
        kind: 'in_same_repo', sourceId: 'helpra-ui', packageName: '@helpra/ui', subdir: 'ui', required: true,
      } }));
      await context.addInitScript(value => {
        localStorage.setItem('helpra.ui.language', 'ru');
        localStorage.setItem('helpra-design-ui-theme', value);
      }, theme);
      const page = await context.newPage();
      await page.clock.install();
      if (studio) await signIn(page, origin, admin.email, admin.password, 'ru');
      else await page.goto(origin);
      const dialog = await systemDialog(page);
      await expect(dialog.getByRole('radio', { name: 'Локально', exact: true })).toHaveCount(studio ? 0 : 1);
      await chooseGit(dialog);
      const section = dialog.getByRole('region', { name: 'UI-библиотека' });
      await expect(section.getByText('Обязательна', { exact: true })).toBeVisible();
      await expect(section.getByRole('radio', { name: 'В этом репо' })).toBeChecked();
      await expect(section.getByRole('radio', { name: 'Локально', exact: true })).toHaveCount(studio ? 0 : 1);
      if (local) {
        await section.getByRole('radio', { name: 'Локально', exact: true }).click();
        await expect(section.getByLabel('Папка на устройстве')).toBeVisible();
      }
      await section.getByRole('radio', { name: 'Отдельный Git' }).click();
      const selectedProfile = section.getByRole('combobox', { name: 'Git-профиль' });
      await expect(selectedProfile).toBeVisible();
      await expect(selectedProfile).toHaveCSS('border-top-width', '0px');
      await page.mouse.move(1, 1);
      await expect(selectedProfile).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await assertFooter(dialog, page);
      const popup = await openLibraryListbox(dialog, section, 'Git-профиль');
      await expect(popup).toHaveCSS('position', 'fixed');
      await page.screenshot({ path: info.outputPath('library-portal-1280-' + theme + '.png'), animations: 'disabled' });
      await popup.getByRole('option', { name: importProfile.label }).click();
      await (await openLibraryListbox(dialog, section, 'Репозиторий')).getByRole('option', { name: 'alpha/design-b' }).click();
      const consent = section.getByRole('checkbox', { name: 'Инициализировать пустую папку' });
      await expect(consent).not.toBeChecked();
      const importButton = dialog.getByRole('button', { name: 'Импортировать', exact: true });
      await expect(importButton).toBeDisabled();
      const scroll = dialog.locator('.git-system-library-scroll');
      await scroll.evaluate(element => { element.scrollTop = 0; });
      await assertFooter(dialog, page);
      await page.screenshot({ path: info.outputPath('separate-git-top-1280-' + theme + '.png'), animations: 'disabled' });
      await consent.focus();
      await page.keyboard.press('Space');
      await expect(consent).toBeChecked();
      await expect(importButton).toBeEnabled();
      await page.keyboard.press('Space');
      await expect(importButton).toBeDisabled();
      await assertFooter(dialog, page);
      await page.screenshot({ path: info.outputPath('separate-git-1280-' + theme + '.png'), animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 810 });
      await scroll.evaluate(element => { element.scrollTop = 0; });
      await assertFooter(dialog, page);
      await page.screenshot({ path: info.outputPath('separate-git-1440-' + theme + '.png'), animations: 'disabled' });
      await page.setViewportSize({ width: 1280, height: 720 });
      await section.getByRole('radio', { name: 'В этом репо' }).click();
      await section.getByRole('combobox', { name: 'Папка в репе', exact: true }).fill('packages/custom-ui');
      await expect(dialog.getByRole('button', { name: 'Импортировать', exact: true })).toBeDisabled();
      await page.screenshot({ path: info.outputPath('required-library-' + theme + '.png'), animations: 'disabled' });
      await expect(consent).not.toBeChecked();
      await consent.focus();
      await page.keyboard.press('Space');
      await expect(consent).toBeChecked();
      const submit = dialog.getByRole('button', { name: 'Импортировать', exact: true });
      await expect(submit).toBeEnabled();
      const imported = page.waitForResponse(response => new URL(response.url()).pathname === systemsPath && response.request().method() === 'POST');
      await submit.click();
      expect((await imported).status()).toBe(201);
      await expect(dialog).toBeHidden();
      await page.getByRole('button', { name: 'На главный экран' }).click();
      await page.getByRole('tab', { name: /Дизайн-системы/ }).click();
      const row = page.locator('[data-catalog-system-id="fixture-system"]');
      await row.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'UI-библиотека', exact: true }).click();
      const settings = page.getByRole('dialog', { name: 'UI-библиотека', exact: true });
      const folder = settings.getByRole('combobox', { name: 'Папка в репе', exact: true });
      await expect(folder).toHaveValue('packages/custom-ui');
      await expect(settings.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
      await folder.fill('packages/draft');
      await settings.getByRole('button', { name: 'Отмена', exact: true }).click();
      await row.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'UI-библиотека', exact: true }).click();
      await expect(folder).toHaveValue('packages/custom-ui');
      await page.screenshot({ path: info.outputPath('saved-library-' + theme + '.png'), animations: 'disabled' });
      await settings.getByRole('button', { name: 'Отмена', exact: true }).click();
      const refresh = row.getByRole('button', { name: 'Синхронизировать дизайн-систему', exact: true });
      await expect(refresh).toBeVisible();
      await refresh.click();
      await expect(row.getByRole('status')).toHaveText('Синхронизировано · только что');
      await expect(refresh).toHaveCSS('border-top-width', '0px');
      await page.screenshot({ path: info.outputPath('sync-status-' + theme + '.png'), animations: 'disabled' });
      await page.getByRole('button', { name: 'Язык интерфейса · RU' }).click();
      await page.getByRole('button', { name: 'English', exact: true }).click();
      await expect(row.getByRole('status')).toHaveText('Synced · just now');
      await expect(row.getByRole('button', { name: 'Sync design system', exact: true })).toBeVisible();
      const request = async (url: string, method = 'GET', body?: object) => studio
        ? studio.raw(url, headers, method, body)
        : local?.request(url, method, body) ?? { status: 500, body: '' };
      const project = result(await request(gitImportPath, 'POST', { kind: 'project', name: 'Library sync project',
        designSystemId: 'fixture-system', source: { profileId: profile.id, repositoryId: '10',
          repositoryPath: importRepository, branch: 'main', subdir: 'designs/project' } }), importedProject);
      await page.reload();
      await page.getByRole('tab', { name: /Проекты|Projects/ }).click();
      const projectRow = page.locator(`[data-working-copy-id="${project.workingCopyId}"]`).filter({ hasText: 'Library sync project' }).first();
      const projectSync = projectRow.getByRole('button', { name: /Синхронизировать проект|Sync project/ });
      await expect(projectSync).toHaveAccessibleName('Синхронизировать проект');
      await projectSync.click();
      await expect(projectRow.getByRole('status')).toHaveText('Синхронизировано · только что');
      await page.screenshot({ path: info.outputPath('project-status-' + theme + '.png'), animations: 'disabled' });
      await page.clock.fastForward(61_000);
      await expect(projectRow.getByRole('status')).toHaveText('Синхронизировано · 1 минуту назад');
      await page.screenshot({ path: info.outputPath('project-status-aged-' + theme + '.png'), animations: 'disabled' });
      await page.getByRole('button', { name: 'Язык интерфейса · RU' }).click();
      await page.getByRole('button', { name: 'English', exact: true }).click();
      await expect(projectSync).toHaveAccessibleName('Sync project');
      await expect(projectRow.getByRole('status')).toHaveText('Synced · 1 minute ago');
      await page.screenshot({ path: info.outputPath('project-status-en-' + theme + '.png'), animations: 'disabled' });
      const projectEndpoint = '/api/working-copies/' + project.workingCopyId + '/git-auto-sync';
      const systemEndpoint = systemsPath + '/fixture-system/git-sync';
      if (studio) {
        const deny = '**/api/external/projects/*/git-auto-sync';
        await page.route(deny, route => route.fulfill({ status: 403, json: { ok: false, error: { code: 'forbidden', message: 'Forbidden' } } }));
        await projectSync.click();
        await expect(projectRow.getByRole('alert')).toHaveText('Could not start sync');
        await expect(projectRow.getByRole('status')).toHaveText('Synced · 1 minute ago');
        await page.unroute(deny);
      }
      const postSync = async (url: string) => {
        const current = result(await request(url), gitAutoSyncViewSchema);
        const run = async () => result(await request(url, 'POST', { expectedVersion: current.version }), gitAutoSyncViewSchema);
        let view = await run();
        if (view.outcome === 'busy') await expect.poll(async () => { view = await run(); return view.outcome; }).toBe('checked');
        return view;
      };
      const currentHead = await gitFixtureCommand(remote, 'rev-parse', 'main');
      await gitFixtureCommand(remote, 'update-ref', 'refs/heads/main', git.head, currentHead);
      const statusReads: string[] = [];
      page.on('request', request => {
        if (request.method() === 'GET' && request.url().endsWith('/git-auto-sync')) statusReads.push(request.url());
      });
      async function language(ru: boolean) {
        await page.getByRole('button', { name: ru ? 'Interface language · EN' : 'Язык интерфейса · RU' }).click();
        await page.getByRole('button', { name: ru ? 'Русский' : 'English', exact: true }).click();
      }
      async function statusScreenshot(item: Locator, name: string, en: string, ru: string) {
        await expect(item.getByRole('status')).toHaveText(en);
        await page.screenshot({ path: info.outputPath(name + '-en-' + theme + '.png'), animations: 'disabled' });
        await language(true);
        await expect(item.getByRole('status')).toHaveText(ru);
        await page.screenshot({ path: info.outputPath(name + '-ru-' + theme + '.png'), animations: 'disabled' });
        await language(false);
      }
      expect((await postSync(projectEndpoint)).status).toBe('conflict');
      await statusScreenshot(projectRow, 'project-conflict', 'Git conflict', 'Конфликт Git');
      expect(statusReads).toEqual([]);
      await page.getByRole('tab', { name: /^Design systems(?: \d+)?$/u }).click();
      expect((await postSync(systemEndpoint)).status).toBe('conflict');
      await statusScreenshot(row, 'system-conflict', 'Git conflict', 'Конфликт Git');
      await gitFixtureCommand(remote, 'update-ref', '-d', 'refs/heads/main', git.head);
      expect((await postSync(systemEndpoint)).status).toBe('error');
      await statusScreenshot(row, 'system-error', 'Sync failed', 'Ошибка синхронизации');
      await page.getByRole('tab', { name: /^Projects(?: \d+)?$/u }).click();
      expect((await postSync(projectEndpoint)).status).toBe('error');
      await statusScreenshot(projectRow, 'project-error', 'Sync failed', 'Ошибка синхронизации');
      await gitFixtureCommand(remote, 'update-ref', 'refs/heads/main', currentHead);
      await postSync(projectEndpoint);
      await postSync(systemEndpoint);
      await page.goto(origin + '/?workingCopyId=' + encodeURIComponent(project.workingCopyId) + '&artboardId=artboard-landing-desktop');
      const board = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
      const heading = board.frameLocator('iframe').locator('[data-design-id="hero-title"]');
      await expect(heading).toBeVisible();
      await page.getByRole('button', { name: /Оставить комментарий|Leave comment/ }).click();
      const point = await heading.boundingBox();
      if (!point) throw new Error('No comment target');
      await page.mouse.click(point.x + point.width / 2, point.y + point.height / 2);
      const draft = page.getByRole('region', { name: /Новый комментарий|New comment/ }).getByRole('textbox');
      await draft.fill('Draft to preserve');
      const before = await board.boundingBox();
      const [sourceRefresh, updated] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'POST' &&
          /\/api\/operations\/design_get_(context|project_brief)/u.test(response.url())),
        (async () => {
          await git.provider.advanceMain(10, descriptor, JSON.stringify({ ...original, uiLibrary: {
            kind: 'in_same_repo', sourceId: 'helpra-ui', packageName: '@helpra/ui', subdir: 'packages/custom-ui', required: true,
          } }));
          await git.provider.advanceMain(10, 'designs/system/README.md', 'Updated design system during comment');
          return postSync(systemEndpoint);
        })(),
      ]);
      expect(updated.status).toBe('synced');
      expect(sourceRefresh.ok()).toBe(true);
      await expect(draft).toHaveValue('Draft to preserve');
      expect(await board.boundingBox()).toEqual(before);
      await page.screenshot({ path: info.outputPath('canvas-draft-' + theme + '.png'), animations: 'disabled' });
      expect(profile.id).toBeTruthy();
    } finally {
      await context.close();
      await tlsBrowser?.close();
      await studio?.close();
      await local?.close();
      await git.close();
    }
  });
}


test('imports a required package already resolved by the trusted external registry', async ({}, info) => {
  const git = await gitCreationFixture();
  const studio = await externalEditorFixture({ tls: true, integrationNetwork: git.provider.network });
  const browser = await studio.launchBrowser();
  try {
    const workspace = studio.editor.workspace;
    const library = path.join(git.directory, 'trusted-package');
    for (const [name, contents] of uiPackageSeed('@helpra/ui')) {
      const filename = path.join(library, name);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, contents);
    }
    await writeFile(path.join(workspace.workspaceRoot, 'shared-packages.json'), JSON.stringify({
      schemaVersion: 1, sources: [{ sourceId: 'helpra-ui', rootPath: library, packageName: '@helpra/ui', sourceDir: 'src' }],
    }));
    await workspace.sharedPackages.load();
    const descriptor = 'designs/system/system.json';
    const remote = path.join(git.provider.directory, importRepository + '.git');
    const original = JSON.parse(await gitFixtureCommand(remote, 'show', 'main:' + descriptor));
    await git.provider.advanceMain(10, descriptor, JSON.stringify({ ...original, uiLibrary: {
      kind: 'shared_package', sourceId: 'helpra-ui', packageName: '@helpra/ui',
    } }));
    const { headers } = await studio.session('admin');
    const profile = result(await studio.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const page = await browser.newPage({ locale: 'ru', colorScheme: 'dark', viewport: { width: 1280, height: 720 } });
    await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'ru'));
    await signIn(page, studio.controlOrigin, admin.email, admin.password, 'ru');
    const dialog = await systemDialog(page);
    await chooseGit(dialog);
    const submit = dialog.getByRole('button', { name: 'Импортировать', exact: true });
    await expect(submit).toBeEnabled();
    await expect(dialog.getByRole('radio', { name: 'Отдельный Git' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'UI-библиотека · Подключить', exact: true }).click();
    await expect(dialog.getByRole('radio', { name: 'Отдельный Git', exact: true })).toBeVisible();
    await expect(submit).toBeDisabled();
    await dialog.locator('button[aria-expanded="true"].git-ui-toggle').click();
    await expect(dialog.getByRole('radio', { name: 'Отдельный Git', exact: true })).toHaveCount(0);
    await expect(submit).toBeEnabled();
    await page.screenshot({ path: info.outputPath('trusted-registry-dark.png'), animations: 'disabled' });
    const pending = page.waitForResponse(response => new URL(response.url()).pathname === systemsPath && response.request().method() === 'POST');
    await submit.click();
    const response = await pending;
    expect(response.request().postDataJSON()).not.toHaveProperty('uiLibrary');
    expect(response.status(), await response.text()).toBe(201);
    const { systemId } = result({ status: response.status(), body: await response.text() }, importedSystem);
    await expect(dialog).toBeHidden();
    const endpoint = uiLibraryPath(systemId);
    const current = result(await studio.raw(endpoint, headers), uiLibraryViewSchema);
    const destination = path.join(git.provider.directory, 'alpha/design-b.git');
    const oid = await gitFixtureCommand(destination, 'rev-parse', 'main');
    const saved = await studio.raw(endpoint, headers, 'PUT', { mode: 'git_ui_package', expectedVersion: current.version,
      profileId: profile.id, repositoryId: '20', repositoryPath: 'alpha/design-b', branch: 'main', subdir: 'packages/stored',
      initializeIfEmpty: true, expectedRemoteOid: oid,
    });
    expect(saved.status, saved.body).toBe(200);
    await page.getByRole('button', { name: 'На главный экран' }).click();
    await page.getByRole('tab', { name: /^Дизайн-системы(?: \d+)?$/u }).click();
    await page.locator('[data-catalog-system-id=' + JSON.stringify(systemId) + ']').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'UI-библиотека', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'UI-библиотека', exact: true });
    await expect(settings.getByRole('radio', { name: 'Отдельный Git', exact: true })).toBeChecked();
    await expect(settings.getByRole('combobox', { name: 'Git-профиль', exact: true })).toHaveText(importProfile.label);
    await expect(settings.getByRole('combobox', { name: 'Репозиторий', exact: true })).toHaveText('alpha/design-b');
    await expect(settings.getByRole('combobox', { name: 'Ветка', exact: true })).toHaveText('main');
    await expect(settings.getByRole('combobox', { name: 'Папка', exact: true })).toHaveValue('packages/stored');
    await page.screenshot({ path: info.outputPath('saved-separate-library-dark.png'), animations: 'disabled' });
  } finally { await browser.close(); await studio.close(); await git.close(); }
});

test('retries standalone creation with the same request ID and starts the next creation with a new ID', async ({ browser }) => {
  const git = await gitCreationFixture();
  const local = await gitCreationHttp(git, 'local');
  const page = await browser.newPage({ locale: 'ru' });
  try {
    const origin = local.local?.controlOrigin;
    if (!origin) throw new Error('Missing local editor fixture');
    result(await local.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    for (const [file, content] of uiPackageSeed('@helpra/ui')) await git.provider.advanceMain(20, 'packages/ui/' + file, content);
    await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'ru'));
    await page.goto(origin);
    const systemName = 'Система с готовой библиотекой';
    const prepare = async () => {
      const dialog = await systemDialog(page);
      await expect(dialog.getByRole('radio', { name: 'Локально', exact: true })).toBeChecked();
      await dialog.getByLabel('Имя дизайн-системы').fill(systemName);
      await dialog.getByRole('button', { name: 'UI-библиотека · Подключить' }).click();
      const section = dialog.getByRole('region', { name: 'UI-библиотека' });
      await section.getByRole('radio', { name: 'Отдельный Git' }).click();
      await (await openLibraryListbox(dialog, section, 'Git-профиль')).getByRole('option', { name: importProfile.label }).click();
      await (await openLibraryListbox(dialog, section, 'Репозиторий')).getByRole('option', { name: 'alpha/design-b' }).click();
      const folder = section.getByRole('combobox', { name: 'Папка', exact: true });
      await folder.fill('packages/ui');
      await folder.press('Tab');
      const submit = dialog.getByRole('button', { name: 'Создать дизайн-систему', exact: true });
      await expect(submit).toBeEnabled();
      return { dialog, submit };
    };
    const posted: unknown[] = [];
    await page.route(url => url.pathname === systemsPath, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      posted.push(route.request().postDataJSON());
      if (posted.length !== 1) return route.continue();
      const committed = await route.fetch();
      expect(committed.status(), await committed.text()).toBe(201);
      await route.abort('failed');
    });
    const first = await prepare();
    const failed = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === systemsPath);
    await first.submit.click();
    await failed;
    await expect(first.submit).toBeEnabled();
    await first.submit.click();
    await expect(first.dialog).toBeHidden();
    const firstRows = (await local.local?.workspace.listDesignSystems())?.filter(row => row.name === systemName);
    expect(firstRows).toHaveLength(1);
    expect(posted[0]).toMatchObject({ requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u), uiLibrary: { initializeIfEmpty: false } });
    expect(posted[1]).toEqual(posted[0]);

    const second = await prepare();
    await second.submit.click();
    await expect(second.dialog).toBeHidden();
    expect(posted[2]).toMatchObject({ requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u) });
    expect(posted[2]).not.toEqual(posted[1]);
    expect((await local.local?.workspace.listDesignSystems())?.filter(row => row.name === systemName)).toHaveLength(2);
  } finally { await page.close(); await local.close(); await git.close(); }
});
