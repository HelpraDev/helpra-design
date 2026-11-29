import { test, expect } from './fixture.js';

test('saving project metadata closes the edit dialog without a context read or full catalog refresh', async ({ page, design }) => {
  await page.goto(design.controlOrigin);
  const project = page.locator(`[data-working-copy-id="${design.workingCopyId}"]`);
  await expect(project).toBeVisible();
  const observed: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('design_get_context') || path.endsWith('design_list_projects')) observed.push(path);
  });
  const edit = project.getByRole('button', { name: /Редактировать проект/ });
  await project.hover();
  await edit.click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByLabel('Название проекта');
  await name.fill('Example Catalog');
  const description = dialog.locator('textarea');
  await description.fill('Краткое описание');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await expect(name).toHaveCSS('font-weight', '450');
    await expect(description).toHaveCSS('font-weight', '450');
    expect(await description.evaluate(el => getComputedStyle(el, '::placeholder').fontWeight)).toBe('400');
    if (process.env.HELPRA_FORM_CAPTURE_DIR) await dialog.screenshot({ path: `${process.env.HELPRA_FORM_CAPTURE_DIR}/project-form-${theme}.png` });
  }
  let reject = true;
  await page.route('**/api/operations/design_edit_project_metadata', route => reject
    ? route.fulfill({ status: 409, json: { ok: false, error: { code: 'source_conflict', message: 'Name edit fixture failure' } } })
    : route.continue());
  const save = dialog.getByRole('button', { name: 'Сохранить' });
  await save.click();
  await expect(dialog.getByText('Name edit fixture failure')).toBeVisible();
  await expect(save).toBeEnabled();
  reject = false;
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(project).toContainText('Example Catalog');
  expect(observed).toEqual([]);
  await page.reload();
  await expect(project).toContainText('Example Catalog');
  await expect(project.locator('.project-row-trigger')).toHaveAttribute('data-tooltip', 'Краткое описание');
});
