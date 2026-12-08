import path from 'node:path';
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from '@playwright/test';
import { externalIntegrationApi, gitImportPath, gitInitialSourcesPath, gitProfileSchema } from '../../src/contracts/external-integrations.js';
import { systemsPath } from '../../src/contracts/system-ui-library.js';
import { createService } from '../../src/service/index.js';
import { result } from '../fixtures/external-account.js';
import { openModalListbox, signIn } from '../fixtures/external-account-browser.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { expectSelectionMotion } from '../fixtures/selection-motion.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { gitCreationFixture, importProfile, importRepository, importSystemId } from '../fixtures/git-creation.js';
import { gate } from './startup-splash-helpers.js';
import { importedProject, importedSystem } from '../fixtures/git-creation-http.js';

const copy = (ru: boolean) => ({
  add: ru ? 'Добавить' : 'Add',
  project: ru ? 'Новый проект' : 'New project',
  system: ru ? 'Новая дизайн-система' : 'New design system',
  createSystem: ru ? 'Создать дизайн-систему' : 'Create design system',
  createProject: ru ? 'Создать проект' : 'Create project',
  systems: ru ? 'Дизайн-системы' : 'Design systems',
  profile: ru ? 'Git-профиль' : 'Git profile',
  repo: ru ? 'Репозиторий' : 'Repository',
  branch: ru ? 'Ветка' : 'Branch',
  folder: ru ? 'Папка в репозитории' : 'Repository folder',
  systemLabel: ru ? 'Дизайн-система' : 'Design system',
  systemName: ru ? 'Имя дизайн-системы' : 'Design system name',
  projectName: ru ? 'Имя проекта' : 'Project name',
  source: ru ? 'Источник' : 'Source',
  fromGit: ru ? 'Из Git' : 'From Git',
  local: ru ? 'Локально' : 'Local',
  importAction: ru ? 'Импортировать' : 'Import',
  description: ru ? 'Описание' : 'Description',
  deviceFolder: ru ? 'Папка на устройстве' : 'Folder on this device',
  folderHint: ru ? 'Необязательно. Выберите папку или укажите путь к новой.'
    : 'Optional. Choose an existing folder or enter a path for a new one.',
  manifest: (kind: 'project' | 'system') => (kind === 'project' ? 'design.json' : 'system.json') + (ru ? ' найден' : ' found'),
  newFolder: ru ? /Будет создана новая папка|будет создана, если её ещё нет/ : /Will create (new )?folder/,
  publish: ru ? 'Опубликовать в Git' : 'Publish to Git',
  checkPublication: ru ? 'Проверить в Git (Pull)' : 'Check Git publication (Pull)',
  archiveSystem: ru ? 'Архивировать дизайн-систему' : 'Archive design system',
  publicationPending: ru ? 'Исход первой публикации пока неизвестен. Проверьте его через Pull.'
    : 'The first publication is unconfirmed. Use Pull to check its result.',
  publicationNotSent: ru ? 'Первая публикация пока не отправлена.' : 'The first snapshot has yet to be published.',
  manual: ru ? 'Подсказки недоступны. Введите путь вручную.' : 'Suggestions are unavailable. Enter the path manually.',
  retryFolder: ru ? 'Повторить · Папка в репозитории' : 'Retry · Repository folder',
  addProfile: ru ? 'Добавить Git-профиль' : 'Add Git profile',
  emptyProfiles: ru ? 'Git-профилей пока нет.' : 'No Git profiles yet.',
  profileName: ru ? 'Название профиля' : 'Profile name',
  token: ru ? 'Токен доступа' : 'Access token',
  verifyProfile: ru ? 'Проверить и сохранить' : 'Verify and save',
});
type Copy = ReturnType<typeof copy>;
type Theme = 'dark' | 'light';

async function openCreation(page: Page, labels: Copy, kind: 'project' | 'system') {
  if (kind === 'system') await page.getByRole('tab', { name: new RegExp(labels.systems) }).click();
  await page.getByRole('button', { name: labels.add, exact: true }).click();
  const direct = page.getByRole('dialog', { name: labels[kind], exact: true });
  const menu = page.getByRole('menuitem', { name: kind === 'project' ? labels.project : labels.createSystem, exact: true });
  await expect(direct.or(menu)).toBeVisible();
  if (await menu.isVisible()) await menu.click();
  await expect(direct).toBeVisible();
  return direct;
}

