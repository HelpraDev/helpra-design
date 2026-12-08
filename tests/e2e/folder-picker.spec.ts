import { directoryPickerPath } from '../../src/contracts/local-directory-picker.js';
import { expect, test } from './fixture.js';

test('existing project requires a path and the local chooser fills it without changing it on cancel', async ({ page, design }) => {
  await page.goto(design.controlOrigin);
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Открыть существующий', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const path = dialog.getByRole('textbox', { name: 'Папка проекта' });
  await expect(dialog.locator('form')).toHaveJSProperty('noValidate', true);
  await dialog.getByRole('button', { name: 'Открыть', exact: true }).click();
  await expect(dialog.getByText('Укажите путь к папке.')).toBeVisible();

  let canceled = false;
  await page.route(`**${directoryPickerPath}`, async route => {
    await route.fulfill({ json: { ok: true, data: canceled ? { canceled: true } : { canceled: false, path: design.projectRoot } } });
  });
  const choose = dialog.getByRole('button', { name: 'Выбрать папку' });
  await choose.click();
  await expect(path).toHaveValue(design.projectRoot);
  canceled = true;
  const result = page.waitForResponse(`**${directoryPickerPath}`);
  await choose.click();
  await result;
  await expect(path).toHaveValue(design.projectRoot);
  await dialog.getByRole('button', { name: 'Открыть', exact: true }).click();
  await expect(page.locator('.project-switch strong')).toHaveText('Helpra Studio');
});
