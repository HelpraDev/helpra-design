import { test, expect } from './fixture.js';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { manifestSchema } from '../../src/contracts/project.js';
import { expectCanvasBreadcrumbNavigation } from '../ui/canvas-breadcrumb.js';
import { switchKeyboardLayout } from '../ui/keyboard-layout.js';

test('a new project keeps its name and starts with only Canvas 1', async ({ page, design }) => {
  await page.goto(design.controlOrigin);
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Новый проект', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Имя проекта', { exact: true }).fill('Test');
  const folder = dialog.getByLabel('Папка на устройстве', { exact: true });
  await expect(folder).toHaveValue('');
  await expect(folder).not.toHaveAttribute('required');
  await expect(folder).toHaveAttribute('placeholder', /projects/);
  await dialog.getByRole('button', { name: 'Создать проект' }).click();
  await expect(page.locator('.project-switch strong')).toHaveText('Test');
  const projects = join(design.stateDir, 'projects');
  const [managedFolder] = await readdir(projects).then(entries => entries.filter(entry => entry.startsWith('test-')));
  if (!managedFolder) throw new Error('Missing managed project folder');
  const saved = manifestSchema.parse(JSON.parse(await readFile(join(projects, managedFolder, 'design.manifest.json'), 'utf8')));
  expect(saved.name).toBe('Test');
  const breadcrumb = page.getByTestId('canvas-breadcrumb');
  await expect(breadcrumb).toContainText('Canvas 1');
  await breadcrumb.locator('.canvas-breadcrumb-trigger').click();
  const nav = page.getByTestId('canvas-nav-panel');
  const switcher = nav.getByRole('button', { name: 'Холсты', exact: true });
  await expect(switcher).toHaveText('Canvas 1');
  await switcher.click();
  const choices = nav.locator('.canvas-switch-menu .canvas-nav-select');
  await expect(choices).toHaveText(['Canvas 1']);
  await expect(choices).toHaveAttribute('aria-current', 'true');
  await expect(nav.locator('.canvas-switch-menu hr')).toHaveCount(0);
  await choices.click();
  await nav.getByRole('button', { name: 'Действия со страницей Page 1' }).click();
  await expect(page.getByRole('menu', { name: 'Page 1', exact: true }).getByRole('menuitem', { name: 'Удалить' })).toBeDisabled();
  await page.reload();
  await expect(page.locator('.project-switch strong')).toHaveText('Test');
  await page.getByRole('button', { name: 'Все проекты', exact: true }).click();
  const project = page.getByRole('button', { name: 'Список холстов проекта: Test', exact: true });
  await expect(project).toBeVisible();
  await project.click();
  const canvas = page.locator('.project-canvas-row').filter({ hasText: 'Canvas 1' });
  await canvas.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Открыть' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Удалить' })).toHaveCount(0);
});

test('a previously registered empty project opens on a recovered editable page', async ({ page, design }) => {
  const filename = design.projectRoot + '/design.manifest.json';
  const manifest = manifestSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
  await writeFile(filename, JSON.stringify({ ...manifest, canvases: [] }));
  await page.goto(design.controlOrigin + '/?workingCopyId=' + design.workingCopyId);
  const breadcrumb = page.getByTestId('canvas-breadcrumb');
  await expect(breadcrumb).toContainText('Canvas 1');
  await expect(breadcrumb).toContainText('Page 1');
  await expect(page.getByTestId('tool-add-artboard')).toBeEnabled();
  await page.reload();
  await expect(breadcrumb).toContainText('Page 1');
  const saved = manifestSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
  expect(saved.canvases).toHaveLength(1);
});

test('renames projects and canvases in place without reloading the scene', async ({ page, design }, info) => {
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  await page.goto(design.controlOrigin + '/?workingCopyId=' + design.workingCopyId + '&artboardId=artboard-landing-desktop');
  const header = page.locator('.app-header');
  const menu = header.getByRole('button', { name: 'Project menu', exact: true });
  const breadcrumb = page.getByTestId('canvas-breadcrumb');
  const frame = page.locator('article[data-artboard-id="artboard-landing-desktop"] iframe');
  await expect(frame).toHaveAttribute('src', /render/);

  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await expect(menu).toHaveCSS('border-left-width', '0px');
    await header.screenshot({ path: info.outputPath(`split-header-${theme}.png`) });
  }
  await menu.click();
  await expect(header.locator('.project-menu').getByRole('button', { name: 'All projects' })).toBeVisible();
  await page.keyboard.press('Escape');

  const camera = page.locator('.canvas-space');
  const beforeCamera = await camera.getAttribute('style');
  const beforePreview = await frame.getAttribute('src');
  const requests: string[] = [];
  page.on('request', request => requests.push(new URL(request.url()).pathname));

  const projectName = header.getByRole('textbox', { name: 'Project name' });
  const title = header.locator('.project-name-button');
  await title.hover();
  await expect(page.getByRole('tooltip')).toHaveText('Rename project');
  await title.click();
  await expect(projectName).toBeFocused();
  expect(await projectName.evaluate(input => input instanceof HTMLInputElement &&
    input.selectionStart === 0 && input.selectionEnd === input.value.length)).toBe(true);
  await projectName.fill('Discard me');
  await projectName.press('Escape');
  await expect(title).toHaveText('Helpra Studio');
  await title.click();
  await projectName.press('Delete');
  await projectName.press('Control+z');
  await projectName.pressSequentially('mvh');
  await expect(projectName).toBeFocused();
  await projectName.fill('Renamed studio');
  await switchKeyboardLayout(projectName);
  await expect(projectName).toHaveValue('Renamed studio');
  await projectName.press('Enter');
  await expect(title).toHaveText('Renamed studio');
  await title.click();
  await projectName.fill('   ');
  await projectName.press('Tab');
  await expect(title).toHaveText('Renamed studio');

  await breadcrumb.locator('.canvas-breadcrumb-trigger').click();
  const nav = page.getByTestId('canvas-nav-panel');
  const switcher = nav.getByRole('button', { name: 'Canvases', exact: true });
  await switcher.click();
  const canvasMenu = nav.locator('.canvas-switch-menu');
  const inactive = canvasMenu.getByRole('button', { name: 'Client app', exact: true });
  await inactive.hover();
  await inactive.locator('..').getByRole('button', { name: 'Rename canvas', exact: true }).click();
  const canvasName = canvasMenu.getByRole('textbox', { name: 'Canvas name' });
  await canvasName.fill('Client workspace');
  await canvasName.press('Enter');
  await expect(canvasMenu.getByRole('button', { name: 'Client workspace', exact: true })).toBeVisible();

  await canvasMenu.getByRole('button', { name: 'Landing', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename canvas', exact: true }).click();
  await canvasName.fill('Landing v2');
  await canvasName.press('Tab');
  await expect(breadcrumb).toContainText('Landing v2');
  await expect(switcher).toHaveText('Landing v2');
  await expect(camera).toHaveAttribute('style', beforeCamera ?? '');
  await expect(frame).toHaveAttribute('src', beforePreview ?? '');
  expect(requests.some(path => /design_get_context|design_render|design_delete_artboard/.test(path))).toBe(false);

  await page.reload();
  await expect(title).toHaveText('Renamed studio');
  await expect(breadcrumb).toContainText('Landing v2');
  await menu.click();
  await expect(header.locator('.project-menu').getByText('Client workspace', { exact: true })).toBeVisible();
});

test('uses the whole canvas breadcrumb to toggle navigation locally', async ({ page, design }) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await expectCanvasBreadcrumbNavigation(page);
});