async function reconcileSystemPublication(page: Page, labels: Copy, git: Awaited<ReturnType<typeof gitCreationFixture>>,
  info: TestInfo, catalog?: { origin: string; systemName: string }) {
  const publish = page.getByRole('button', { name: labels.publish, exact: true });
  const complete = git.provider.interruptPush();
  let catalogPage: Page | undefined;
  const responseFor = (action: 'pull' | 'push') => page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname.startsWith(gitInitialSourcesPath + '/system/') &&
    response.request().postDataJSON()?.action === action);
  try {
    await publish.click();
    const confirmation = page.getByRole('dialog', { name: labels.publish });
    const push = confirmation.getByRole('button', { name: labels.publish, exact: true });
    const pull = confirmation.getByRole('button', { name: labels.checkPublication });
    git.provider.protectBranch();
    const protectedPull = responseFor('pull');
    await pull.click();
    expect((await protectedPull).status()).toBe(200);
    await expect(confirmation.getByText(labels.publicationNotSent, { exact: true })).toBeVisible();
    const protectedPush = responseFor('push');
    await push.click();
    expect(await (await protectedPush).json()).toMatchObject({ error: { code: 'git_branch_protected' } });
    git.provider.protectBranch(false);
    await expect(push).toBeEnabled();

    const failed = responseFor('push');
    await push.click();
    expect((await failed).status()).toBe(503);
    await expect(push).toBeEnabled();
    git.provider.protectBranch();

    await push.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(pull).toBeFocused();
    await expect(pull).toHaveCSS('outline-width', '1px');
    await expect(pull).toHaveCSS('border-top-width', '0px');
    const unresolved = responseFor('pull');
    await page.keyboard.press('Enter');
    expect((await unresolved).status()).toBe(409);
    await expect(confirmation.getByText(labels.publicationPending, { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('system-git-publication-pending.png'), animations: 'disabled' });

    if (catalog) {
      catalogPage = await page.context().newPage();
      await catalogPage.goto(catalog.origin);
      await catalogPage.getByRole('tab', { name: new RegExp(labels.systems) }).click();
      await catalogPage.getByRole('button', { name: labels.archiveSystem + ': ' + catalog.systemName, exact: true }).click();
      const archive = catalogPage.getByRole('dialog', { name: labels.archiveSystem, exact: true });
      await archive.getByRole('button', { name: labels.archiveSystem, exact: true }).click();
      await expect(archive.getByText(labels.publicationPending, { exact: true })).toBeVisible();
      await expect(archive.getByRole('button', { name: labels.checkPublication })).toBeVisible();
    }
    await complete(true);
    const reconciled = responseFor('pull');
    await pull.click();
    expect((await reconciled).status()).toBe(200);
    await expect(confirmation).toBeHidden();
    await expect(publish).toBeHidden();
    if (catalogPage) {
      const archive = catalogPage.getByRole('dialog', { name: labels.archiveSystem, exact: true });
      await archive.getByRole('button', { name: labels.checkPublication }).click();
      await expect(archive.getByText(labels.publicationPending, { exact: true })).toBeHidden();
      await expect(archive.getByRole('button', { name: labels.archiveSystem, exact: true })).toBeEnabled();
    }
  } finally {
    try { await catalogPage?.close(); }
    finally {
      git.provider.protectBranch(false);
      await complete(false);
    }
  }
}

async function assertChrome(dialog: Locator, theme: Theme) {
  await expectCompactPopup(dialog, theme, 'modal');
  await expect(dialog).toHaveCSS('width', '680px');
  await expect(dialog.locator('select')).toHaveCount(0);
  await expect(dialog.locator('.sliding-pill').last()).toBeVisible();
  await expect.poll(() => dialog.locator('.git-creation-mode, .helpra-segmented__item, .helpra-input, .helpra-select__control')
    .evaluateAll(elements => elements.filter(element => getComputedStyle(element).borderTopWidth !== '0px')
      .map(element => element.className))).toEqual([]);
  const body = dialog.locator('.git-system-library-scroll, .helpra-modal__body:not(:has(.git-system-library-scroll))');
  await expect(body).toHaveCSS('scrollbar-gutter', 'stable');
  await checkScrollbar(body);
}

