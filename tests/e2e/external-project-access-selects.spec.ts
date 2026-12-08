import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from '@playwright/test';
import { accountPageSchema, externalAccountApi, projectAccessRowSchema } from '../../src/contracts/external-account.js';
import { externalIntegrationApi, gitProfileSchema, type GitRepository } from '../../src/contracts/external-integrations.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { result } from '../fixtures/external-account.js';
import { openModalListbox, signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { gitOrigins, gitProviderFixture, gitTokens } from '../fixtures/external-git-provider.js';
import { admin } from '../fixtures/external-network.js';

let fixture: ExternalEditorFixture;
let git: Awaited<ReturnType<typeof gitProviderFixture>>;
let browser: Browser;

test.beforeAll(async () => {
  git = await gitProviderFixture();
  fixture = await externalEditorFixture({ tls: true, integrationNetwork: git.network });
  const owner = await fixture.session('admin');
  result(await fixture.raw(externalIntegrationApi.profiles, owner.headers, 'POST', {
    provider: 'github', label: 'Design team', baseOrigin: gitOrigins.github, secret: gitTokens.github,
  }), gitProfileSchema);
  browser = await fixture.launchBrowser({ ignoreDefaultArgs: ['--hide-scrollbars'] });
});

test.afterAll(async () => {
  try { await browser?.close(); } finally {
    try { await fixture?.close(); } finally { await git?.close(); }
  }
});

const targetRepository = 'alpha/portal-design';
const longRepositories = ['alpha', 'beta'].map(suffix => ({
  suffix, path: 'org/very-long-shared-repository-prefix-for-the-design-team-' + suffix,
}));
const repositories: GitRepository[] = Array.from({ length: 20 }, (_, index) => ({
  id: String(100 + index),
  path: longRepositories[index]?.path ?? `design/project-${index + 1}`,
  defaultBranch: 'main', archived: false, permission: 'write',
}));
repositories.push({ id: '10', path: targetRepository, defaultBranch: 'main', archived: false, permission: 'write' });

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected visible control');
  return box;
}

