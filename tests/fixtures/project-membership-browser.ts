import { expect, type Page } from '@playwright/test';
import { signIn } from './external-account-browser.js';
import type { ExternalEditorFixture } from './external-editor.js';
import { admin } from './external-network.js';

export async function openProjectMemberPicker(fixture: ExternalEditorFixture, page: Page, language: 'en' | 'ru', count: number) {
  const russian = language === 'ru';
  const addLabel = russian ? 'Добавить' : 'Add';
  await signIn(page, fixture.controlOrigin, admin.email, admin.password, language);
  const homeCount = page.locator(`[data-working-copy-id="${fixture.b.workingCopyId}"] .project-member-count`);
  await expect(homeCount).toHaveText(String(count));
  await homeCount.click();
  const section = page.locator('.account-list-item').filter({ has: page.getByRole('button', { name: 'project-beta', exact: true }) });
  if (count === 0) await expect(section.getByText(russian ? 'Доступен только админам' : 'Admins only', { exact: true })).toBeVisible();
  await section.getByRole('button', { name: addLabel, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: russian ? 'Добавить сотрудника' : 'Add a member' });
  return {
    section, dialog, homeCount,
    add: dialog.getByRole('button', { name: addLabel, exact: true }),
    search: dialog.getByRole('searchbox'),
    cancel: dialog.getByRole('button', { name: russian ? 'Отмена' : 'Cancel', exact: true }),
    conflict: dialog.getByRole('alert').filter({ hasText: russian ? 'Данные уже изменились.' : 'The data changed.' }),
  };
}
