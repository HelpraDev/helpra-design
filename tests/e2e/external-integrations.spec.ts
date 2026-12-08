import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { externalIntegrationApi, gitProfileSchema } from '../../src/contracts/external-integrations.js';
import { matchVersion, result } from '../fixtures/external-account.js';
import { signIn, verifyAccountUi, verifyCompactAccountControl, verifySettingsContentColumn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { alternateToken, gitOrigins, gitProviderFixture, gitTokens } from '../fixtures/external-git-provider.js';
import { admin } from '../fixtures/external-network.js';
import { smtpAlternatives, smtpServerFixture } from '../fixtures/external-smtp-server.js';

let fixture: ExternalEditorFixture;
let git: Awaited<ReturnType<typeof gitProviderFixture>>;
let smtp: Awaited<ReturnType<typeof smtpServerFixture>>;
let browser: Browser;

const capture = (page: Page, name: string) => page.screenshot({ path: `test-results/external-w5/${name}.png`, animations: 'disabled' });

async function expectModalHeadingAligned(dialog: Locator, padding: number) {
  const header = dialog.locator('.helpra-modal__header');
  await expect(header).toHaveCSS('padding-left', `${padding}px`);
  await expect(header).toHaveCSS('padding-bottom', '0px');
  const alignment = await dialog.evaluate(card => {
    const heading = card.querySelector('.helpra-modal__header h2');
    const field = card.querySelector('.account-field');
    if (!heading || !field) throw new Error('Missing integration dialog bounds');
    return heading.getBoundingClientRect().x - field.getBoundingClientRect().x;
  });
  expect(alignment).toBeCloseTo(0);
}

async function fillSmtpFields(page: Page, language: 'ru' | 'en') {
  const fields = [
    ['Хост', 'Host', smtp.config.host], ['Порт', 'Port', String(smtp.config.port)],
    ['Логин', 'Login', smtp.config.login], ['Пароль', 'Password', smtp.config.secret],
    ['Отправитель', 'Sender', smtp.config.from],
  ] as const;
  for (const [ru, en, value] of fields) {
    await page.getByLabel(language === 'ru' ? ru : en, { exact: true }).fill(value);
  }
}

test.beforeAll(async () => {
  git = await gitProviderFixture();
  smtp = await smtpServerFixture();
  fixture = await externalEditorFixture({ tls: true, integrationNetwork: {
    open: (target, signal) => (target.kind === 'git' ? git : smtp).network.open(target, signal),
    tls: { ca: [String(git.network.tls?.ca), String(smtp.network.tls?.ca)] },
  } });
  const owner = await fixture.session('admin');
  const seed = async (provider: 'github' | 'gitlab', label: string) =>
    result(await fixture.raw(externalIntegrationApi.profiles, owner.headers, 'POST', {
      provider, label, baseOrigin: gitOrigins[provider], secret: gitTokens[provider],
    }), gitProfileSchema);
  await seed('github', 'Helpra');
  const profile = await seed('gitlab', 'Заказчик Альфа');
  const bound = await fixture.raw(externalIntegrationApi.binding(fixture.a.projectKey),
    { ...owner.headers, ...matchVersion(1) }, 'PUT', {
      profileId: profile.id, repositoryId: '10', repositoryPath: 'alpha/portal-design', branch: 'main', subdir: '',
    });
  expect(bound.status).toBe(200);
  browser = await fixture.launchBrowser();
});

test.afterAll(async () => {
  try { await browser?.close(); await fixture?.close(); }
  finally { await git?.close(); await smtp?.close(); }
});

for (const theme of ['dark', 'light'] as const) {
  test(`A05 and A04 match the Helpra controls in ${theme} and fit a narrow screen`, async () => {
    const context = await browser.newContext({ colorScheme: theme, locale: 'ru-RU', viewport: { width: 1440, height: 1000 } });
    try {
      const page = await context.newPage();
      await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'ru');
      await page.goto(fixture.controlOrigin + '/settings/integrations');
      const add = page.getByRole('button', { name: 'Добавить профиль' });
      await verifyCompactAccountControl(add);
      await expect(add).toHaveCSS('color', 'rgb(255, 255, 255)');
      await expect(page.getByRole('heading', { name: 'Git и почта', exact: true })).toBeVisible();
      await expect(page.getByText('GitLab · gitlab.example.test')).toBeVisible();
      await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
      await expect(page.getByText('Порт', { exact: true }).locator('..').locator('input')).toHaveCSS('font-weight', '450');
      await verifyAccountUi(page, 1440, theme);
      await verifySettingsContentColumn(page);
      await capture(page, `A05-${theme}`);

      await add.focus();
      await page.keyboard.press('Enter');
      const profile = page.getByRole('dialog');
      await expect(profile.getByLabel('Название профиля')).toBeFocused();
      await expect(profile.getByLabel('Токен доступа')).toHaveAttribute('type', 'password');
      await expectModalHeadingAligned(profile, 32);
      const providers = profile.getByRole('radiogroup', { name: 'Провайдер' });
      await expect(providers.getByRole('radio', { name: 'GitLab' })).toBeChecked();
      await providers.getByRole('radio', { name: 'GitLab' }).press('ArrowLeft');
      await expect(providers.getByRole('radio', { name: 'GitHub' })).toBeChecked();
      await expect(profile.getByLabel('URL GitHub')).toHaveValue('');
      await capture(page, `A05-profile-${theme}`);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.a.projectKey);
      const branch = page.getByRole('combobox', { name: 'Ветка', exact: true });
      await expect(branch).toHaveText('main');
      await expect(branch).toBeEnabled();
      await expect(page.getByText('Ожидает первой синхронизации')).toBeVisible();
      await capture(page, `A04-${theme}`);
      await branch.focus();
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('option', { name: /production/ })).toBeDisabled();
      await expect(page.getByRole('option', { name: /viewer/ })).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(branch).toBeFocused();
      await page.setViewportSize({ width: 390, height: 844 });
      await verifyAccountUi(page, 390, theme);
      await page.goto(fixture.controlOrigin + '/settings/integrations');
      await expect(add).toBeVisible();
      await verifyAccountUi(page, 390, theme);
      await capture(page, `A05-narrow-${theme}`);
      await add.click();
      await expectModalHeadingAligned(profile, 16);
      await capture(page, `A05-profile-narrow-${theme}`);
      await page.keyboard.press('Escape');

      await page.getByRole('switch').click();
      await fillSmtpFields(page, 'ru');
      const testEmail = 'Отправить тестовое письмо';
      await page.getByRole('button', { name: testEmail, exact: true }).click();
      const smtpDialog = page.getByRole('dialog', { name: testEmail });
      await expectModalHeadingAligned(smtpDialog, 16);
      await capture(page, `A05-smtp-narrow-${theme}`);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expectModalHeadingAligned(smtpDialog, 32);
      await capture(page, `A05-smtp-${theme}`);
    } finally { await context.close(); }
  });
}

