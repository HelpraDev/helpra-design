import { expect, type Locator, type Page } from '@playwright/test';

export const boards = (page: Page) => page.locator('article[data-artboard-id]');
export const selectedBoards = (page: Page) => page.locator('article[data-multiselect-member]');
export const board = (page: Page, id: string) => page.locator(`article[data-artboard-id="${id}"]`);

export async function setCanvasPreferences(page: Page, theme: 'dark' | 'light', language: 'ru' | 'en') {
  await page.addInitScript(({ theme, language }) => {
    localStorage.setItem('helpra-design-ui-theme', theme);
    localStorage.setItem('helpra.ui.language', language);
  }, { theme, language });
}

export async function boardPositions(frames: Locator) {
  return frames.evaluateAll(elements => elements.map(element => {
    const frame = element as HTMLElement;
    return ['--artboard-x', '--artboard-y'].map(axis => Number.parseFloat(frame.style.getPropertyValue(axis)));
  }));
}

export async function selectPage(page: Page, count: number) {
  await page.locator('.workspace').focus();
  await page.keyboard.press('Control+a');
  await expect(selectedBoards(page)).toHaveCount(count);
}

export async function openGroupMenu(page: Page, frame = selectedBoards(page).first()) {
  await frame.locator('.frame-title').click({ button: 'right' });
  const menu = page.locator('.context-menu-artboard-group').filter({ visible: true });
  await expect(menu).toBeVisible();
  return menu;
}

export async function dragGroup(page: Page, dx: number, dy: number) {
  const title = await selectedBoards(page).first().locator('.frame-title').boundingBox();
  if (!title) throw new Error('The selected frame has no title hitbox.');
  const [x, y] = [title.x + 8, title.y + title.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await page.mouse.up();
}
