import { expect, test, type Browser } from '@playwright/test';
import { issue } from '../fixtures/external-account.js';
import { openModalListbox, signIn, verifyAccountUi, verifyCandidateRow, verifyCompactAccountControl, verifySettingsContentColumn, w4Capture } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { openPersonProjects, peopleCopy, verifyPersonAction, verifyPersonProject } from '../ui/people-projects-browser.js';
import { memberCountStyle, verifyProjectAccessLayout } from '../ui/project-access-browser.js';
import { captureReview } from '../ui/review-screenshots.js';

let fixture: ExternalEditorFixture;
let browser: Browser;
test.beforeAll(async () => {
  fixture = await externalEditorFixture({ tls: true });
  browser = await fixture.launchBrowser();
});
test.afterAll(async () => { try { await browser?.close(); } finally { await fixture?.close(); } });

test('A03 and A04 have compact controls and preserve the project hierarchy in both themes and languages', async ({}, info) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  try {
    const page = await context.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    for (const theme of ['dark', 'light']) {
      for (const language of ['ru', 'en'] as const) {
        await page.evaluate(({ theme, language }) => {
          localStorage.setItem('helpra-design-ui-theme', theme);
          localStorage.setItem('helpra.ui.language', language);
        }, { theme, language });
        await page.goto(fixture.controlOrigin);
        const homeCount = page.locator('.project-member-count .project-member-count-value').first();
        await expect(homeCount).toBeVisible();
        const style = await memberCountStyle(homeCount);
        await page.goto(fixture.controlOrigin + '/settings/people');
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const invite = page.getByRole('button', { name: language === 'ru' ? 'Пригласить' : 'Invite', exact: true });
        await verifyCompactAccountControl(invite);
        await expect(invite).toBeEnabled();
        const copy = peopleCopy[language];
        const owner = page.locator('.account-employee-list .account-list-item').filter({ hasText: admin.email });
        const ownerPanel = await openPersonProjects(owner, language);
        await expect(owner.getByRole('button', { name: copy.remove, exact: true })).toHaveCount(0);
        await expect(ownerPanel.getByRole('button', { name: copy.recover, exact: true })).toHaveCount(0);
        await verifyPersonProject(ownerPanel.getByRole('link', { name: 'project-alpha', exact: true }));
        await verifyPersonAction(ownerPanel.getByRole('button', { name: copy.role, exact: true }));
        await captureReview(page, info, `a03-external-${theme}-${language}.png`);
        const member = page.locator('.account-employee-list .account-list-item').filter({ hasText: fixtureEmail('designer') });
        const memberPanel = await openPersonProjects(member, language);
        await expect(ownerPanel).toHaveCount(0);
        await verifyPersonProject(memberPanel.getByRole('link', { name: 'project-alpha', exact: true }));
        await verifyPersonAction(memberPanel.getByRole('button', { name: copy.recover, exact: true }));
        await captureReview(page, info, `a03-external-member-${theme}-${language}.png`);
        await page.goto(fixture.controlOrigin + '/settings/projects');
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.locator('html')).toHaveAttribute('lang', language);
        await expect(page.locator('.account-project-row')).toHaveCount(2);
        await verifyProjectAccessLayout(page, style);
        await captureReview(page, info, `a04-external-${theme}-${language}.png`);
      }
    }
  } finally { await context.close(); }
});