test('verifies a profile, navigates repo and branch pages, saves and removes the Git binding', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/integrations');
    await page.getByRole('button', { name: 'Add profile' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name: 'GitHub' }).click();
    await dialog.getByLabel('Profile name').fill('Studio GitHub');
    await dialog.getByLabel('Access token', { exact: true }).fill(alternateToken);
    await dialog.getByRole('button', { name: 'Verify and save' }).click();
    await expect(page.getByText('Studio GitHub', { exact: true })).toBeVisible();
    await expect(page.locator('body')).not.toContainText(alternateToken);

    await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.b.projectKey);
    await page.getByRole('combobox', { name: 'Git profile' }).click();
    await page.getByRole('option', { name: 'Studio GitHub' }).click();
    const repo = page.getByRole('combobox', { name: 'Repository' });
    await repo.click();
    await expect(page.getByRole('option', { name: /alpha\/read-only/ })).toBeDisabled();
    await page.getByRole('option', { name: 'Next' }).click();
    await repo.click();
    await page.getByRole('option', { name: /alpha\/second-design/ }).click();
    const branch = page.getByRole('combobox', { name: 'Branch' });
    await branch.click();
    await page.getByRole('option', { name: 'Next' }).click();
    await branch.click();
    await page.getByRole('option', { name: 'next/release' }).click();
    await page.getByLabel('Repository folder').fill('components/design');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Waiting for first sync · components/design')).toBeVisible();
    await page.reload();
    await expect(branch).toHaveText('next/release');

    await page.goto(fixture.controlOrigin + '/settings/integrations');
    const row = page.locator('.git-profile-row').filter({ hasText: 'Studio GitHub' });
    await expect(row).toContainText('1 project');
    await row.getByRole('button', { name: 'Remove Git profile' }).click();
    await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
    await expect(dialog).toContainText('This profile is used by projects or design systems.');
    await page.keyboard.press('Escape');
    await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.b.projectKey);
    await page.getByRole('button', { name: 'Remove binding' }).click();
    await dialog.getByRole('button', { name: 'Remove binding' }).click();
    await expect(page.getByRole('combobox', { name: 'Git profile' })).toHaveText('Unconnected');
  } finally { await context.close(); }
});