async function checkMenu(trigger: Locator, menu: Locator, theme: 'dark' | 'light') {
  await expectCompactPopup(menu, theme);
  await expect(menu).toHaveCSS('position', 'fixed');
  await expect(menu).toHaveAttribute('data-theme', theme);
  const [anchor, popup, viewport] = await Promise.all([
    bounds(trigger), bounds(menu), menu.evaluate(() => ({
      availableWidth: Math.min(document.documentElement.clientWidth, document.documentElement.getBoundingClientRect().width),
      windowWidth: window.innerWidth,
    })),
  ]);
  console.log(`${theme} ${await trigger.getAttribute('aria-label')}: trigger ${anchor.width}px, popup ${popup.width}px`);
  const availableWidth = viewport.availableWidth - 16;
  const expectedWidth = Math.min(Math.max(anchor.width, 240), availableWidth);
  expect.soft(popup.width).toBeGreaterThanOrEqual(Math.min(240, availableWidth));
  expect.soft(Math.abs(popup.width - expectedWidth)).toBeLessThanOrEqual(1);
  expect.soft(popup.x).toBeGreaterThanOrEqual(8);
  expect.soft(popup.x + popup.width).toBeLessThanOrEqual(viewport.windowWidth - 8);
  expect.soft(await menu.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await expect.soft(menu).toHaveCSS('overflow-x', 'hidden', { timeout: 1000 });
}

async function checkChevron(trigger: Locator) {
  const value = trigger.locator('.helpra-select__value').or(trigger.and(trigger.page().locator('input')));
  const icon = trigger.locator('..').locator('.helpra-select__icon');
  const [text, chevron] = await Promise.all([bounds(value), bounds(icon)]);
  const textEnd = text.x + text.width - await value.evaluate(element =>
    element instanceof HTMLInputElement ? Number.parseFloat(getComputedStyle(element).paddingRight) : 0);
  expect.soft(chevron.x - textEnd, `${await trigger.getAttribute('aria-label')} chevron gap`).toBeGreaterThan(0);
}

async function checkSelectedLabel(trigger: Locator, label: string, theme: 'dark' | 'light') {
  const value = trigger.locator('.helpra-select__value');
  await expect(value).toHaveText(label);
  await checkChevron(trigger);
  const { width, height, scrollWidth, scrollHeight, viewport } = await value.evaluate(element => ({
    width: element.clientWidth, height: element.clientHeight,
    scrollWidth: element.scrollWidth, scrollHeight: element.scrollHeight, viewport: window.innerWidth,
  }));
  console.log(`${theme} ${viewport}px ${label}: value ${width}×${height}px, scroll ${scrollWidth}×${scrollHeight}px`);
  expect.soft(scrollWidth).toBeLessThanOrEqual(width + 1);
  expect.soft(scrollHeight).toBeLessThanOrEqual(height + 1);
}

async function checkBranchChevron(branch: Locator, enabled: boolean) {
  const icon = branch.locator('..').locator('.helpra-select__icon');
  const color = await icon.evaluate((element, active) => {
    const probe = document.createElement('span');
    probe.style.color = active ? 'var(--copper)' : 'var(--disabled-ink)';
    element.append(probe);
    const colors = [getComputedStyle(element).color, getComputedStyle(probe).color];
    probe.remove();
    return colors;
  }, enabled);
  expect.soft(color[0]).toBe(color[1]);
}

async function checkPageWidth(page: Page, theme: string) {
  const geometry = await page.evaluate(() => {
    window.scrollTo({ left: 100, top: window.scrollY });
    const root = document.documentElement;
    return { content: root.scrollWidth, clientWidth: root.clientWidth, width: window.innerWidth, scrollX: window.scrollX };
  });
  console.log(`${theme} ${geometry.width}px viewport: page width ${geometry.content}px, client width ${geometry.clientWidth}px, scrollX ${geometry.scrollX}px`);
  expect.soft(geometry.content).toBeLessThanOrEqual(geometry.clientWidth);
  expect.soft(geometry.scrollX).toBe(0);
  await page.evaluate(() => window.scrollTo({ left: 0, top: window.scrollY }));
}

async function checkCompactGitProfile(page: Page, theme: 'dark' | 'light', language: 'en' | 'ru') {
  const russian = language === 'ru';
  await page.getByRole('button', { name: russian ? 'Добавить профиль' : 'Add profile', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: russian ? 'Добавить Git-профиль' : 'Add Git profile' });
  const body = dialog.locator('.helpra-modal__body');
  const { clientWidth, scrollWidth } = await body.evaluate(element => ({
    clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
  }));
  console.log(`${theme} ${language} Add Git profile: dialog client/scroll width ${clientWidth}/${scrollWidth}px`);
  expect.soft(scrollWidth).toBeLessThanOrEqual(clientWidth);

  for (const name of ['GitHub', 'GitLab']) {
    const radio = dialog.getByRole('radio', { name, exact: true });
    await radio.scrollIntoViewIfNeeded();
    const readable = await radio.evaluate(element => {
      const label = element.querySelector('.helpra-segmented__label');
      const viewport = element.closest('.helpra-modal__body');
      if (!label || !viewport) return false;
      const range = document.createRange();
      range.selectNodeContents(label);
      const text = range.getBoundingClientRect();
      const button = element.getBoundingClientRect();
      const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
      return text.width > 0 && text.left >= Math.max(left, button.left) &&
        text.right <= Math.min(left + viewport.clientWidth, button.right);
    });
    expect.soft(readable, `${name} label fits inside its segment and the dialog`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
}

async function checkDirtyRussianBinding(page: Page, theme: 'dark' | 'light') {
  const git = page.getByRole('region', { name: 'Профиль Git' });
  const choices = [
    ['Профиль Git', 'Design team'],
    ['Репозиторий', new RegExp(targetRepository)],
    ['Ветка', 'main'],
  ] as const;
  for (const [label, option] of choices) {
    await git.getByRole('combobox', { name: label, exact: true }).click();
    await page.getByRole('option', { name: option, exact: true }).click();
  }
  const cancel = git.getByRole('button', { name: 'Отмена', exact: true });
  await expect(cancel).toBeVisible();
  await expect(git.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  const scroller = page.locator('.account-main');
  const { clientWidth, scrollWidth } = await scroller.evaluate(element => ({
    clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
  }));
  console.log(`${theme} dirty Russian binding: account client/scroll width ${clientWidth}/${scrollWidth}px`);
  expect.soft(scrollWidth).toBeLessThanOrEqual(clientWidth);
  await checkPageWidth(page, theme);
  await cancel.click();
}

async function checkBindingColumns(page: Page) {
  for (const name of ['Git profile', 'Repository', 'Branch']) {
    const trigger = page.getByRole('combobox', { name, exact: true });
    const box = await bounds(trigger);
    const columnWidth = await trigger.evaluate(element => element.closest('.account-field')?.getBoundingClientRect().width ?? 0);
    expect.soft(box.width, `${name} width`).toBeGreaterThanOrEqual(160);
    expect.soft(box.width, `${name} fills its column`).toBeCloseTo(columnWidth, 1);
    await checkChevron(trigger);
  }
}

async function capture(page: Page, info: TestInfo, name: string) {
  const file = `project-access-${name}.png`;
  const directory = process.env.HELPRA_SELECT_SCREENSHOT_DIR;
  await page.screenshot({ path: directory ? join(directory, file) : info.outputPath(file) });
}

async function toggleProjectWithoutJump(page: Page, name: string, theme: 'dark' | 'light') {
  const toggle = page.getByRole('button', { name, exact: true });
  const header = page.locator('.account-project-row').filter({ has: toggle });
  const tracked = [header, toggle.locator('strong'), header.getByRole('img'), ...await header.locator('.account-row-actions button').all()];
  if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.scrollIntoViewIfNeeded();
  const collapsed = await Promise.all(tracked.map(async locator => ({ locator, y: (await bounds(locator)).y })));
  const check = async (state: string) => {
    const shifts = await Promise.all(collapsed.map(async ({ locator, y }) => Math.abs(y - (await bounds(locator)).y)));
    const shift = Math.max(...shifts);
    console.log(`${theme} ${name} ${state}: max header shift ${shift}px`);
    expect.soft(shift).toBeLessThanOrEqual(0.5);
  };
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await check('expanded');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await check('collapsed again');
  return toggle;
}

async function checkHeaderAfterToggle(toggle: Locator, theme: string, label: string) {
  const header = toggle.page().locator('.account-project-row').filter({ has: toggle });
  const before = await bounds(header);
  await toggle.click();
  await toggle.page().evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(null))));
  const shift = (await bounds(header)).y - before.y;
  console.log(`${theme} ${label}: header shift ${shift}px`);
  expect.soft(shift).toBe(0);
}

async function checkDesktopCollapse(page: Page, project: Locator, theme: 'dark' | 'light') {
  await page.setViewportSize({ width: 1440, height: 420 });
  const scroller = page.locator('.account-main');
  const scrollRange = () => scroller.evaluate(element => element.scrollHeight - element.clientHeight);
  const top = 120;
  for (const release of ['scroll', 'resize'] as const) {
    await project.click();
    await expect(project).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(scrollRange).toBeGreaterThanOrEqual(top);
    await scroller.evaluate((element, value) => { element.scrollTop = value; }, top);
    expect(await scroller.evaluate(element => element.scrollTop)).toBe(top);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await checkHeaderAfterToggle(project, theme, 'collapsing the scrolled desktop project');
    await expect(project).toHaveAttribute('aria-expanded', 'false');
    const retained = await scroller.evaluate(element => element.scrollTop);
    console.log(`${theme} desktop before ${release}: scrollTop ${top}px → ${retained}px`);
    expect.soft(retained).toBe(top);
    if (release === 'scroll') await scroller.evaluate(element => { element.scrollTop = 0; });
    else await page.setViewportSize({ width: 1440, height: 450 });
    await expect.poll(scrollRange).toBe(0);
  }
}

async function checkWrappedRepository(menu: Locator, { path, suffix }: { path: string; suffix: string }) {
  const option = menu.getByRole('option', { name: new RegExp(path) });
  const label = option.getByText(path, { exact: true });
  await expect(label).toBeVisible();
  const text = await label.evaluate((element, ending) => {
    if (!element.firstChild) throw new Error('Expected repository name');
    const all = document.createRange();
    all.selectNodeContents(element);
    const tail = document.createRange();
    tail.setStart(element.firstChild, (element.textContent?.length ?? 0) - ending.length);
    tail.setEndAfter(element.firstChild);
    const full = element.getBoundingClientRect();
    const suffix = tail.getBoundingClientRect();
    const popup = element.closest('[role="listbox"]')?.getBoundingClientRect();
    return {
      lines: all.getClientRects().length,
      visible: !!popup && full.top >= popup.top && full.bottom <= popup.bottom &&
        suffix.width > 0 && suffix.left >= full.left && suffix.right <= full.right + 0.5 &&
        suffix.top >= full.top && suffix.bottom <= full.bottom + 0.5,
      whiteSpace: getComputedStyle(element).whiteSpace,
    };
  }, suffix);
  expect.soft(text.lines).toBeGreaterThan(1);
  expect.soft(text.visible).toBe(true);
  expect.soft(text.whiteSpace).toBe('normal');
  return option;
}

async function checkScrollbar(menu: Locator) {
  const appearance = await menu.evaluate(element => {
    const part = (name: string) => getComputedStyle(element, `::-webkit-scrollbar${name}`);
    const style = getComputedStyle(element);
    const button = part('-button');
    return {
      overflow: element.scrollHeight - element.clientHeight,
      standard: [style.scrollbarWidth, style.scrollbarColor],
      width: part('').width,
      gutter: Math.round(element.getBoundingClientRect().width) - element.clientWidth,
      button: [button.display, button.width, button.height],
      track: part('-track').backgroundColor,
      thumb: part('-thumb').backgroundColor,
    };
  });
  expect(appearance.overflow).toBeGreaterThan(0);
  expect.soft(appearance).toMatchObject({
    standard: ['auto', 'auto'], width: '6px', gutter: 6,
    button: ['none', '0px', '0px'], track: 'rgba(0, 0, 0, 0)',
  });
  expect.soft(appearance.thumb).not.toBe('rgba(0, 0, 0, 0)');
}

for (const theme of ['dark', 'light'] as const) {
  test(`external Git selects fill their columns and keep scrollable popups in ${theme}`, async ({}, info) => {
    const page = await browser.newPage({
      colorScheme: theme, locale: 'en-US', reducedMotion: 'reduce', viewport: { width: 1440, height: 1000 },
    });
    let releaseRepositories = () => {};
    const response = new Promise<void>(resolve => { releaseRepositories = resolve; });
    try {
      await page.route(`**${externalIntegrationApi.profiles}/*/repositories?*`, async route => {
        await response;
        await route.fulfill({ json: { ok: true, data: { items: repositories, nextPage: null } } });
      });
      await signIn(page, fixture.controlOrigin, admin.email, admin.password);
      await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.a.projectKey);
      await expect(page.locator('.account-project-row')).toHaveCount(2);
      const first = await toggleProjectWithoutJump(page, 'project-alpha', theme);
      const project = await toggleProjectWithoutJump(page, 'project-beta', theme);
      await first.click();
      await checkHeaderAfterToggle(project, theme, 'opening the second project');
      await expect.soft(first).toHaveAttribute('aria-expanded', 'true', { timeout: 1000 });
      await project.click();
      if (await first.getAttribute('aria-expanded') === 'true') await first.click();
      await capture(page, info, `collapsed-${theme}`);
      await project.click();
      const select = (name: string) => page.getByRole('combobox', { name, exact: true });
      const menu = (name: string) => page.getByRole('listbox', { name, exact: true });
      const profile = select('Git profile');
      const repository = select('Repository');
      const branch = select('Branch');
      await expect(repository).toBeDisabled();
      await expect(branch).toBeDisabled();
      await checkBranchChevron(branch, false);
      await profile.click();
      await checkMenu(profile, menu('Git profile'), theme);
      await menu('Git profile').getByRole('option', { name: 'Design team' }).click();
      try {
        await expect(repository).toBeDisabled();
        await checkBindingColumns(page);
      } finally { releaseRepositories(); }

      await expect(repository).toBeEnabled();
      await expect(repository).toHaveText('—');
      await checkBindingColumns(page);
      await capture(page, info, `expanded-${theme}`);
      await repository.click();
      const repositoryMenu = menu('Repository');
      await checkMenu(repository, repositoryMenu, theme);
      await checkScrollbar(repositoryMenu);
      for (const name of longRepositories) await checkWrappedRepository(repositoryMenu, name);
      await capture(page, info, `repositories-${theme}`);

      for (const name of longRepositories) {
        await (await checkWrappedRepository(repositoryMenu, name)).click();
        await expect(repository).toHaveText(name.path);
        await expect(repository.locator('.helpra-select__value')).toHaveCSS('text-overflow', 'ellipsis');
        await checkChevron(repository);
        await repository.click();
      }
      await repositoryMenu.hover();
      await page.mouse.wheel(0, 500);
      await expect.poll(() => repositoryMenu.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      await repositoryMenu.getByRole('option', { name: new RegExp(targetRepository) }).click();
      await expect(repository).toHaveText(targetRepository);
      await checkBindingColumns(page);
      await repository.click();
      await checkMenu(repository, repositoryMenu, theme);
      await repository.press('Escape');
      await expect(branch).toBeEnabled();
      await checkBranchChevron(branch, true);
      await branch.click();
      await checkMenu(branch, menu('Branch'), theme);
      await menu('Branch').getByRole('option', { name: 'main', exact: true }).click();
      await expect(branch).toHaveText('main');

      const role = select('Role').first();
      await page.setViewportSize({ width: 320, height: 740 });
      await checkPageWidth(page, theme);
      await checkBindingColumns(page);
      await repository.click();
      await checkMenu(repository, repositoryMenu, theme);
      await page.setViewportSize({ width: 240, height: 740 });
      await expect.poll(async () => (await bounds(repositoryMenu)).width).toBeLessThanOrEqual(224);
      await checkMenu(repository, repositoryMenu, theme);
      await checkPageWidth(page, theme);
      await repository.press('Escape');
      await checkPageWidth(page, theme);
      await checkSelectedLabel(role, 'Developer', theme);
      await page.setViewportSize({ width: 320, height: 740 });

      await checkSelectedLabel(role, 'Developer', theme);
      await page.setViewportSize({ width: 441, height: 740 });
      await checkSelectedLabel(role, 'Developer', theme);
      await role.click();
      await checkMenu(role, menu('Role'), theme);
      await role.press('Escape');

      await page.setViewportSize({ width: 320, height: 480 });
      await project.evaluate(element => window.scrollBy({ top: element.getBoundingClientRect().top - 80 }));
      const beforeCollapse = await page.evaluate(() => window.scrollY);
      expect(beforeCollapse).toBeGreaterThan(0);
      await checkHeaderAfterToggle(project, theme, 'collapsing the scrolled mobile project');
      await expect(project).toHaveAttribute('aria-expanded', 'false');
      expect.soft(await page.evaluate(() => window.scrollY)).toBe(beforeCollapse);
      await page.evaluate(() => window.scrollTo({ top: 0 }));
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThan(beforeCollapse);
      await checkDesktopCollapse(page, project, theme);
      await page.setViewportSize({ width: 320, height: 740 });

      await page.goto(fixture.controlOrigin + '/settings/integrations');
      await page.getByRole('switch', { name: 'Enable invitation email' }).click();
      const encryption = select('Encryption');
      for (const width of [441, 320, 240]) {
        await page.setViewportSize({ width, height: 740 });
        await checkSelectedLabel(encryption, 'STARTTLS', theme);
        await encryption.click();
        await checkMenu(encryption, menu('Encryption'), theme);
        await checkPageWidth(page, theme);
        await encryption.press('Escape');
      }
      await page.setViewportSize({ width: 240, height: 480 });
      await checkCompactGitProfile(page, theme, 'en');

      await page.goto(fixture.controlOrigin + '/');
      const dialog = page.getByRole('dialog', { name: 'Clone project' });
      const source = dialog.getByRole('combobox', { name: 'Source project' });
      for (const width of [320, 240]) {
        await page.setViewportSize({ width, height: 740 });
        const catalog = page.locator('.home-main');
        await expect(catalog).toBeVisible();
        expect.soft(await catalog.evaluate(element => element.scrollWidth - element.clientWidth), 'catalog overflow').toBeLessThanOrEqual(0);
        await page.getByRole('button', { name: 'Add', exact: true }).and(page.locator('.home-catalog-add')).click();
        await page.getByRole('menuitem', { name: 'Clone', exact: true }).click();
        await checkChevron(source);
        await checkMenu(source, await openModalListbox(dialog, 'Source project'), theme);
        await checkPageWidth(page, theme);
        const dialogBody = dialog.locator('.helpra-modal__body');
        expect.soft(await dialogBody.evaluate(element => element.scrollWidth - element.clientWidth), 'Clone dialog overflow').toBeLessThanOrEqual(0);
        await source.press('Escape');
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(dialog).toBeHidden();
      }

      await page.setViewportSize({ width: 1440, height: 1000 });
      const owner = await fixture.session('admin');
      const projects = externalAccountApi.admin + '/projects';
      const list = result(await fixture.raw(projects + '?offset=0', owner.headers), accountPageSchema(projectAccessRowSchema));
      const items = list.items.filter(item => item.projectKey === fixture.b.projectKey);
      await page.route(`**${projects}?*`, route => route.fulfill({ json: { ok: true, data: { items, nextOffset: null } } }));
      await page.goto(fixture.controlOrigin + '/settings/projects');
      await expect(page.locator('.account-project-row')).toHaveCount(1);
      await toggleProjectWithoutJump(page, 'project-beta', theme);
    } finally {
      releaseRepositories();
      await page.close();
    }
  });

  test(`Russian Clone and account controls fit compact widths in ${theme}`, async () => {
    const page = await browser.newPage({
      colorScheme: theme, locale: 'ru-RU', reducedMotion: 'reduce', viewport: { width: 240, height: 480 },
    });
    try {
      await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'ru');
      await page.getByRole('button', { name: 'Добавить', exact: true }).and(page.locator('.home-catalog-add')).click();
      await page.getByRole('menuitem', { name: 'Клонировать', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Клонировать проект' });
      const source = dialog.getByRole('combobox', { name: 'Исходный проект' });
      await checkMenu(source, await openModalListbox(dialog, 'Исходный проект'), theme);
      const cloneBody = await dialog.locator('.helpra-modal__body').evaluate(element => ({
        width: element.clientWidth, content: element.scrollWidth,
      }));
      console.log(`${theme} Russian Clone: dialog client/scroll width ${cloneBody.width}/${cloneBody.content}px`);
      expect.soft(cloneBody.content).toBeLessThanOrEqual(cloneBody.width);
      await checkPageWidth(page, theme);

      await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.b.projectKey);
      const members = page.getByRole('heading', { name: 'Участники проекта' });
      await expect(members).toBeVisible();
      const role = page.getByRole('combobox', { name: 'Роль', exact: true });
      await checkSelectedLabel(role, 'Разработчик', theme);
      await checkPageWidth(page, theme);
      await checkDirtyRussianBinding(page, theme);
      for (const width of [441, 500, 701]) {
        await page.setViewportSize({ width, height: 480 });
        await checkSelectedLabel(role, 'Разработчик', theme);
      }

      await page.goto(fixture.controlOrigin + '/settings/integrations');
      await page.getByRole('switch', { name: 'Включить почту для приглашений' }).click();
      const encryption = page.getByRole('combobox', { name: 'Шифрование' });
      for (const width of [701, 500, 441]) {
        await page.setViewportSize({ width, height: 480 });
        await checkSelectedLabel(encryption, 'STARTTLS', theme);
      }
      await page.setViewportSize({ width: 240, height: 480 });
      await encryption.click();
      const implicit = 'TLS при подключении';
      await page.getByRole('option', { name: implicit, exact: true }).click();
      await checkSelectedLabel(encryption, implicit, theme);
      await checkPageWidth(page, theme);
      await checkCompactGitProfile(page, theme, 'ru');
    } finally { await page.close(); }
  });
}

test('archiving a deep-linked project preserves the open sibling Git draft', async () => {
  const owner = await fixture.session('admin');
  const name = 'Project to archive';
  const created = await fixture.success('design_create_project', { name, operationId: randomUUID() }, owner.headers);
  const projects = externalAccountApi.admin + '/projects';
  const list = result(await fixture.raw(projects + '?offset=0', owner.headers), accountPageSchema(projectAccessRowSchema));
  const archived = list.items.find(item => item.workingCopyId === created.workingCopyId);
  if (!archived) throw new Error('New project missing from access list');

  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
  try {
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/projects?project=' + archived.projectKey);
    const selected = page.getByRole('button', { name, exact: true });
    await expect(selected).toHaveAttribute('aria-expanded', 'true');
    const sibling = page.getByRole('button', { name: 'project-beta', exact: true });
    await sibling.click();
    const siblingRow = page.locator('.account-list-item').filter({ has: sibling });
    await siblingRow.getByRole('combobox', { name: 'Git profile', exact: true }).click();
    await page.getByRole('option', { name: 'Design team' }).click();
    const folder = siblingRow.getByRole('textbox', { name: 'Repository folder' });
    await folder.fill('draft/components');

    const selectedRow = page.locator('.account-list-item').filter({ has: selected });
    await selectedRow.getByRole('button', { name: 'Delete project' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(selectedRow).toHaveCount(0);
    await expect(sibling).toHaveAttribute('aria-expanded', 'true');
    await expect(folder).toHaveValue('draft/components');
  } finally { await page.close(); }
});
