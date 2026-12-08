import { expect, test } from '@playwright/test';
import { boardPositions, boards, dragGroup, openGroupMenu, selectedBoards, selectPage, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';

for (const [theme, language] of [['light', 'en'], ['dark', 'ru']] as const) {
  test(`sandbox groups remain editable in ${theme}/${language} without agent or HTTP operations`, async ({ page }) => {
    const api: string[] = [];
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) api.push(request.url()); });
    await setCanvasPreferences(page, theme, language);
    await page.goto('/');
    await page.getByRole('button', { name: language === 'en' ? 'Explore demo' : 'Перейти к демо' }).click();
    await expect(boards(page).first()).toBeVisible();
    const count = await boards(page).count();
    expect(count).toBeGreaterThan(1);
    await selectPage(page, count);
    const group = await openGroupMenu(page);
    await expect(group.getByText(/Send to agent|Отправить агенту/)).toHaveCount(0);
    await page.keyboard.press('Escape');
    const original = await boardPositions(boards(page));
    await dragGroup(page, 44, 58);
    await expect.poll(() => boardPositions(boards(page))).not.toEqual(original);
    await page.keyboard.press('Control+z');
    await expect.poll(() => boardPositions(boards(page))).toEqual(original);
    await selectPage(page, count);
    await page.keyboard.press('Control+d');
    await expect(page.getByTestId('ghost-placement-catcher')).toBeVisible();
    await page.mouse.click(500, 450, { button: 'right' });
    await expect(page.getByTestId('ghost-placement-catcher')).toBeHidden();
    await page.keyboard.press('Control+c');
    await page.keyboard.press('Control+v');
    await expect(boards(page)).toHaveCount(2 * count);
    await expect(selectedBoards(page)).toHaveCount(count);
    await page.keyboard.press('Delete');
    await expect(boards(page)).toHaveCount(count);
    await page.reload();
    await expect(boards(page)).toHaveCount(count);
    await page.keyboard.press('Control+z');
    await expect(boards(page)).toHaveCount(2 * count);
    await page.keyboard.press('Control+y');
    await expect(boards(page)).toHaveCount(count);
    expect(api).toEqual([]);
  });
}