async function assertFieldLayout(dialog: Locator, labels: Copy, kind: 'project' | 'system') {
  const fields = dialog.locator('.creation-field');
  const setup = kind === 'project' ? [labels.projectName, labels.systemLabel, labels.source] : [labels.systemName, labels.source];
  const git = await dialog.getByRole('radio', { name: labels.fromGit }).getAttribute('aria-checked');
  if (git === 'true') setup.push(labels.profile, labels.repo, labels.branch, labels.folder);
  const grid = await fields.evaluateAll(elements => elements.map(element => {
    const caption = element.querySelector('.creation-field-label')!;
    const label = caption.getBoundingClientRect();
    const icon = caption.querySelector('svg')!.getBoundingClientRect();
    const text = caption.querySelector('span')!.getBoundingClientRect();
    const control = element.querySelector('.creation-field-control')!.getBoundingClientRect();
    return { label: caption.textContent, alignedIcon: icon.right <= text.left && icon.top < text.bottom && icon.bottom > text.top,
      columnRatio: control.width / label.width, labelX: label.x, controlX: control.x, y: label.y };
  }));
  expect(grid.slice(0, setup.length).map(row => row.label)).toEqual(setup);
  expect(grid.every((row, index) => row.alignedIcon && row.labelX < row.controlX &&
    row.controlX === grid[0]?.controlX && (index === 0 || row.y > grid[index - 1]!.y))).toBe(true);
  for (const row of grid) expect(row.columnRatio).toBeCloseTo(2, 2);
}

async function assertInlineSelects(dialog: Locator) {
  await dialog.page().mouse.move(0, 0);
  for (const select of await dialog.locator('.select-inline').all()) {
    const trigger = select.getByRole('combobox');
    await expect(trigger).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const [chevron, value] = await Promise.all([
      select.locator('.helpra-select__icon').boundingBox(), select.locator('.helpra-select__value').boundingBox(),
    ]);
    expect(chevron && value && chevron.x + chevron.width < value.x).toBe(true);
  }
}

async function checkScrollbar(region: Locator) {
  const styles = await region.evaluate(element => ({
    buttons: getComputedStyle(element, '::-webkit-scrollbar-button').display,
    track: getComputedStyle(element, '::-webkit-scrollbar-track').backgroundColor,
  }));
  expect(styles).toEqual({ buttons: 'none', track: 'rgba(0, 0, 0, 0)' });
}

async function addLocalGitProfile(system: Locator, labels: Copy, theme: Theme, info: TestInfo) {
  await expect(system.getByRole('combobox', { name: labels.profile })).toHaveText(labels.emptyProfiles);
  await system.getByRole('button', { name: labels.addProfile }).click();
  const setup = system.page().getByRole('dialog', { name: labels.addProfile });
  await expectCompactPopup(setup, theme, 'modal');
  await expect(setup.locator('select')).toHaveCount(0);
  await checkScrollbar(setup.locator('.helpra-modal__body'));
  const fields = setup.locator('.git-profile-fields');
  await expect(fields).toHaveCSS('display', 'grid');
  const borders = await fields.locator('input, [role="radio"]').evaluateAll(elements =>
    elements.map(element => getComputedStyle(element).borderTopWidth));
  expect(borders.every(width => width === '0px')).toBe(true);
  const label = setup.getByLabel(labels.profileName);
  await label.focus();
  await label.press('Tab');
  const provider = setup.getByRole('radio', { name: 'GitLab' });
  await expect(provider).toBeFocused();
  await expect(provider).toHaveCSS('outline-width', '1px');
  await provider.press('Shift+Tab');
  await expect(label).toBeFocused();
  await expect(label).toHaveCSS('outline-width', '1px');
  await label.fill(importProfile.label);
  await setup.getByLabel('URL GitLab').fill(importProfile.baseOrigin);
  await system.page().screenshot({ path: info.outputPath('local-profile-dialog.png'), animations: 'disabled' });
  await setup.getByLabel(labels.token).fill(importProfile.secret);
  await setup.getByRole('button', { name: labels.verifyProfile }).click();
  await expect(setup).toBeHidden();
}

async function checkPopup(dialog: Locator, listbox: Locator, theme: Theme) {
  await expectCompactPopup(listbox, theme);
  await expect(listbox).toHaveCSS('position', 'fixed');
  await expect(listbox).toHaveAttribute('data-modal-portal', await dialog.getAttribute('data-modal-id') ?? '');
  await expect(listbox).toHaveAttribute('data-theme', theme);
  expect(await listbox.evaluate(element => element.closest('.helpra-modal__body') === null)).toBe(true);
  await checkScrollbar(listbox);
}

async function checkPopupTracking(dialog: Locator, field: Locator, listbox: Locator) {
  const page = dialog.page();
  const viewport = page.viewportSize();
  const initial = await listbox.boundingBox();
  if (!viewport || !initial) throw new Error('Missing popup viewport');
  await page.setViewportSize({ width: viewport.width - 90, height: viewport.height - 230 });
  await expect.poll(async () => (await listbox.boundingBox())?.x).not.toBe(initial.x);
  const list = await listbox.boundingBox();
  const anchor = await field.boundingBox();
  expect(list?.x).toBeCloseTo(anchor?.x ?? 0, 0);
  const body = dialog.locator('.helpra-modal__body');
  const changed = await body.evaluate(element => {
    const before = element.scrollTop;
    element.scrollTop += before > 32 ? -24 : 24;
    return element.scrollTop !== before;
  });
  expect(changed).toBe(true);
  await expect.poll(async () => (await listbox.boundingBox())?.y).not.toBe(list?.y);
  await expect(field).toBeFocused();
  await page.setViewportSize(viewport);
}

