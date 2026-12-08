import type { Locator } from '@playwright/test';

export async function reviewAction(panel: Locator, name: string, language = 'en') {
  const label = language === 'ru' ? 'Действия ревью' : 'Review actions';
  await panel.getByRole('button', { name: label, exact: true }).click();
  await panel.page().getByRole('menu', { name: label, exact: true }).locator('[role^=menuitem]').getByText(name, { exact: true }).click();
}
