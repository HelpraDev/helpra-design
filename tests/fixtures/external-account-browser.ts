import { expect, type Locator, type Page } from '@playwright/test';

export async function openModalListbox(dialog: Locator, name: string) {
  const combobox = dialog.getByRole('combobox', { name, exact: true });
  await combobox.click();
  const id = await combobox.getAttribute('aria-controls');
  const owner = await dialog.getAttribute('data-modal-id');
  if (!id || !owner) throw new Error(`Missing listbox ownership for ${name}`);
  const listbox = dialog.page().getByRole('listbox').and(dialog.page().locator(`[id=${JSON.stringify(id)}]`));
  await expect(listbox).toHaveAttribute('data-modal-portal', owner);
  await expect(listbox).toHaveCSS('position', 'fixed');
  return listbox;
}

export async function signIn(page: Page, origin: string, email: string, password: string, language: 'ru' | 'en' = 'en') {
  await page.goto(origin + '/login');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel(language === 'ru' ? 'Пароль' : 'Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: language === 'ru' ? 'Войти' : 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(origin + '/');
}

export async function verifyAccountUi(page: Page, width: number, theme: 'light' | 'dark') {
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(page.locator('select, [title]:not([title=""])')).toHaveCount(0);
  expect(page.viewportSize()?.width).toBe(width);
  const overflow = await page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - Math.round(root.getBoundingClientRect().width);
  });
  expect(overflow).toBe(0);
  expect(await page.evaluate(() => {
    const element = document.documentElement;
    return [getComputedStyle(element, '::-webkit-scrollbar-button').display,
      getComputedStyle(element, '::-webkit-scrollbar-track').backgroundColor];
  })).toEqual(['none', 'rgba(0, 0, 0, 0)']);
}

export async function verifySettingsContentColumn(page: Page) {
  const content = page.locator('.account-content');
  await expect.poll(() => content.boundingBox()).toMatchObject({ x: 356, width: 728 });
}

export async function verifyCompactAccountControl(control: Locator) {
  await expect(control).toBeVisible();
  await expect(control).toHaveCSS('height', '32px');
  await expect(control).toHaveCSS('font-size', '13px');
}

export async function verifyCandidateRow(radio: Locator) {
  const row = radio.locator('..');
  const portrait = row.locator('.account-avatar');
  await expect(radio).toHaveCSS('width', '16px');
  await expect(radio).toHaveCSS('height', '16px');
  await expect(portrait).toHaveCSS('width', '32px');
  await expect(portrait).toHaveCSS('height', '32px');
  // Read all bounds in the same frame during the dialog's opening transition.
  const { control, avatar, name, email } = await row.evaluate(element => {
    function bounds(selector: string) {
      const rect = element.querySelector(selector)?.getBoundingClientRect();
      if (!rect?.width || !rect.height) throw new Error(`Expected ${selector} to be visible in the candidate row`);
      const { x, y, width, height } = rect;
      return { x, y, width, height };
    }
    return {
      control: bounds('input[type="radio"]'),
      avatar: bounds('.account-avatar'),
      name: bounds('strong'),
      email: bounds('small'),
    };
  });
  expect(avatar.x).toBeGreaterThanOrEqual(control.x + control.width);
  expect(avatar.y + avatar.height / 2).toBeCloseTo(control.y + control.height / 2, 0);
  expect(name.x).toBeGreaterThanOrEqual(avatar.x + avatar.width);
  expect(email.x).toBeCloseTo(name.x, 0);
  expect(email.y).toBeGreaterThanOrEqual(name.y + name.height);
}

export function w4Capture(page: Page, name: string) {
  return page.screenshot({ path: `test-results/external-w4/${name}.png`, animations: 'disabled' });
}
