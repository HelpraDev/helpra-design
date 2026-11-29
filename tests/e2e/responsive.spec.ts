import { test, expect } from './fixture.js';
import { saveEvidence } from './evidence.js';

for (const width of [390, 900]) {
  test(`required actions keep accessible names and token values remain readable at ${width}px`, async ({ design, page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
    await page.getByLabel('Ключ доступа', { exact: true }).fill(design.token);
    await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Экспорт', exact: true })).toBeVisible();
    const openAction = async (name: string): Promise<void> => {
      await page.locator('.project-menu-toggle').click();
      await page.getByRole('button', { name, exact: true }).click();
    };
    await openAction('Импорт');
    const imported = page.getByRole('dialog', { name: 'Импортировать макет', exact: true });
    await expect(imported).toBeVisible();
    await imported.getByRole('button', { name: 'Закрыть окно', exact: true }).click();
    await openAction('Проверить');
    const validation = page.getByRole('dialog', { name: 'Проверить проект', exact: true });
    await expect(validation).toBeVisible();
    await validation.getByRole('button', { name: 'Закрыть окно', exact: true }).click();
    await page.getByRole('button', { name: 'Экспорт', exact: true }).click();
    const exported = page.getByRole('dialog', { name: 'Экспорт проекта', exact: true });
    await expect(exported).toBeVisible();
    await exported.getByRole('button', { name: 'Закрыть окно', exact: true }).click();
    await openAction('Дизайн-система');
    for (const query of ['foundation.color.light.accent', 'semantic.color.primary', 'foundation.space.md']) {
      await page.getByRole('textbox', { name: 'Найти токен', exact: true }).fill(query);
      const value = page.locator('.token-table tbody tr').first().locator('.token-value code');
      await expect(value).toBeVisible();
      const bounds = await value.boundingBox();
      if (!bounds) throw new Error('Token value has no visible bounds');
      expect(bounds.height, `${query} is not a vertical text column`).toBeLessThan(80);
    }
    await page.getByRole('textbox', { name: 'Найти токен', exact: true }).fill('');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await saveEvidence(testInfo, `system-${width}.png`, await page.screenshot(), { viewport: { width, height: 1000 }, actionsOpened: ['import', 'validate', 'export'], tokenQueries: ['foundation.color.light.accent', 'semantic.color.primary', 'foundation.space.md'] });
  });
}
