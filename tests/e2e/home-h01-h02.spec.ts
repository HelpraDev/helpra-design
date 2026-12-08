import { access, cp, mkdtemp, rm, writeFile, readFile, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDemoProject } from '../../src/project/index.js';
import { hashBytes } from '../../src/project/paths.js';
import { publishSourceView } from '../../src/project/source-view.js';
import { createService } from '../../src/service/index.js';
import { test, expect } from '@playwright/test';
import { chooseLanguage } from '../ui/language-dropdown.js';

test('Home keeps current approvals while Project Info shows the pinned revision date', async ({ page }) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'helpra-home-pinned-date-'));
  const project = path.join(dir, 'project');
  await createDemoProject(project);
  const service = await createService({ stateDir: path.join(dir, 'state'), controlPort: 0, previewPort: 0, loopbackAutoAuth: true });
  try {
    const { workingCopyId, contentRevision } = await service.workspace.openProject({ rootPath: project });
    const snapshot = await service.workspace.ensureSnapshot(workingCopyId, contentRevision);
    const approval = await service.operations.execute('design_set_artboard_approval', {
      workingCopyId, artboardId: 'artboard-landing-desktop', status: 'pending_approval', expectedRevision: contentRevision,
    }, { kind: 'human', trustedLocal: true });
    if (!approval.ok) throw new Error(approval.error.message);
    const source = path.join(project, 'src/landing.html');
    const edited = new Date(Date.now() + 60_000);
    await writeFile(source, (await readFile(source, 'utf8')) + '\n<!-- Newer live source -->');
    await utimes(source, edited, edited);

    const info = page.getByRole('button', { name: /^(Информация о проекте|Project information): Helpra Studio$/ });
    const dialog = page.getByRole('dialog', { name: 'Helpra Studio' });
    const date = dialog.locator('dt', { hasText: /^(Обновлён|Updated)$/ }).locator('+ dd time');
    const approvalCount = dialog.locator('dt', { hasText: /^(Холсты и макеты|Canvases and artboards)$/ }).locator('+ dd');
    const row = page.getByRole('button', { name: 'Helpra Studio', exact: true });
    const badge = page.locator(`[data-working-copy-id="${workingCopyId}"] .project-row-badges`);
    const expectHome = async (updatedAt: string) => {
      await page.goto(service.controlOrigin);
      await expect(badge).toHaveText(/^1 (на одобрении|pending approval)$/);
      await row.hover();
      await info.click();
      await expect(date).toHaveAttribute('datetime', updatedAt);
      await expect(approvalCount).toContainText(/\(1 (на одобрении|pending approval)\)/);
    };

    await expectHome(edited.toISOString());
    await publishSourceView(project, contentRevision);
    await expectHome(snapshot.createdAt);
    await publishSourceView(project);
    await expectHome(edited.toISOString());
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Home H02: canonical Dark/Light tokens, EN/RU toggle, accordion, edit/remove fail-closed, recents, and 3-tab DS reader', async ({
  browser,
}) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'helpra-home-h01-h02-'));
  const stateDir = path.join(dir, 'state');
  const dsRoot = path.join(dir, 'system-helpra');
  const alternateSystem = path.join(dir, 'alternate-library');
  const projectA = path.join(dir, 'works-portal');
  const projectB = path.join(dir, 'business-portal');

  await createDemoProject(projectA);
  await cp(path.join(projectA, 'design-system'), dsRoot, { recursive: true });
  const dsSystemPath = path.join(dsRoot, 'system.json');
  const dsSystem = JSON.parse(await readFile(dsSystemPath, 'utf8')) as Record<string, unknown>;
  dsSystem.id = 'system-helpra';
  dsSystem.name = 'Helpra Design System';
  await writeFile(dsSystemPath, JSON.stringify(dsSystem, null, 2) + '\n');
  await cp(dsRoot, alternateSystem, { recursive: true });
  await writeFile(path.join(alternateSystem, 'system.json'), JSON.stringify({
    ...dsSystem, id: 'system-helpra-alternate', name: 'Pilot Design System',
  }, null, 2) + '\n');

  await createDemoProject(projectB);
  const manifestBPath = path.join(projectB, 'design.manifest.json');
  const manifestB = JSON.parse(await readFile(manifestBPath, 'utf8')) as Record<string, unknown>;
  manifestB.projectId = 'example-business';
  await writeFile(manifestBPath, JSON.stringify(manifestB, null, 2) + '\n');

  const service = await createService({
    stateDir,
    controlPort: 0,
    previewPort: 0,
    loopbackAutoAuth: true,
  });

  const consoleErrors: string[] = [];
  const expectedConflictOperations = new Set<string>([
    '/api/operations/design_set_project_design_system', '/api/operations/design_update_design_system',
  ]);
  const pageErrors: string[] = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const captureDir = process.env.HELPRA_HOME_CAPTURE_DIR;
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const expectedConflict = msg.text().includes('409 (Conflict)') &&
      [...expectedConflictOperations].some(operation => msg.location().url.endsWith(operation));
    if (!expectedConflict) consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  try {
    await service.workspace.registerDesignSystem({ rootPath: dsRoot });
    await service.workspace.registerDesignSystem({ rootPath: alternateSystem });
    const openedA = await service.workspace.openProject({ rootPath: projectA });
    const openedB = await service.workspace.openProject({ rootPath: projectB });

    const human = { kind: 'human' as const, trustedLocal: true };
    const ctxA = await service.operations.execute('design_get_context', {
      workingCopyId: openedA.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctxA.ok || !ctxA.data.topology) throw new Error('expected topology A');

    // Update A with name, description, DS, and 1 pending approval
    const updA = await service.operations.execute('design_update_project', {
      workingCopyId: openedA.workingCopyId,
      expectedRevision: ctxA.data.contentRevision,
      name: 'Example workspace',
      description: 'Основные сценарии веб-клиента и чата',
    }, human);
    if (!updA.ok) throw new Error('expected update A');
    const dsSetA = await service.operations.execute('design_set_project_design_system', {
      workingCopyId: openedA.workingCopyId,
      expectedRevision: updA.data.contentRevision,
      designSystemId: 'system-helpra',
    }, human);
    if (!dsSetA.ok) throw new Error('expected ds set A');
    const firstArtboard = ctxA.data.topology.artboards[0]?.value;
    if (firstArtboard) {
      await service.operations.execute('design_set_artboard_approval', {
        workingCopyId: openedA.workingCopyId,
        artboardId: firstArtboard.id,
        status: 'pending_approval',
        expectedRevision: dsSetA.data.contentRevision,
      }, human);
    }

    const updB = await service.operations.execute('design_update_project', {
      workingCopyId: openedB.workingCopyId,
      expectedRevision: openedB.contentRevision,
      name: 'Example Catalog',
      description: 'Панель аналитики и управления тарифами',
    }, human);
    if (!updB.ok) throw new Error('expected update B');

    const manifestA = path.join(projectA, 'design.manifest.json');
    const oldDate = new Date('2024-01-01T00:00:00.000Z');
    await utimes(manifestA, oldDate, oldDate);
    const sourcePath = 'src/landing.html';
    const sourceFile = path.join(projectA, sourcePath);
    const original = await readFile(sourceFile, 'utf8');
    const updatedSource = await service.operations.execute('design_apply_changes', {
      workingCopyId: openedA.workingCopyId, expectedRevision: dsSetA.data.contentRevision,
      operationId: 'edit-home-project-source', changeScope: { kind: 'project' },
      changes: [{ path: sourcePath, expectedHash: hashBytes(original), content: original + '\n<!-- Updated landing source -->' }],
    }, human);
    if (!updatedSource.ok) throw new Error(updatedSource.error.message);
    expect(updatedSource.data.contentRevision).not.toBe(dsSetA.data.contentRevision);
    expect((await stat(manifestA)).mtime.toISOString()).toBe(oldDate.toISOString());
    const sourceUpdatedAt = (await stat(sourceFile)).mtime.toISOString();

    await page.goto(service.controlOrigin);
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();

    // H02: No Sign out button in loopback mode
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toHaveCount(0);

    const add = page.getByRole('button', { name: 'Добавить', exact: true });
    await expect(page.locator('.home-toolbar-actions button').filter({ hasText: /^Добавить$/ })).toHaveCount(1);
    const [titleBounds, addBounds, tabsBounds] = await Promise.all([
      page.getByRole('heading', { name: 'Ваши проекты' }).boundingBox(),
      add.boundingBox(),
      page.getByRole('tablist', { name: 'Разделы каталога' }).boundingBox(),
    ]);
    if (!titleBounds || !addBounds || !tabsBounds) throw new Error('Missing Home toolbar');
    expect(addBounds.y).toBeLessThan(titleBounds.y + titleBounds.height);
    expect(addBounds.y + addBounds.height).toBeGreaterThan(titleBounds.y);
    expect(addBounds.x + addBounds.width).toBeLessThan(tabsBounds.x);
    await add.press('ArrowDown');
    const actions = page.getByRole('menu', { name: 'Действия с проектами' });
    await expect(actions.getByRole('menuitem', { name: 'Новый проект' })).toBeFocused();
    await expect(actions.getByRole('menuitem', { name: 'Клонировать' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(add).toBeFocused();
    await add.click();
    await actions.getByRole('menuitem', { name: 'Открыть существующий' }).click();
    const existingDialog = page.getByRole('dialog', { name: 'Открыть существующий' });
    await expect(existingDialog.getByRole('tab', { name: 'Существующий' })).toHaveAttribute('aria-selected', 'true');
    await expect(existingDialog.getByRole('textbox', { name: 'Папка проекта' })).toBeFocused();
    await existingDialog.getByRole('button', { name: 'Отмена' }).click();

    const itemA = page.locator(`[data-working-copy-id="${openedA.workingCopyId}"]`);
    async function expectH01HeaderGeometry() {
      const row = itemA.locator('.project-row-bar');
      await expect(row.locator('.project-icon-box')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(row.locator('.project-row-date')).toHaveCount(0);
      await expect(row.locator('.project-row-badges')).not.toContainText('system-helpra');
      await row.hover();
      await expect(row.locator('.project-row-actions')).toHaveCSS('opacity', '1');
      const [bounds, icon, title, edit, remove, badges, chevron] = await Promise.all([
        row.boundingBox(),
        row.locator('.project-icon-box').boundingBox(),
        row.locator('.project-row-name').boundingBox(),
        row.getByRole('button', { name: /Редактировать проект/ }).boundingBox(),
        row.getByRole('button', { name: /Убрать из списка/ }).boundingBox(),
        row.locator('.project-row-badges').boundingBox(),
        row.locator('.project-chevron').boundingBox(),
      ]);
      if (!bounds || !icon || !title || !edit || !remove || !badges || !chevron) {
        throw new Error('Missing project row controls');
      }
      // H01/H02 4-column order: [icon + title] [edit + delete] [badges] [chevron]
      expect(icon.x + icon.width).toBeLessThan(title.x);
      expect(title.x + title.width).toBeLessThanOrEqual(edit.x + 2);
      expect(edit.x + edit.width).toBeLessThanOrEqual(remove.x);
      expect(remove.x + remove.width).toBeLessThanOrEqual(badges.x);
      expect(badges.x + badges.width).toBeLessThanOrEqual(chevron.x);
      expect(chevron.x + chevron.width).toBeLessThan(bounds.x + bounds.width);
    }

    // Canonical Dark theme surface token (#1d1d1d = rgb(29, 29, 29))
    await expect(page.locator('.home-page')).toHaveCSS('background-color', 'rgb(29, 29, 29)');
    const mcp = page.locator('.home-mcp-btn');
    await expect(mcp).toHaveCSS('background-color', 'rgb(69, 69, 69)');
    await expectH01HeaderGeometry();
    await itemA.getByRole('button', { name: 'Информация о проекте: Example workspace' }).click();
    const projectInfo = page.getByRole('dialog', { name: 'Example workspace' });
    await expect(projectInfo.getByText('Холсты и макеты')).toBeVisible();
    await expect(projectInfo.locator('dt', { hasText: 'Обновлён' }).locator('+ dd time'))
      .toHaveAttribute('datetime', sourceUpdatedAt);
    await expect(projectInfo.getByText('works-portal', { exact: true })).toBeVisible();
    await expect(projectInfo).not.toContainText(dir);
    if (captureDir) await projectInfo.screenshot({ path: path.join(captureDir, 'project-info-dark-ru.png') });
    const systemSelect = projectInfo.getByRole('combobox', { name: 'Дизайн-система' });
    await systemSelect.click();
    const choices = page.getByRole('listbox');
    await expect(choices).toHaveCSS('position', 'fixed');
    await expect(choices).toHaveAttribute('data-theme', 'dark');
    await page.keyboard.press('Escape');
    await expect(projectInfo).toBeVisible();
    const setSystemRoute = '**/api/operations/design_set_project_design_system';
    await page.route(setSystemRoute, route => route.fulfill({ status: 409, json: {
      ok: false, error: { code: 'source_conflict', message: 'Concurrent project edit' },
    } }), { times: 1 });
    await systemSelect.press('ArrowDown');
    await systemSelect.press('End');
    await systemSelect.press('ArrowUp');
    await systemSelect.press('Enter');
    await expect(projectInfo.getByRole('alert')).toContainText('Concurrent project edit');
    await expect(systemSelect).toBeFocused();
    await systemSelect.press('ArrowDown');
    await systemSelect.press('End');
    await systemSelect.press('ArrowUp');
    await systemSelect.press('Enter');
    await expect(systemSelect).toContainText('Pilot Design System');
    await expect(systemSelect).toBeFocused();
    await systemSelect.press('ArrowDown');
    await systemSelect.press('Home');
    await systemSelect.press('Enter');
    await expect(systemSelect).toContainText('Helpra Design System');
    await expect(systemSelect).toBeFocused();
    await page.keyboard.press('Escape');

    // Toggle to Light theme (#e8e3da = rgb(232, 227, 218)) and back to Dark
    await page.getByRole('button', { name: 'Переключить на светлую тему' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('.home-page')).toHaveCSS('background-color', 'rgb(232, 227, 218)');
    await expect(mcp).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await chooseLanguage(page, 'English');
    await itemA.locator('.project-row-bar').hover();
    await itemA.getByRole('button', { name: 'Project information: Example workspace' }).click();
    await expect(projectInfo.getByText('Updated', { exact: true })).toBeVisible();
    await expect(projectInfo.getByText('works-portal', { exact: true })).toBeVisible();
    if (captureDir) await projectInfo.screenshot({ path: path.join(captureDir, 'project-info-light-en.png') });
    await page.keyboard.press('Escape');
    await chooseLanguage(page, 'Русский');
    await add.click();
    await actions.getByRole('menuitem', { name: 'Новый проект', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const primary = dialog.locator('button[type="submit"]');
    await expect(primary).toBeDisabled();
    const field = dialog.getByLabel('Имя проекта');
    await field.fill('Новый проект');
    await expect(primary).toBeEnabled();
    await expect(primary).toHaveCSS('background-color', 'rgb(191, 121, 88)');
    await expect(primary).toHaveCSS('color', 'rgb(255, 255, 255)');
    await field.focus();
    await expect(field).toHaveCSS('outline-color', 'rgba(147, 108, 88, 0.38)');
    await expect(field).toHaveCSS('outline-width', '1px');
    await expect(field).toHaveCSS('box-shadow', 'none');
    await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expectH01HeaderGeometry();
    await page.getByRole('button', { name: 'Переключить на тёмную тему' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // EN/RU language toggle switches Home UI live
    await chooseLanguage(page, 'English');
    await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Register existing' })).toBeVisible();
    await page.keyboard.press('Escape');
    const row = await itemA.locator('.project-row-bar').boundingBox();
    if (!row) throw new Error('Missing project row');
    await page.mouse.click(row.x + row.width / 2, row.y + row.height / 2);
    await expect(page.locator('article.artboard.active')).toBeVisible();
    await page.locator('.project-menu-toggle').click();
    const allProjects = page.locator('.project-menu').getByRole('button', { name: 'All projects', exact: true });
    await expect(allProjects.locator('svg')).toHaveCount(1);
    await allProjects.click();
    await chooseLanguage(page, 'Русский');
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();

    // Expand the project and use the linked system's own context menu.
    await expect(itemA).toContainText('1 на одобрении');
    await expect(itemA).not.toContainText('system-helpra');
    await expect(itemA.locator('.project-row-badges .badge').first()).toHaveCSS('border-radius', '999px');
    await itemA.locator('.project-row-trigger').click();
    await expect(itemA.locator('.project-expanded-body')).toBeVisible();
    await expect(itemA.locator('.project-canvas-row').first()).toBeVisible();

    const dsRow = itemA.locator('.project-linked-system');
    const dsChangeBtn = dsRow.getByRole('button', { name: 'Изменить', exact: true });
    await expect(dsChangeBtn).toBeVisible();
    await expect(dsRow.getByRole('button', { name: 'Открыть', exact: true })).toHaveCount(0);
    const dsMain = dsRow.getByRole('button', { name: /Helpra Design System/ });
    await dsMain.click({ button: 'right' });
    const dsMenu = page.getByRole('menu');
    await expect(dsMenu.getByRole('menuitem', { name: 'Открыть', exact: true })).toBeEnabled();
    await expect(dsMenu.getByRole('menuitem', { name: 'О проекте', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    const [dsRowBox, changeBox] = await Promise.all([
      dsRow.boundingBox(),
      dsChangeBtn.boundingBox(),
    ]);
    if (!dsRowBox || !changeBox) throw new Error('Missing linked design system controls');
    expect(changeBox.y).toBeGreaterThanOrEqual(dsRowBox.y);
    expect(changeBox.y + changeBox.height).toBeLessThanOrEqual(dsRowBox.y + dsRowBox.height + 1);

    // Open canvas from accordion -> enters canvas -> return to Home -> Recents appears!
    await itemA.locator('.project-canvas-main').first().click();
    await expect(page.locator('article.artboard.active')).toBeVisible();
    await page.locator('.project-menu-toggle').click();
    const allProjectsRu = page.locator('.project-menu').getByRole('button', { name: 'Все проекты', exact: true });
    await expect(allProjectsRu.locator('svg')).toHaveCount(1);
    await allProjectsRu.click();
    await expect(page.locator('.home-recents')).toBeVisible();
    await expect(page.locator('.recent-card')).toHaveCount(1);

    // Touch Business canvas too so Recents includes Works (dark), Business (light), and DS (light)
    const itemBForRecent = page.locator(`[data-working-copy-id="${openedB.workingCopyId}"]`);
    await itemBForRecent.locator('.project-row-trigger').click();
    await itemBForRecent.locator('.project-canvas-main').first().click();
    await expect(page.locator('article.artboard.active')).toBeVisible();
    await page.locator('.project-menu-toggle').click();
    await page.locator('.project-menu').getByRole('button', { name: 'Все проекты', exact: true }).click();

    // Edit project name & description via modal
    await itemA.locator('.project-row-bar').hover();
    await itemA.getByRole('button', { name: /Редактировать проект/ }).click();
    await page.getByLabel('Название проекта').fill('Example workspace v2');
    await page.getByRole('button', { name: 'Сохранить' }).click();
    await expect(itemA).toContainText('Example workspace v2');

    // Open Design Systems tab -> open Open Design System screen (artboard-hd-ds-shell-dark)
    await page.getByRole('tab', { name: /Дизайн-системы/ }).click();
    const systemRow = page.locator('.ds-catalog-row').filter({ hasText: 'Helpra Design System' });
    await systemRow.getByRole('button', { name: 'Переименовать дизайн-систему: Helpra Design System' }).click();
    const rename = page.getByRole('textbox', { name: 'Название дизайн-системы' });
    await rename.fill('Helpra DS');
    const competingRename = await service.operations.execute('design_update_design_system', {
      systemId: 'system-helpra', expectedName: 'Helpra Design System', name: 'Other edit',
    }, human);
    expect(competingRename.ok).toBe(true);
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Имя дизайн-системы изменилось');
    await expect(page.getByRole('alert')).toContainText('Other edit');
    await expect(rename).toHaveValue('Helpra DS');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(systemRow).toHaveCount(0);
    await chooseLanguage(page, 'English');
    await page.getByRole('button', { name: 'Rename design system: Helpra DS' }).click();
    const renameEn = page.getByRole('textbox', { name: 'Design system name' });
    await renameEn.fill('Helpra Design System');
    expect((await service.operations.execute('design_update_design_system', {
      systemId: 'system-helpra', expectedName: 'Helpra DS', name: 'Renamed elsewhere',
    }, human)).ok).toBe(true);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('The design system was renamed');
    await expect(renameEn).toHaveValue('Helpra Design System');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Rename design system' })).toHaveCount(0);
    await chooseLanguage(page, 'Русский');
    await page.locator('.ds-catalog-main').filter({ hasText: 'Helpra Design System' }).click();
    await expect(page.locator('#system-trigger')).toContainText('Helpra Design System');
    await expect(page.locator('#ds-nav [data-section-target]')).toHaveCount(12);
    await page.getByRole('button', { name: 'На главный экран' }).click();
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();

    // Verify canonical H01/H02 Recents scenes & fixed palettes across both Dark and Light shell themes
    async function expectCanonicalRecentPalettes() {
      const dsThumb = page.locator('.recent-thumb-ds');
      await expect(dsThumb).toHaveAttribute('data-theme', 'light');
      await expect(dsThumb).toHaveCSS('background-color', 'rgb(239, 211, 189)');
      await expect(dsThumb.locator('.specimen-sheet')).toHaveCSS('background-color', 'rgb(247, 245, 241)');
      await expect(dsThumb.locator('.specimen-swatches i').nth(1)).toHaveCSS('background-color', 'rgb(29, 29, 29)');

      const worksThumb = page.locator('.recent-thumb-canvas[data-scene="works"]');
      await expect(worksThumb).toHaveCount(1);
      await expect(worksThumb).toHaveAttribute('data-theme', 'dark');
      await expect(worksThumb.locator('svg > rect').first()).toHaveCSS('fill', 'rgb(54, 54, 54)');

      const businessThumb = page.locator('.recent-thumb-canvas[data-scene="business"]');
      await expect(businessThumb).toHaveCount(1);
      await expect(businessThumb).toHaveAttribute('data-theme', 'light');
      await expect(businessThumb.locator('svg > rect').first()).toHaveCSS('fill', 'rgb(218, 211, 199)');
    }
    await expectCanonicalRecentPalettes();
    for (const card of await page.locator('.recent-card').all()) {
      const [outer, thumb] = await Promise.all([card.boundingBox(), card.locator('.recent-thumb').boundingBox()]);
      if (!outer || !thumb) throw new Error('Missing Recent preview');
      expect(thumb.x).toBeCloseTo(outer.x, 0);
      expect(thumb.y).toBeCloseTo(outer.y, 0);
      expect(thumb.width).toBeCloseTo(outer.width, 0);
    }

    // Capture Wave 2 Home screenshots in Dark & Light if requested
    if (captureDir) {
      await itemA.locator('.project-row-trigger').click();
      await expect(itemA.locator('.project-expanded-body')).toBeVisible();
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: path.join(captureDir, 'cleanup-wave2-home-dark.png'),
        fullPage: true,
        animations: 'disabled',
      });
    }
    await page.getByRole('button', { name: 'Переключить на светлую тему' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect.poll(async () =>
      page.locator('.recent-card').first().evaluate((el) => getComputedStyle(el).backgroundColor),
    ).toBe('rgb(237, 234, 229)');
    await expectCanonicalRecentPalettes();
    if (captureDir) {
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: path.join(captureDir, 'cleanup-wave2-home-light.png'),
        fullPage: true,
        animations: 'disabled',
      });
    }
    await page.getByRole('button', { name: 'Переключить на тёмную тему' }).click();

    // Fail-closed remove project B: removed from list, files on disk remain 100% intact
    const itemB = page.locator(`[data-working-copy-id="${openedB.workingCopyId}"]`);
    await itemB.locator('.project-row-bar').hover();
    await itemB.getByRole('button', { name: /Убрать из списка/ }).click();
    await expect(page.getByText(/Файлы проекта останутся на диске/)).toBeVisible();
    await page.getByRole('button', { name: 'Убрать из списка', exact: true }).click();
    await expect(itemB).toHaveCount(0);
    await access(path.join(projectB, 'design.manifest.json'));

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Home H02 regressions: touch keeps row actions visible after blur and 640px long DS ID never overflows or overlaps chevron', async ({
  browser,
}) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'helpra-home-regressions-'));
  const stateDir = path.join(dir, 'state');
  const dsRoot = path.join(dir, 'long-system');
  const projectRoot = path.join(dir, 'works-long-ds');
  const longSystemId =
    'system-helpra-enterprise-cross-platform-design-tokens-library-v2026-canonical-mirror';
  expect(longSystemId).toHaveLength(84);

  await createDemoProject(projectRoot);
  await cp(path.join(projectRoot, 'design-system'), dsRoot, { recursive: true });
  const dsSystemPath = path.join(dsRoot, 'system.json');
  const dsSystem = JSON.parse(await readFile(dsSystemPath, 'utf8')) as Record<string, unknown>;
  dsSystem.id = longSystemId;
  dsSystem.name = 'Helpra Enterprise Design System';
  await writeFile(dsSystemPath, JSON.stringify(dsSystem, null, 2) + '\n');

  const service = await createService({
    stateDir,
    controlPort: 0,
    previewPort: 0,
    loopbackAutoAuth: true,
  });

  try {
    await service.workspace.registerDesignSystem({ rootPath: dsRoot });
    const opened = await service.workspace.openProject({ rootPath: projectRoot });
    const human = { kind: 'human' as const, trustedLocal: true };
    const upd = await service.operations.execute('design_update_project', {
      workingCopyId: opened.workingCopyId,
      expectedRevision: opened.contentRevision,
      name: 'Example workspace',
    }, human);
    if (!upd.ok) throw new Error('expected update project');
    const dsSet = await service.operations.execute('design_set_project_design_system', {
      workingCopyId: opened.workingCopyId,
      expectedRevision: upd.data.contentRevision,
      designSystemId: longSystemId,
    }, human);
    if (!dsSet.ok) throw new Error('expected set long DS');

    // 1) Touch regression (hasTouch: true): expanding & tapping heading keeps edit/remove actions visible and clickable
    const touchContext = await browser.newContext({
      viewport: { width: 820, height: 900 },
      hasTouch: true,
      isMobile: true,
    });
    const touchPage = await touchContext.newPage();
    try {
      await touchPage.goto(service.controlOrigin);
      const heading = touchPage.getByRole('heading', { name: 'Ваши проекты' });
      await expect(heading).toBeVisible();
      const item = touchPage.locator(`[data-working-copy-id="${opened.workingCopyId}"]`);
      await item.locator('.project-row-trigger').tap();
      await expect(item.locator('.project-expanded-body')).toBeVisible();
      await heading.tap();

      const actions = item.locator('.project-row-actions');
      await expect(actions).toHaveCSS('opacity', '1');
      await expect(actions).not.toHaveCSS('pointer-events', 'none');
      await expect(item.getByRole('button', { name: /Редактировать проект/ })).toBeVisible();
      await expect(item.getByRole('button', { name: /Убрать из списка/ })).toBeVisible();
    } finally {
      await touchContext.close();
    }

    // The associated system's long ID remains readable in the details, with no overflow in either state.
    const narrowContext = await browser.newContext({ viewport: { width: 640, height: 900 } });
    const narrowPage = await narrowContext.newPage();
    try {
      await narrowPage.goto(service.controlOrigin);
      await expect(narrowPage.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
      const item = narrowPage.locator(`[data-working-copy-id="${opened.workingCopyId}"]`);

      const assertNoOverflowOrOverlap = async () => {
        const overflow = await narrowPage.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(overflow).toBeLessThanOrEqual(0);
        const [titleBox, chevronBox] = await Promise.all([
          item.locator('.project-row-name').boundingBox(),
          item.locator('.project-chevron').boundingBox(),
        ]);
        if (!titleBox || !chevronBox) throw new Error('Missing title or chevron at 640px');
        expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(chevronBox.x);
      };

      await assertNoOverflowOrOverlap();
      await item.locator('.project-row-trigger').click();
      await expect(item.locator('.project-expanded-body')).toBeVisible();
      await expect(item.locator('.project-linked-system')).toContainText(longSystemId);
      await assertNoOverflowOrOverlap();
    } finally {
      await narrowContext.close();
    }

    // 3) Renaming canonical Business project & canvas preserves light Business recent thumbnail
    const businessDir = path.join(dir, 'canonical-business');
    await createDemoProject(businessDir);
    const bizManifestPath = path.join(businessDir, 'design.manifest.json');
    const bizManifest = JSON.parse(await readFile(bizManifestPath, 'utf8')) as {
      projectId: string;
      canvases: string[];
    };
    bizManifest.projectId = 'project-example-business';
    await writeFile(bizManifestPath, JSON.stringify(bizManifest, null, 2) + '\n');
    const firstCanvasRel = bizManifest.canvases[0];
    if (!firstCanvasRel) throw new Error('Expected demo canvas path');
    const firstCanvasPath = path.join(businessDir, firstCanvasRel);
    const firstCanvasJson = JSON.parse(await readFile(firstCanvasPath, 'utf8')) as {
      id: string;
      pagePaths: string[];
    };
    const canonicalBusinessCanvasId = 'canvas-business-dashboard';
    firstCanvasJson.id = canonicalBusinessCanvasId;
    await writeFile(firstCanvasPath, JSON.stringify(firstCanvasJson, null, 2) + '\n');
    for (const pageRel of firstCanvasJson.pagePaths) {
      const pagePath = path.join(businessDir, pageRel);
      const pageJson = JSON.parse(await readFile(pagePath, 'utf8')) as { canvasId: string };
      pageJson.canvasId = canonicalBusinessCanvasId;
      await writeFile(pagePath, JSON.stringify(pageJson, null, 2) + '\n');
    }

    const openedBiz = await service.workspace.openProject({ rootPath: businessDir });
    const renameBizProject = await service.operations.execute('design_update_project', {
      workingCopyId: openedBiz.workingCopyId,
      expectedRevision: openedBiz.contentRevision,
      name: 'Sales Workspace',
    }, human);
    if (!renameBizProject.ok) throw new Error('expected business rename');
    const renameBizCanvas = await service.operations.execute('design_mutate_topology', {
      workingCopyId: openedBiz.workingCopyId,
      operationId: 'rename-canonical-business-canvas',
      expectedRevision: renameBizProject.data.contentRevision,
      kind: 'rename',
      entity: 'canvas',
      id: canonicalBusinessCanvasId,
      value: { name: 'Dashboard' },
    }, human);
    if (!renameBizCanvas.ok) throw new Error('expected canvas rename');
    await service.workspace.touchRecent({
      kind: 'canvas',
      workingCopyId: openedBiz.workingCopyId,
      canvasId: canonicalBusinessCanvasId,
    });

    const renameContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const renamePage = await renameContext.newPage();
    try {
      await renamePage.goto(service.controlOrigin);
      const renamedCard = renamePage.locator('.recent-card').filter({ hasText: 'Sales Workspace' });
      await expect(renamedCard).toBeVisible();
      await expect(renamedCard).toContainText('Dashboard');
      const thumb = renamedCard.locator('.recent-thumb-canvas');
      await expect(thumb).toHaveAttribute('data-scene', 'business');
      await expect(thumb).toHaveAttribute('data-theme', 'light');
      await expect(thumb.locator('svg > rect').first()).toHaveCSS('fill', 'rgb(218, 211, 199)');
    } finally {
      await renameContext.close();
    }
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});