test('A04 keeps the first branch input compact for an empty repository', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await page.route(`**${externalIntegrationApi.profiles}/*/branches?*`, route =>
      route.fulfill({ json: { ok: true, data: { items: [], nextPage: null } } }));
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.b.projectKey);
    await page.getByRole('combobox', { name: 'Git profile' }).click();
    await page.getByRole('option', { name: 'Helpra', exact: true }).click();
    await page.getByRole('combobox', { name: 'Repository' }).click();
    await page.getByRole('option', { name: /alpha\/portal-design/ }).click();
    const branch = page.getByRole('textbox', { name: 'First branch name' });
    await verifyCompactAccountControl(branch);
    await branch.fill('main');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  } finally { await context.close(); }
});

test('labels a read-only GitLab profile in A05 and disables its destinations in A04', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  const token = 'mock:gitlab-read-only';
  git.gitlabToken(token, ['read_api']);
  try {
    const page = await context.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/integrations');
    await page.getByRole('button', { name: 'Add profile' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Profile name').fill('Read-only GitLab');
    await dialog.getByLabel('URL GitLab').fill(gitOrigins.gitlab);
    await dialog.getByLabel('Access token', { exact: true }).fill(token);
    await dialog.getByRole('button', { name: 'Verify and save' }).click();
    const profile = page.locator('.git-profile-row').filter({ hasText: 'Read-only GitLab' });
    await expect(profile.getByRole('img', { name: 'Read only' })).toBeVisible();
    await expect(profile).not.toContainText(token);

    await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.b.projectKey);
    await page.getByRole('combobox', { name: 'Git profile' }).click();
    await page.getByRole('option', { name: /Read-only GitLab/ }).click();
    await expect(page.getByText('A binding requires a GitLab token with the write_repository or api scope.')).toBeVisible();
    await page.getByRole('combobox', { name: 'Repository' }).click();
    await expect(page.getByRole('option', { name: /alpha\/portal-design/ })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  } finally { await context.close(); }
});

test('sends a real test email and tracks the delivered invitation in A03', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/integrations');
    await page.getByRole('switch').click();
    await fillSmtpFields(page, 'en');
    await page.getByRole('button', { name: 'Send test email' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Recipient email').fill('browser-test@example.test');
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('Test email sent.')).toBeVisible();
    expect(smtp.messages.some(message => message.recipient === 'browser-test@example.test' && message.secure)).toBe(true);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('placeholder', 'Password stored');
    await page.goto(fixture.controlOrigin + '/settings/people');
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const email = 'browser-invite@example.test';
    await page.getByLabel('Email · optional').fill(email);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const row = page.locator('.account-invite-row').filter({ hasText: email });
    await expect(row).toContainText('mail sent');
    await expect(page.getByRole('textbox', { name: 'One-time link' })).toHaveValue(/\/invite#/u);
    const invitation = smtpAlternatives(smtp.messages.find(message => message.recipient === email)?.raw ?? '');
    expect(invitation.text).toContain('/invite#');
    expect(invitation.html).toContain('Принять приглашение');
    await capture(page, 'A03-delivered');
  } finally { await context.close(); }
});
