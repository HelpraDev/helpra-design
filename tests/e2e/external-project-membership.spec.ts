import { expect, test } from '@playwright/test';
import { adminPath, matchVersion } from '../fixtures/external-account.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { openProjectMemberPicker } from '../fixtures/project-membership-browser.js';

test('adds an invite-registered designer to an admins-only project and keeps the membership on reload', async ({}, info) => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const project = `${adminPath}/projects/${fixture.b.projectKey}`;
    const owner = await fixture.session('admin');
    const removed = await fixture.raw(`${project}/members/${fixture.memberIds.designer}`,
      { ...owner.headers, ...matchVersion(1) }, 'DELETE');
    expect(removed.status).toBe(200);

    const browser = await fixture.launchBrowser();
    try {
      const ownerContext = await browser.newContext({ locale: 'en-US', colorScheme: 'light' });
      const inviteContext = await browser.newContext({ locale: 'en-US' });
      const page = await ownerContext.newPage();
      const invited = await inviteContext.newPage();
      const email = 'new-project-member@example.test';
      const name = 'New Project Member';

      await signIn(page, fixture.controlOrigin, admin.email, admin.password);
      await page.goto(fixture.controlOrigin + '/settings/people');
      await page.getByRole('button', { name: 'Invite', exact: true }).click();
      await page.getByLabel('Email · optional').fill(email);
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      const link = await page.getByRole('textbox', { name: 'One-time link' }).inputValue();

      await invited.goto(link);
      await invited.getByLabel('Your name').fill(name);
      await invited.getByLabel('Password', { exact: true }).fill(admin.password);
      await invited.getByLabel('Repeat password').fill(admin.password);
      await invited.getByRole('button', { name: 'Create account and sign in', exact: true }).click();
      await expect(invited.getByRole('heading', { name: 'Your projects' })).toBeVisible();
      await expect(invited.getByText('project-beta', { exact: true })).toHaveCount(0);

      await page.goto(fixture.controlOrigin + '/settings/projects?project=' + fixture.b.projectKey);
      const expanded = page.locator('.account-list-item').filter({ has: page.getByRole('button', { name: 'project-beta', exact: true }) });
      await expect(expanded.getByText('Admins only', { exact: true })).toBeVisible();
      await expanded.getByRole('button', { name: 'Add', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Add a member' });
      await dialog.getByRole('radio', { name: new RegExp(name) }).check();
      const saved = page.waitForResponse(response => new URL(response.url()).pathname.startsWith(`${project}/members/`) &&
        response.request().method() === 'PUT');
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      const response = await saved;
      expect(await response.json()).toEqual({ ok: true, data: { version: 1, memberCount: 1 } });
      expect(response.status()).toBe(200);
      await expect(dialog).toHaveCount(0);
      await expect(expanded.getByRole('alert')).toHaveCount(0);
      const row = expanded.locator('.account-member-row').filter({ hasText: email });
      await expect(row.getByText(name, { exact: true })).toBeVisible();
      await expect(row.getByRole('combobox', { name: 'Role' })).toHaveText('Designer');
      await page.reload();
      await expect(row.getByText(name, { exact: true })).toBeVisible();
      await page.screenshot({ path: info.outputPath('project-member-after-reload-light-en.png'), animations: 'disabled' });
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

for (const failure of ['lost response', 'concurrent addition'] as const) {
  test(`refreshes Project access without retrying after a ${failure}`, async ({}, info) => {
    const fixture = await externalEditorFixture({ tls: true });
    try {
      const project = `${adminPath}/projects/${fixture.b.projectKey}`;
      const owner = (await fixture.session('admin')).headers;
      const path = `${project}/members/${fixture.memberIds.reviewer}`;
      async function assign() {
        expect((await fixture.raw(path, { ...owner, 'If-None-Match': '*' }, 'PUT', { overrideRole: null })).status).toBe(200);
      }
      expect((await fixture.raw(`${project}/members/${fixture.memberIds.designer}`, { ...owner, ...matchVersion(1) }, 'DELETE')).status).toBe(200);
      const browser = await fixture.launchBrowser();
      try {
        const concurrent = failure === 'concurrent addition';
        const theme = concurrent ? 'dark' : 'light';
        const language = concurrent ? 'ru' : 'en';
        const page = await browser.newPage({ locale: concurrent ? 'ru-RU' : 'en-US', colorScheme: theme });
        const { section, dialog, add, search, cancel, homeCount } = await openProjectMemberPicker(fixture, page, language, 0);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const candidate = dialog.getByRole('radio', { name: /reviewer/ });
        await candidate.check();

        let puts = 0;
        page.on('request', request => {
          if (new URL(request.url()).pathname === path && request.method() === 'PUT') puts++;
        });
        if (concurrent) await assign();
        else await page.route(fixture.controlOrigin + path, async route => {
          // Use the fixture transport so the intercepted request reaches its local TLS server.
          const request = route.request();
          const headers = await request.allHeaders();
          delete headers['content-length'];
          const saved = await fixture.raw(path, headers, request.method(), request.postDataJSON());
          expect(saved.status).toBe(200);
          await route.abort('failed');
        }, { times: 1 });
        let releaseCandidates = () => {};
        const holdCandidates = new Promise<void>(resolve => { releaseCandidates = resolve; });
        await page.route(`${fixture.controlOrigin}${project}/candidates?*`, async route => {
          await holdCandidates;
          if (concurrent) await route.continue();
          else await route.fulfill({ status: 503, json: { error: { code: 'external_store_unavailable' } } });
        }, { times: 1 });
        let catalogStatus: number | undefined;
        let candidateStatus: number | undefined;
        page.on('response', response => {
          const pathname = new URL(response.url()).pathname;
          if (pathname === '/api/editor-catalog') catalogStatus = response.status();
          if (pathname === `${project}/candidates`) candidateStatus = response.status();
        });
        try {
          await add.click();
          await expect(dialog.getByRole('alert')).toHaveText(concurrent
            ? 'Данные уже изменились. Обновите страницу и повторите действие.' : 'The action could not be completed. Try again.');
          await expect(add).toBeDisabled();
        } finally { releaseCandidates(); }
        await expect.poll(() => candidateStatus).toBe(concurrent ? 200 : 503);
        if (!concurrent) {
          await expect(dialog.getByRole('alert')).toHaveCount(2);
          await expect(add).toBeDisabled();
          await search.fill('designer');
          await expect(dialog.getByRole('radio', { name: /designer/ })).toBeVisible();
          await search.fill('');
        }
        await expect(dialog.getByRole('radiogroup')).toBeVisible();
        await expect(dialog).toBeVisible();
        await expect(section.locator('.account-member-row').filter({ hasText: fixtureEmail('reviewer') })).toBeVisible();
        await expect(section.locator('.project-member-count-value')).toHaveText('1');
        await expect(candidate).toHaveCount(0);
        await expect(add).toBeDisabled();
        expect(puts).toBe(1);
        await page.screenshot({ path: info.outputPath(`project-member-reconciled-${theme}-${language}.png`), animations: 'disabled' });
        await expect.poll(() => catalogStatus).toBe(200);
        await cancel.click();
        await page.locator('.account-home-link').click();
        await expect(homeCount).toHaveText('1');
      } finally { await browser.close(); }
    } finally { await fixture.close(); }
  });
}

for (const language of ['en', 'ru'] as const) {
  const theme = language === 'en' ? 'light' : 'dark';
  test(`keeps the Add dialog and error when its project is archived · ${theme} ${language}`, async ({}, info) => {
    const fixture = await externalEditorFixture({ tls: true });
    try {
      const browser = await fixture.launchBrowser();
      try {
        const page = await browser.newPage({ locale: language === 'en' ? 'en-US' : 'ru-RU', colorScheme: theme });
        const picker = await openProjectMemberPicker(fixture, page, language, 1);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await picker.dialog.getByRole('radio', { name: /reviewer/ }).check();
        const owner = (await fixture.session('admin')).headers;
        const { workingCopyId, projectKey } = fixture.b;
        const { contentRevision } = await fixture.success('design_get_context', { workingCopyId, detail: 'summary' }, owner);
        await fixture.success('design_archive_project', { workingCopyId, expectedRevision: contentRevision }, owner);
        const response = page.waitForResponse(value => new URL(value.url()).pathname === `${adminPath}/projects/${projectKey}/members/${fixture.memberIds.reviewer}`);
        await picker.add.click();
        expect((await response).status()).toBe(409);
        await expect(picker.section).toHaveCount(0);
        await expect(picker.conflict).toBeVisible();
        await expect(picker.dialog.getByRole('alert')).toHaveCount(1);
        await expect(picker.search).toHaveCount(0);
        await expect(picker.add).toBeDisabled();
        await page.screenshot({ path: info.outputPath(`project-member-archived-${theme}-${language}.png`), animations: 'disabled' });
        await picker.cancel.click();
        await expect(picker.dialog).toHaveCount(0);
      } finally { await browser.close(); }
    } finally { await fixture.close(); }
  });
}
