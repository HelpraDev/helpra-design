import { expect, test, type Browser } from '@playwright/test';
import { signIn, verifyAccountUi, verifySettingsContentColumn, w4Capture } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalMailFixture } from '../fixtures/external-mail.js';
import { admin } from '../fixtures/external-network.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

let fixture: ExternalEditorFixture;
let browser: Browser;
const retryEmail = 'retry-invite@example.test';
const mail = externalMailFixture(message => message.recipient === retryEmail && message.attempt === 1 ? 'failed' : 'sent');
test.beforeAll(async () => {
  fixture = await externalEditorFixture({ tls: true, mailSender: mail.sender });
  browser = await fixture.launchBrowser();
});
test.afterAll(async () => { try { await browser?.close(); } finally { await fixture?.close(); } });

for (const theme of ['dark', 'light'] as const) {
  test(`A07 in ${theme} stays in two columns and shows active copper only when the name changes`, async () => {
    const context = await browser.newContext({ colorScheme: theme, locale: 'ru-RU', viewport: { width: 1440, height: 1000 } });
    try {
      const page = await context.newPage();
      await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'ru');
      await page.goto(fixture.controlOrigin + '/settings/profile');
      const save = page.getByRole('button', { name: 'Сохранить', exact: true });
      await expect(save).toBeDisabled();
      await expect(page.getByLabel('Email', { exact: true })).toHaveAttribute('readonly', '');
      await expect(page.getByLabel('Имя', { exact: true })).toHaveCSS('font-weight', '450');
      await verifyAccountUi(page, 1440, theme);
      await verifySettingsContentColumn(page);
      await expect(page.locator('aside')).toHaveCount(0);
      await page.locator('.account-topbar .external-account-trigger').click();
      await expectCompactPopup(page.locator('.account-topbar .external-account-popover'), theme);
      await page.keyboard.press('Escape');
      await w4Capture(page, `A07-${theme}`);
      await page.getByLabel('Имя', { exact: true }).fill('Админ 🔒');
      await expect(save).toBeEnabled();
      await expect(save).toHaveCSS('color', 'rgb(255, 255, 255)');
      await page.getByLabel('Имя', { exact: true }).fill(admin.name);
      await expect(save).toBeDisabled();
      await page.setViewportSize({ width: 390, height: 844 });
      await verifyAccountUi(page, 390, theme);
      await page.getByRole('button', { name: 'Сменить пароль', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByLabel('Текущий пароль', { exact: true })).toBeFocused();
      await expectCompactPopup(page.getByRole('dialog'), theme, 'modal');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    } finally { await context.close(); }
  });
  test(`Settings scrolls only its reader with the canonical header in ${theme}`, async () => {
    const context = await browser.newContext({ colorScheme: theme, locale: 'ru-RU' });
    try {
      const page = await context.newPage();
      await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'ru');
      await page.goto(fixture.controlOrigin + '/settings/profile');

      const header = page.locator('.account-topbar');
      const reader = page.locator('.account-main');
      const nav = page.locator('.account-nav');
      const hairline = () => header.evaluate(element => getComputedStyle(element, '::after').opacity);
      await expect(header).toHaveCSS('background-color', theme === 'dark' ? 'rgb(29, 29, 29)' : 'rgb(232, 227, 218)');
      await expect(header).toHaveCSS('box-shadow', 'none');
      await expect(header.locator('.external-account-trigger')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(header.locator('.account-sign-out')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await page.setViewportSize({ width: 1000, height: 300 });
      await reader.evaluate(element => { element.scrollTop = 0; });
      await expect.poll(hairline).toBe('0');
      await expect(reader).toHaveCSS('mask-image', 'none');
      await expect(reader).toHaveCSS('scrollbar-gutter', 'stable both-edges');
      const sidebar = await nav.boundingBox();
      expect(sidebar).not.toBeNull();
      expect((await reader.boundingBox())?.height).toBeGreaterThan(72);
      await reader.hover();
      await page.mouse.wheel(0, 180);
      await expect.poll(() => reader.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      await expect(reader).toHaveCSS('mask-image', /18px.*linear-gradient/);
      await expect.poll(hairline).toBe('1');
      expect(await nav.boundingBox()).toEqual(sidebar);

      await page.setViewportSize({ width: 1000, height: 660 });
      await page.goto(fixture.controlOrigin + '/settings/people');
      const role = page.locator('.account-role-select').getByRole('combobox').first();
      const chevron = role.locator('..').locator('.helpra-select__icon');
      const copper = theme === 'dark' ? 'rgb(211, 109, 87)' : 'rgb(201, 116, 84)';
      await expect(chevron).toHaveCSS('color', copper);
      await expect(chevron).toHaveText('⌄');
      await role.click();
      await expect(role).toHaveAttribute('aria-expanded', 'true');
      await expectCompactPopup(page.getByRole('listbox'), theme);
      await expect(chevron).toHaveCSS('color', copper);
      await expect(chevron).toHaveText('⌄');
      await page.keyboard.press('Escape');
    } finally { await context.close(); }
  });
}

test('saves a Unicode name, changes the password and confirms a new email in a separate browser', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  const second = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    const other = await second.newPage();
    const email = fixtureEmail('designer');
    const newPassword = 'Replacement 🔒 password 2026';
    await signIn(page, fixture.controlOrigin, email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/profile');
    await expect(page.getByRole('link', { name: 'People' })).toHaveCount(0);
    await page.getByLabel('Name', { exact: true }).fill('Ёлка 🔒');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status')).toHaveText('Changes saved.');
    await page.reload();
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Ёлка 🔒');

    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Current password', { exact: true }).fill(admin.password);
    await dialog.getByLabel(/^New password/).fill(newPassword);
    await dialog.getByLabel('Repeat password').fill(newPassword);
    await dialog.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(page.getByRole('status')).toHaveText('Password changed. Other sessions have ended.');

    await page.getByRole('button', { name: 'Change email', exact: true }).click();
    await dialog.getByLabel('New email', { exact: true }).fill('new-address@example.test');
    await dialog.getByLabel('Current password', { exact: true }).fill(newPassword);
    await dialog.getByRole('button', { name: 'Get code', exact: true }).click();
    await expect.poll(() => mail.received('email_code', email)?.content).toMatch(/^\d{6}$/);
    await dialog.getByLabel(/^Code from old email/).fill(mail.received('email_code', email)?.content ?? '');
    await dialog.getByRole('button', { name: 'Send confirmation to new email' }).click();
    await expect(dialog.getByRole('status')).toHaveText(/Open the link sent to your new email/);
    await expect.poll(() => mail.received('email_link', 'new-address@example.test')?.content).toContain('#');
    await other.goto(mail.received('email_link', 'new-address@example.test')?.content ?? '');
    await expect(other).toHaveURL(fixture.controlOrigin + '/verify-email');
    await other.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(other.getByRole('status')).toHaveText('Email changed. Sign in with your new address.');
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible();
    await signIn(other, fixture.controlOrigin, 'new-address@example.test', newPassword);
    await other.goto(fixture.controlOrigin + '/settings/profile');
    await expect(other.getByLabel('Email', { exact: true })).toHaveValue('new-address@example.test');
  } finally { await Promise.all([context.close(), second.close()]); }
});

test('keeps a targeted invitation usable and retries delivery after mail fails', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/people');
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    await page.getByRole('textbox', { name: 'Email · optional' }).fill(retryEmail);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const issued = page.getByRole('textbox', { name: 'One-time link' });
    await expect(issued).toHaveValue(/\/invite#/);
    const link = await issued.inputValue();
    const retry = page.getByRole('button', { name: 'Retry sending email' });
    await expect(retry).toBeVisible();
    await expect(page.getByText(/mail delivery failed/).first()).toBeVisible();
    await retry.click();
    await expect.poll(() => mail.received('invitation', retryEmail)?.attempt).toBe(2);
    await expect(page.getByText(/mail sent/).first()).toBeVisible();
    await expect(issued).toHaveValue(link);
    expect(mail.received('invitation', retryEmail)?.content).toBe(link);
  } finally { await context.close(); }
});