async function chooseSource(dialog: Locator, labels: Copy, theme: Theme, repository = importRepository) {
  const profile = await openModalListbox(dialog, labels.profile);
  await checkPopup(dialog, profile, theme);
  await profile.getByRole('option', { name: importProfile.label }).click();
  const repositories = await openModalListbox(dialog, labels.repo);
  await checkPopup(dialog, repositories, theme);
  await repositories.getByRole('option', { name: repository }).click();
  const branch = dialog.getByRole('combobox', { name: labels.branch });
  await expect(branch).toHaveText('main');
  const branches = await openModalListbox(dialog, labels.branch);
  await checkPopup(dialog, branches, theme);
  await expect(branches.getByRole('option', { name: /^main/ })).toHaveAttribute('aria-selected', 'true');
  await branch.press('Escape');
  await expect(branch).toBeFocused();
  await expect(branch).toHaveCSS('outline-width', '1px');
  const arrow = branch.locator('..').locator('.helpra-select__icon');
  await expect(arrow).toHaveText('⌄');
  expect(await arrow.evaluate(element => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--text-copper, var(--copper))';
    element.append(probe);
    const copper = getComputedStyle(probe).color === getComputedStyle(element).color;
    probe.remove();
    return copper;
  })).toBe(true);
}

async function checkInitialCreation(dialog: Locator, labels: Copy, kind: 'project' | 'system', gitOnly = false) {
  const heading = dialog.getByRole('heading', { name: labels[kind] });
  await expect(heading).toBeFocused();
  await expect(heading).toHaveAttribute('tabindex', '-1');
  await expect(heading).toHaveCSS('outline-style', 'none');
  if (gitOnly) {
    await expect(dialog.getByRole('radio', { name: labels.local })).toHaveCount(0);
    await expect(dialog.getByRole('radio', { name: labels.fromGit })).toBeChecked();
  } else await expect(dialog.getByRole('radio', { name: labels.local })).toBeChecked();
  await expect(dialog.locator('button[type="submit"]')).toBeDisabled();
}

async function inspectFolderHints(dialog: Locator, labels: Copy, kind: 'project' | 'system', theme: Theme, info: TestInfo) {
  const field = dialog.getByRole('combobox', { name: labels.folder });
  await expect(dialog.getByText(labels.folderHint)).toBeVisible();
  await expect.poll(async () => {
    await field.press('ArrowDown');
    return field.getAttribute('aria-expanded');
  }).toBe('true');
  const list = dialog.page().getByRole('listbox', { name: labels.folder });
  await checkPopup(dialog, list, theme);
  await expect.poll(async () => {
    const [popup, anchor] = await Promise.all([list.boundingBox(), field.boundingBox()]);
    return Boolean(popup && anchor && popup.height <= 104 && Math.min(
      Math.abs(popup.y - anchor.y - anchor.height), Math.abs(anchor.y - popup.y - popup.height),
    ) <= 5);
  }).toBe(true);
  const expected = 'designs/' + kind;
  const first = list.getByRole('option').first();
  await expect(first).toContainText(expected);
  await expect(first.locator('.git-manifest-tag')).toBeVisible();
  await expect(first.locator('.git-manifest-tag')).toHaveText(labels.manifest(kind));
  await expect(first.locator('.git-folder-option-icon')).toBeVisible();
  await expect(first.locator('.git-manifest-tag')).toHaveCSS('border-top-width', '0px');
  await field.press('ArrowDown');
  await expect(field).toHaveCSS('outline-width', '1px');
  await dialog.page().screenshot({ path: info.outputPath(kind + '-folder-hints.png'), animations: 'disabled' });
  if (kind === 'project' && theme === 'dark') await checkPopupTracking(dialog, field, list);
  await field.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(field).toBeFocused();
  await field.fill(expected.slice(0, -1));
  await expect(list.getByRole('option', { name: /aaa-notes/ })).toHaveCount(0);
  await expect(list.getByRole('option').first()).toContainText(expected);
  if (kind === 'system') {
    await list.getByRole('option').first().click();
  } else {
    await field.press('ArrowUp');
    await field.press('Home');
    await field.press('Enter');
  }
  await expect(field).toHaveValue(expected);
  await expect(list).toBeHidden();
  await expect(field).toBeFocused();
}