for (const theme of ['dark', 'light'] as const) {
  test(`A02, A03 and A04 in ${theme} use live instance data, requested layout, and Helpra controls`, async () => {
    const owner = await fixture.session('admin');
    const invite = await issue(fixture, owner.headers, `visual-${theme}@example.test`);
    const context = await browser.newContext({ locale: 'ru-RU', colorScheme: theme, viewport: { width: 1440, height: 1000 } });
    try {
      const page = await context.newPage();
      await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'ru');
      await page.getByTestId('home-account-trigger').click();
      await page.getByRole('link', { name: 'Настройки', exact: true }).click();
      await page.getByRole('link', { name: 'Сотрудники', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Сотрудники и приглашения' })).toBeVisible();
      await expect(page.getByText(invite.invitation.email ?? '')).toBeVisible();
      await verifyAccountUi(page, 1440, theme);
      await verifySettingsContentColumn(page);
      await expect(page.getByRole('button', { name: 'Пригласить', exact: true })).toHaveCSS('color', 'rgb(255, 255, 255)');
      const rowAction = page.locator('.account-main .account-icon').first();
      await expect(rowAction).not.toHaveAttribute('title');
      await rowAction.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(rowAction).toBeFocused();
      await expect(rowAction).toHaveCSS('box-shadow', /0px 0px 0px 1px$/);
      await page.getByRole('heading', { name: 'Сотрудники и приглашения' }).click();
      await w4Capture(page, `A03-${theme}`);
      await page.setViewportSize({ width: 390, height: 844 });
      await verifyAccountUi(page, 390, theme);
      await page.getByRole('button', { name: 'Пригласить', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('heading', { name: 'Создать приглашение' })).toBeVisible();
      await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByRole('link', { name: 'Доступ к проектам', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Доступ к проектам' })).toBeVisible();
      await expect(page.getByText('Участники проекта', { exact: true })).toBeVisible();
      await expect(page.getByText(fixtureEmail('designer'))).toBeVisible();
      await expect(page.getByRole('combobox', { name: 'Профиль Git', exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Добавить профиль', exact: true })).toHaveCount(0);
      const projectToggle = page.getByRole('button', { name: 'Участники проекта', exact: true }).and(page.locator('[aria-expanded="true"]'));
      await expect(projectToggle.locator('.helpra-icon-button__icon')).toHaveCSS('rotate', '90deg');
      await verifyAccountUi(page, 1440, theme);
      await w4Capture(page, `A04-${theme}`);

      const invitePage = await context.newPage();
      await invitePage.setViewportSize({ width: 1440, height: 900 });
      await invitePage.goto(invite.url);
      await expect(invitePage.getByLabel('Email', { exact: false }).first()).toHaveValue(invite.invitation.email ?? '');
      await expect(invitePage.locator('input[name=email]')).toHaveAttribute('readonly', '');
      await expect(invitePage.locator('input[name=name]')).toHaveCSS('font-weight', '450');
      await expect(invitePage).toHaveURL(fixture.controlOrigin + '/invite');
      const form = await invitePage.locator('form').boundingBox();
      expect(form).toMatchObject({ x: 504, width: 432 });
      expect(form?.y).toBeCloseTo(172, 0);
      await verifyAccountUi(invitePage, 1440, theme);
      await w4Capture(invitePage, `A02-${theme}`);
      await invitePage.setViewportSize({ width: 390, height: 844 });
      await verifyAccountUi(invitePage, 390, theme);

      await page.bringToFront();
      await page.setViewportSize({ width: 390, height: 844 });
      await verifyAccountUi(page, 390, theme);
      const add = page.getByRole('button', { name: 'Добавить', exact: true });
      await add.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog', { name: 'Добавить сотрудника' })).toBeVisible();
      await expect(page.getByRole('searchbox')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    } finally { await context.close(); }
  });
}

test('copies a manual invitation, signs in the new member, grants an explicit project, and revokes access', async () => {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 },
    permissions: ['clipboard-read', 'clipboard-write'] });
  const invited = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/people');
    await expect(page.getByRole('heading', { name: 'People and invitations' })).toBeVisible();
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const link = await page.getByRole('textbox', { name: 'One-time link' }).inputValue();
    await page.locator('.account-invite-panel').getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByRole('status')).toHaveText('Link copied.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);

    const member = await invited.newPage();
    await member.goto(link);
    await expect(member.locator('input[name=email]')).toBeEditable();
    await member.locator('input[name=email]').fill('new-person@example.test');
    await member.getByLabel('Your name').fill('Новый сотрудник');
    await member.getByLabel('Password', { exact: true }).fill(admin.password);
    await member.getByLabel('Repeat password', { exact: true }).fill(admin.password);
    await member.getByRole('button', { name: 'Create account and sign in' }).click();
    await expect(member.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    await expect(member.getByText('project-alpha', { exact: true })).toHaveCount(0);
    await expect(member.getByText('project-beta', { exact: true })).toHaveCount(0);

    await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.b.projectKey);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('searchbox').fill('новый');
    const candidate = page.getByRole('radio', { name: /Новый сотрудник/ });
    await verifyCandidateRow(candidate);
    await candidate.check();
    await page.getByRole('dialog').getByRole('button', { name: 'Add', exact: true }).click();
    const row = page.locator('.account-member-row').filter({ hasText: 'Новый сотрудник' });
    await expect(row).toBeVisible();
    await row.getByRole('combobox', { name: 'Role' }).focus();
    await page.keyboard.press('ArrowDown');
    await page.getByRole('option', { name: 'Developer', exact: true }).click();
    await expect(row.getByRole('combobox', { name: 'Role' })).toHaveText('Developer');
    await member.reload();
    await expect(member.getByText('project-beta', { exact: true })).toBeVisible();
    await expect(member.getByText('project-alpha', { exact: true })).toHaveCount(0);
    await w4Capture(member, 'new-member-assigned-project');
    await row.getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: 'Restore assigned role' }).click();
    await expect(row.getByRole('combobox', { name: 'Role' })).toHaveText('Designer');

    await page.goto(fixture.controlOrigin + '/settings/people');
    const newPerson = page.locator('.account-person-row').filter({ hasText: 'Новый сотрудник' });
    await newPerson.scrollIntoViewIfNeeded();
    await w4Capture(page, 'new-member-directory');
    await newPerson.getByRole('button', { name: 'Remove member' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(newPerson).toHaveCount(0);
    await member.reload();
    await expect(member.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible();
  } finally { await Promise.all([context.close(), invited.close()]); }
});

for (const theme of ['dark', 'light'] as const) test(`grants full Admin access, then assigns an explicit project when demoting the same person in ${theme}`, async () => {
  const owner = await browser.newContext({ locale: 'en-US', colorScheme: theme });
  const member = await browser.newContext({ locale: 'en-US', colorScheme: theme });
  try {
    const page = await owner.newPage();
    const employee = await member.newPage();
    const email = fixtureEmail('designer');
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/people');
    const person = page.locator('.account-person-row').filter({ hasText: email });
    const dialog = page.getByRole('dialog', { name: 'Instance role' });
    await person.getByRole('button', { name: 'Member’s projects' }).click();
    await page.getByRole('button', { name: 'Instance role', exact: true }).click();
    const promotion = await openModalListbox(dialog, 'Instance role');
    await promotion.getByRole('option', { name: 'Admin', exact: true }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(person).toContainText('Full access to all projects');
    await signIn(employee, fixture.controlOrigin, email, admin.password);
    await expect(employee.getByText('project-alpha', { exact: true }).first()).toBeVisible();
    await expect(employee.getByText('project-beta', { exact: true }).first()).toBeVisible();

    await employee.goto(fixture.controlOrigin + '/settings/people');
    const employeeRow = employee.locator('.account-list-item').filter({ hasText: email });
    await expect(employeeRow.getByRole('button', { name: 'Remove member' })).toBeVisible();
    await employeeRow.getByRole('button', { name: 'Member’s projects' }).click();
    await expect(employeeRow.getByRole('button', { name: 'Recover access' })).toHaveCount(0);
    await employee.getByRole('button', { name: 'Instance role', exact: true }).click();
    const self = employee.getByRole('dialog', { name: 'Instance role' });
    const demotion = await openModalListbox(self, 'Instance role');
    await demotion.getByRole('option', { name: 'Member', exact: true }).click();
    await self.getByRole('checkbox', { name: 'project-beta', exact: true }).check();
    await self.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(employee).toHaveURL(fixture.controlOrigin + '/login');
    await page.reload();
    await expect(person).toContainText('1 project');
    await expect(employee.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible();
    await signIn(employee, fixture.controlOrigin, email, admin.password);
    await expect(employee.getByText('project-beta', { exact: true }).first()).toBeVisible();
    await expect(employee.getByText('project-alpha', { exact: true })).toHaveCount(0);
  } finally { await Promise.all([owner.close(), member.close()]); }
});

test('revokes invitations, guards the last admin, and manages custom roles and project lifecycle', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/people');
    const count = page.getByRole('heading', { name: /Active invitations/ }).locator('.badge');
    await expect(count).toBeVisible();
    const before = Number(await count.innerText());
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    await page.getByLabel('Email · optional').fill('to-revoke@example.test');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const revoked = await page.getByRole('textbox', { name: 'One-time link' }).inputValue();
    await expect(count).toHaveText(String(before + 1));
    await page.locator('.account-invite-row').filter({ hasText: 'to-revoke@example.test' }).getByRole('button', { name: 'Revoke invitation' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(count).toHaveText(String(before));

    const other = await context.newPage();
    await other.goto(revoked);
    await expect(other.getByRole('alert')).toHaveText(/invitation is invalid/);
    await other.close();
    const self = page.locator('.account-person-row').filter({ hasText: admin.email });
    await expect(self).toBeVisible();
    await expect(self.getByRole('button', { name: 'Remove member' })).toHaveCount(0);

    await page.getByRole('link', { name: 'Roles', exact: true }).click();
    const createRole = page.getByRole('button', { name: 'New role', exact: true });
    await verifyCompactAccountControl(createRole);
    await createRole.click();
    const dialog = page.getByRole('dialog');
    const draft = page.getByRole('form', { name: 'New role' });
    await expect(dialog).toHaveCount(0);
    await draft.getByLabel('Role name').fill('Studio reviewer');
    await draft.getByLabel('Description · optional').fill('Reviews the studio projects');
    await expect(draft.getByRole('switch')).toHaveCount(7);
    await draft.getByRole('switch', { name: 'Read comments' }).click();
    await draft.getByRole('button', { name: 'Create role' }).click();
    const role = page.getByRole('button', { name: /Studio reviewer/ });
    const editor = page.getByRole('form', { name: 'Studio reviewer' });
    const change = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().includes('/admin/roles/'));
    await editor.getByRole('switch', { name: 'Set approval status' }).click();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await change).ok()).toBe(true);
    await page.reload();
    await role.click();
    await expect(editor.getByLabel('Description · optional')).toHaveValue('Reviews the studio projects');
    await expect(editor.getByRole('switch', { name: 'Set approval status' })).toHaveAttribute('aria-checked', 'true');
    await editor.getByRole('button', { name: 'Delete role' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(role).toHaveCount(0);

    await page.getByRole('link', { name: 'Project access', exact: true }).click();
    const project = page.locator('.account-project-row').filter({ hasText: 'project-beta' });
    await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.b.projectKey);
    await expect(project.getByRole('button', { name: 'project-beta', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await project.getByRole('button', { name: 'Rename project' }).click();
    await dialog.getByLabel('Project name').fill('Renamed W4 project');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Renamed W4 project', { exact: true })).toBeVisible();
    await page.locator('.account-project-row').filter({ hasText: 'Renamed W4 project' }).getByRole('button', { name: 'Delete project' }).click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.getByText('Renamed W4 project', { exact: true })).toHaveCount(0);
  } finally { await context.close(); }
});

test('explains SMTP-off recovery and lets an authenticated admin pass a one-time recovery link', async () => {
  const owner = await browser.newContext({ locale: 'en-US' });
  const member = await browser.newContext({ locale: 'en-US' });
  const email = fixtureEmail('client');
  try {
    const person = await member.newPage();
    await signIn(person, fixture.controlOrigin, email, admin.password);
    await person.goto(fixture.controlOrigin + '/settings/profile');
    await person.getByRole('button', { name: 'Change email' }).click();
    await expect(person.getByRole('dialog')).toContainText('Mail is unavailable. Contact an administrator');
    await person.keyboard.press('Escape');

    const page = await owner.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.goto(fixture.controlOrigin + '/settings/people');
    await page.locator('.account-person-row').filter({ hasText: email }).getByRole('button', { name: 'Member’s projects' }).click();
    await page.getByRole('button', { name: 'Recover access' }).click();
    const recovery = page.getByRole('dialog');
    await recovery.getByLabel('New email').fill('manual-recovery@example.test');
    await recovery.getByLabel('Current password').fill(admin.password);
    await recovery.getByRole('button', { name: 'Confirm' }).click();
    const link = await page.getByRole('textbox', { name: 'One-time link' }).inputValue();

    await person.reload();
    await expect(person.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible();
    await person.goto(link);
    const password = 'Recovered in browser 🔒 2026';
    await expect(person.getByLabel('New password', { exact: true })).toBeVisible();
    await expect(person).toHaveURL(fixture.controlOrigin + '/verify-email');
    await person.reload();
    await person.getByLabel('New password', { exact: true }).fill(password);
    await person.getByLabel('Repeat password', { exact: true }).fill(password);
    await person.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(person.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    expect(await person.evaluate(() => sessionStorage.getItem('helpra-design:public-link:/verify-email'))).toBeNull();
    await person.goto(fixture.controlOrigin + '/settings/profile');
    await expect(person.getByLabel('Email', { exact: true })).toHaveValue('manual-recovery@example.test');
  } finally { await Promise.all([owner.close(), member.close()]); }
});