for (const [theme, language, external] of [
  ['dark', 'ru', true], ['light', 'en', true], ['dark', 'en', false], ['light', 'ru', false],
] as const) {
  test(`creates from Git in ${external ? 'external' : 'local'} · ${theme} · ${language}`, async ({ browser }, info) => {
    const labels = copy(language === 'ru');
    const git = await gitCreationFixture({ emptySecond: true });
    let studio: Awaited<ReturnType<typeof externalEditorFixture>> | undefined;
    let local: Awaited<ReturnType<typeof createService>> | undefined;
    let tlsBrowser: Browser | undefined;
    try {
      if (external) {
        studio = await externalEditorFixture({ tls: true, integrationNetwork: git.provider.network });
        const { headers } = await studio.session('admin');
        result(await studio.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
        tlsBrowser = await studio.launchBrowser({ ignoreDefaultArgs: ['--hide-scrollbars'] });
      } else {
        local = await createService({ stateDir: path.join(git.directory, 'editor'), integrationNetwork: git.provider.network });
      }
      const origin = studio?.controlOrigin ?? local?.controlOrigin;
      if (!origin) throw new Error('Missing fixture origin');
      const context = await (tlsBrowser ?? browser).newContext({
        colorScheme: theme, locale: language, viewport: { width: 960, height: 690 },
      });
      const page = await context.newPage();
      try {
        await context.addInitScript(({ theme, language }) => {
          localStorage.setItem('helpra.ui.language', language);
          localStorage.setItem('helpra-design-ui-theme', theme);
        }, { theme, language });
        if (studio) await signIn(page, origin, admin.email, admin.password, language);
        else await page.goto(origin);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

        const system = await openCreation(page, labels, 'system');
        await checkInitialCreation(system, labels, 'system', external);
        if (local) {
          await expect(system.getByLabel(labels.description)).toBeVisible();
          await expect(system.getByLabel(labels.deviceFolder)).toBeVisible();
          await assertFieldLayout(system, labels, 'system');
          await page.screenshot({ path: info.outputPath('system-local-form.png'), animations: 'disabled' });
          await expectSelectionMotion(system.locator('.git-creation-mode'),
            () => system.getByRole('radio', { name: labels.fromGit }).click());
          await addLocalGitProfile(system, labels, theme, info);
        }
        await assertChrome(system, theme);
        await chooseSource(system, labels, theme);
        await assertFieldLayout(system, labels, 'system');
        await assertInlineSelects(system);
        await page.screenshot({ path: info.outputPath('system-git-form.png'), animations: 'disabled' });
        await expect(system.getByLabel(labels.systemName)).toHaveValue('Design a');
        await inspectFolderHints(system, labels, 'system', theme, info);
        await expect(system.getByLabel(labels.systemName)).toHaveValue('System');
        await system.getByLabel(labels.systemName).fill('Imported style guide');
        const systemBranches = await openModalListbox(system, labels.branch);
        await systemBranches.getByRole('option', { name: 'next/release' }).click();
        const systemFolder = system.getByRole('combobox', { name: labels.folder });
        await systemFolder.fill('designs/system');
        await expect(page.getByRole('listbox', { name: labels.folder })).toBeVisible();
        await systemFolder.press('Escape');
        await expect(system.getByLabel(labels.systemName)).toHaveValue('Imported style guide');
        await system.getByRole('button', { name: labels.importAction }).click();
        await expect(page).toHaveURL(new RegExp('systemId=' + importSystemId));
        await expect(page.locator('.ds-shell')).toBeVisible();
        await page.goto(origin);

        const project = await openCreation(page, labels, 'project');
        await checkInitialCreation(project, labels, 'project');
        await expect(project.getByLabel(labels.description)).toBeVisible();
        if (local) await expect(project.getByLabel(labels.deviceFolder)).toBeVisible();
        await assertFieldLayout(project, labels, 'project');
        await page.screenshot({ path: info.outputPath('project-local-form.png'), animations: 'disabled' });
        await expectSelectionMotion(project.locator('.git-creation-mode'),
          () => project.getByRole('radio', { name: labels.fromGit }).click());
        await assertChrome(project, theme);
        await chooseSource(project, labels, theme);
        await assertFieldLayout(project, labels, 'project');
        await assertInlineSelects(project);
        await page.screenshot({ path: info.outputPath('project-git-form.png'), animations: 'disabled' });
        if (local && theme === 'dark') {
          await page.setViewportSize({ width: 375, height: 690 });
          expect(await project.locator('.creation-field').evaluateAll(rows => rows.every(row => {
            const label = row.querySelector('.creation-field-label')?.getBoundingClientRect();
            const control = row.querySelector('.creation-field-control')?.getBoundingClientRect();
            return label && control && label.x === control.x && control.y >= label.bottom;
          }))).toBe(true);
          await expect(project.locator('.helpra-modal__body')).toHaveJSProperty('scrollLeft', 0);
          await page.screenshot({ path: info.outputPath('project-git-form-mobile.png'), animations: 'disabled' });
          await page.setViewportSize({ width: 960, height: 690 });
        }
        await expect(project.getByLabel(labels.projectName)).toHaveValue('Design a');
        await inspectFolderHints(project, labels, 'project', theme, info);
        await expect(project.getByLabel(labels.projectName)).toHaveValue('Project');
        const retryStarted = gate();
        const releaseRetry = gate();
        let calls = 0;
        await page.route(url => url.pathname.endsWith('/folders') && url.searchParams.get('branch') === 'next/release', async route => {
          if (++calls === 2) {
            retryStarted.release();
            await releaseRetry.pending;
            return route.continue();
          }
          return route.fulfill({ status: 429, json: { ok: false, error: {
            code: 'resource_limit', message: 'Fixture folder hints unavailable',
          } } });
        });
        const branches = await openModalListbox(project, labels.branch);
        await branches.getByRole('option', { name: 'next/release' }).click();
        await expect(project.getByText(labels.manual)).toBeVisible();
        await project.getByRole('combobox', { name: labels.folder }).fill('designs/project');
        await expect(project.getByRole('button', { name: labels.importAction })).toBeEnabled();
        if (external) {
          const retry = project.getByRole('button', { name: labels.retryFolder });
          await expect(retry).toHaveCSS('border-top-width', '0px');
          await retry.click();
          await retryStarted.pending;
        }
        await project.getByLabel(labels.projectName).fill('Imported UI project');
        releaseRetry.release();
        if (external) await expect(project.getByText(labels.manual)).toBeHidden();
        if (external && language === 'en') {
          await page.route(url => url.pathname === gitImportPath, route => route.fulfill({
            status: 404, json: { ok: false, error: { code: 'git_import_missing_design_system', message: 'Missing system' } },
          }), { times: 1 });
          await project.getByRole('button', { name: labels.importAction }).click();
          await expect(project.getByText(/Import it via New design system.*HTTP 404, git_import_missing_design_system/)).toBeVisible();
        }
        const systems = await openModalListbox(project, labels.systemLabel);
        await systems.getByRole('option', { name: /Imported style guide/ }).click();
        await expect(project.getByLabel(labels.projectName)).toHaveValue('Imported UI project');
        if (external && language === 'en') {
          await page.route(url => url.pathname === gitImportPath, route => route.fulfill({
            status: 422, json: { ok: false, error: { code: 'catalog_invalid', message: 'The project manifest is incomplete.' } },
          }), { times: 1 });
          await project.getByRole('button', { name: labels.importAction }).click();
          await expect(project.getByText('The project manifest is incomplete. (HTTP 422, catalog_invalid)')).toBeVisible();
        }
        await project.getByRole('button', { name: labels.importAction }).click();
        await expect(page).toHaveURL(/workingCopyId=/);
        await expect(page.locator('.workspace')).toBeVisible();
        await expect(project).toBeHidden();

        for (const [kind, subdir, name] of [
          ['system', 'design/v2', labels.systemName],
          ['project', 'apps/marketing-site', labels.projectName],
        ] as const) {
          await page.goto(origin);
          const create = await openCreation(page, labels, kind);
          await create.getByRole('radio', { name: labels.fromGit }).click();
          await chooseSource(create, labels, theme);
          const field = create.getByRole('combobox', { name: labels.folder });
          await field.fill(subdir);
          await expect(create.getByText(labels.newFolder)).toContainText(subdir);
          await expect(create.getByLabel(name)).not.toHaveValue('');
          if (await field.getAttribute('aria-expanded') === 'true') await field.press('Escape');
          if (kind === 'system') {
            const library = create.getByRole('button', { name: /^(UI-библиотека|UI library) · /u });
            await expect(library).toHaveAttribute('aria-expanded', 'true');
            await library.click();
          }
          const created = page.waitForResponse(response => response.request().method() === 'POST' &&
            new URL(response.url()).pathname === (kind === 'system' ? systemsPath : gitImportPath));
          await create.getByRole('button', { name: labels.importAction }).click();
          const response = await created;
          expect(response.status(), await response.text()).toBe(201);
          expect(response.request().postDataJSON()).toMatchObject({ source: { subdir, branch: 'main' },
            ...(kind === 'project' ? { kind, designSystemId: null } : { uiLibrary: { mode: 'none' } }) });
          await expect(page).toHaveURL(kind === 'system' ? /systemId=/ : /workingCopyId=/);
          await expect(page.locator(kind === 'system' ? '.ds-shell' : '.workspace')).toBeVisible();
          if (kind === 'system') {
            const { data } = await response.json() as { data: { name: string } };
            await reconcileSystemPublication(page, labels, git, info, external ? { origin, systemName: data.name } : undefined);
          }
          else if (local) {
            const publish = page.getByRole('button', { name: labels.publish, exact: true });
            await expect(publish).toBeVisible();
            if (theme === 'light') {
              await publish.click();
              const confirmation = page.getByRole('dialog', { name: labels.publish });
              const pushed = page.waitForResponse(reply => reply.request().method() === 'POST' &&
                new URL(reply.url()).pathname.startsWith(gitInitialSourcesPath + '/'));
              await confirmation.getByRole('button', { name: labels.publish, exact: true }).click();
              const reply = await pushed;
              expect(reply.status(), await reply.text()).toBe(200);
              await expect(confirmation).toBeHidden();
              await expect(publish).toBeHidden();
            }
          }
        }

        await page.goto(origin);
        const firstKind = external ? 'project' : 'system';
        const empty = await openCreation(page, labels, firstKind);
        await checkInitialCreation(empty, labels, firstKind);
        await empty.getByRole('radio', { name: labels.fromGit }).click();
        const submit = empty.getByRole('button', { name: labels.importAction });
        await expect(submit).toBeDisabled();
        await chooseSource(empty, labels, theme, 'alpha/design-b');
        await expect(empty.getByText(language === 'ru' ? 'Репозиторий пуст. При публикации появится первый снимок.'
          : 'The repository is empty. Publishing will create its first snapshot.')).toBeVisible();
        const emptyName = empty.getByLabel(firstKind === 'project' ? labels.projectName : labels.systemName);
        await emptyName.fill('  ');
        await expect(submit).toBeDisabled();
        await emptyName.fill('First repository snapshot');
        if (firstKind === 'system') {
          await empty.getByRole('checkbox', { name: /Инициализировать пустую папку|Initialize the empty folder/u }).check();
        }
        await expect(submit).toBeEnabled();
        await page.screenshot({ path: info.outputPath('first-repository-snapshot.png'), animations: 'disabled' });
        if (local && theme === 'light') {
          const committed = gate();
          const retries: string[] = [];
          await page.route(url => url.pathname === systemsPath, async route => {
            if (route.request().method() !== 'POST') return route.continue();
            const draft = route.request().postDataJSON() as { requestId: string };
            retries.push(draft.requestId);
            if (retries.length === 1) {
              expect((await route.fetch()).status()).toBe(201);
              await route.abort('failed');
              committed.release();
            } else await route.continue();
          });
          await submit.click();
          await committed.pending;
          await expect(submit).toBeEnabled();
          await submit.click();
          await expect(empty).toBeHidden();
          expect(retries).toEqual([expect.stringMatching(/^[a-f0-9-]{36}$/u), retries[0]]);
        } else await submit.click();
        await expect(page).toHaveURL(firstKind === 'project' ? /workingCopyId=/ : /systemId=/);
      } finally { await context.close(); }
    } finally {
      try { await tlsBrowser?.close(); await studio?.close(); await local?.close(); }
      finally { await git.close(); }
    }
  });
}

for (const ru of [false, true]) test(`lets an external Designer create a managed system and view Git status · ${ru ? 'ru' : 'en'}`, async ({}, info) => {
  const git = await gitCreationFixture();
  const studio = await externalEditorFixture({ tls: true, integrationNetwork: git.provider.network });
  const browser = await studio.launchBrowser();
  try {
    expect(await studio.store.access({ action: 'saveRole', roleId: 'project-creator', name: 'Project creator',
      permissions: ['projects.manage', 'canvas.edit', 'design_systems.manage'], version: null, now: Date.now() })).toBe(true);
    expect(await studio.store.access({ action: 'setMembership', projectKey: studio.a.projectKey, userId: studio.memberIds.designer,
      overrideRole: 'project-creator', expectedVersion: 1 })).toMatchObject({ version: 2 });
    const lang = ru ? 'ru' : 'en';
    const theme = ru ? 'dark' : 'light';
    const page = await browser.newPage({ locale: lang, colorScheme: theme, viewport: { width: 1280, height: 720 } });
    await page.addInitScript(language => localStorage.setItem('helpra.ui.language', language), lang);
    await signIn(page, studio.controlOrigin, fixtureEmail('designer'), admin.password, lang);
    const labels = copy(ru);
    const project = await openCreation(page, labels, 'project');
    await expect(project.getByRole('radio', { name: labels.fromGit })).toHaveCount(0);
    await expect(project.getByLabel(labels.projectName)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(project).toBeHidden();
    const tab = page.getByRole('tab', { name: new RegExp(labels.systems) });
    await tab.click();
    await expect(page.getByText(ru ? 'Создайте дизайн-систему, чтобы подключать её к проектам.'
      : 'Create a design system to connect it to projects.', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`designer-empty-${theme}-${lang}.png`), animations: 'disabled' });
    const system = await openCreation(page, labels, 'system');
    await expect(system.getByRole('radio', { name: labels.fromGit })).toHaveCount(0);
    await expect(system.getByText(labels.deviceFolder, { exact: true })).toHaveCount(0);
    await system.getByLabel(labels.systemName).fill('Designer managed system');
    await page.screenshot({ path: info.outputPath(`designer-managed-system-${lang}.png`), animations: 'disabled' });
    await system.getByRole('button', { name: labels.createSystem, exact: true }).click();
    await expect(system).toBeHidden();
    const created = page.getByRole('button', { name: /^Designer managed system /u });
    await expect(created).toBeVisible();
    await created.click();
    await expect(page).toHaveURL(/systemId=/);
    await expect(page.locator('.ds-shell')).toBeVisible();

    const { headers } = await studio.session('admin');
    const profile = result(await studio.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const source = { profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main' };
    const boundSystem = result(await studio.raw(systemsPath, headers, 'POST', {
      name: 'Designer Git system', source: { ...source, subdir: 'designs/system' }, uiLibrary: { mode: 'none' },
    }), importedSystem);
    const boundProject = result(await studio.raw(gitImportPath, headers, 'POST', { kind: 'project', name: 'Designer Git project',
      source: { ...source, subdir: 'designs/project' }, designSystemId: boundSystem.systemId,
    }), importedProject);
    const target = await studio.store.access({ action: 'readTarget', userId: studio.memberIds.admin, target: { workingCopyId: boundProject.workingCopyId } });
    if (!target) throw new Error('Imported Git project is missing');
    await studio.store.access({ action: 'setMembership', projectKey: target.projectKey, userId: studio.memberIds.designer,
      overrideRole: 'project-creator', expectedVersion: null });
    await page.goto(studio.controlOrigin);
    await page.getByRole('tab', { name: ru ? /^Проекты/u : /^Projects/u }).click();
    const projectRow = page.locator(`[data-working-copy-id="${boundProject.workingCopyId}"]`).filter({ hasText: 'Designer Git project' }).first();
    await expect(projectRow.getByRole('status')).toBeVisible();
    await expect(projectRow.getByRole('button', { name: ru ? 'Синхронизировать проект' : 'Sync project', exact: true })).toHaveCount(0);
    await tab.click();
    const systemRow = page.locator(`[data-catalog-system-id="${boundSystem.systemId}"]`);
    await expect(systemRow.getByRole('status')).toBeVisible();
    await expect(systemRow.getByRole('button', { name: ru ? 'Синхронизировать дизайн-систему' : 'Sync design system', exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`designer-sync-capability-${theme}-${lang}.png`), animations: 'disabled' });
  } finally {
    try { await browser.close(); } finally { await studio.close(); await git.close(); }
  }
});

for (const role of ['client', 'developer'] as const) test(`shows a read-only empty system catalog for an external ${role}`, async () => {
  const studio = await externalEditorFixture({ tls: true });
  const browser = await studio.launchBrowser();
  try {
    for (const ru of [false, true]) {
      const lang = ru ? 'ru' : 'en';
      const page = await browser.newPage({ locale: lang, colorScheme: ru ? 'dark' : 'light', viewport: { width: 1280, height: 720 } });
      try {
        await page.addInitScript(language => localStorage.setItem('helpra.ui.language', language), lang);
        await signIn(page, studio.controlOrigin, fixtureEmail(role), admin.password, lang);
        await page.getByRole('tab', { name: new RegExp(copy(ru).systems) }).click();
        await expect(page.getByText(ru ? 'Нет доступных дизайн-систем.' : 'No design systems are available.', { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: ru ? 'Добавить' : 'Add', exact: true })).toHaveCount(0);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); await studio.close(); }
});
