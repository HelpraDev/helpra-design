import { expect, test } from '@playwright/test';
import { signIn, verifyAccountUi } from '../fixtures/external-account-browser.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { bindGitFixture, externalSyncProvider } from '../fixtures/external-sync-git.js';

test('shows saved Git work, a protected branch and the confirmed SHA in A04', async () => {
  const provider = await externalSyncProvider();
  const fixture = await externalEditorFixture({ tls: true, integrationNetwork: provider.network });
  try {
    const remote = await provider.seed(10, fixture, fixture.a, 'design');
    await bindGitFixture(fixture);
    await remote.protect(true);
    const original = await remote.head();
    const browser = await fixture.launchBrowser();
    try {
      const dark = await browser.newContext({ colorScheme: 'dark', viewport: { width: 1440, height: 1000 } });
      const settings = fixture.controlOrigin + '/settings/projects?project=' + fixture.a.projectKey;
      try {
        const page = await dark.newPage();
        await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'en');
        await page.goto(settings);
        await expect(page.getByText('Waiting for first sync · design')).toBeVisible();
        const list = page.locator('.account-list-item').filter({ hasText: 'project-alpha' });
        const send = provider.pausePush();
        try {
          await list.getByRole('button', { name: 'Rename project', exact: true }).click();
          await page.getByRole('dialog').getByRole('textbox').fill('Renamed from A04');
          await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
          await expect(page.getByRole('button', { name: 'Renamed from A04', exact: true })).toBeVisible();
          await expect(page.locator('.project-sync-summary')).toContainText(/Saved on server|Syncing to Git/);
          await expect(page.locator('.project-sync-summary')).toContainText('Queued 1');
          expect(await remote.head()).toBe(original);
        } finally { send(); }
        await expect(page.locator('.project-sync-summary')).toContainText('Protected branch');
        await expect(page.getByRole('button', { name: 'Remove binding' })).toBeDisabled();
        await page.screenshot({ path: 'test-results/external-w7/A04-blocked-dark.png', animations: 'disabled' });
        await remote.protect(false);
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await expect(page.locator('.project-sync-summary')).toContainText('Synced');
        const synced = await remote.head();
        expect(synced).not.toBe(original);
        await expect(page.locator('.project-sync-summary code')).toHaveText(synced);
        expect(await remote.git('rev-list', '--count', original + '..main')).toBe('1');

        await page.goto(fixture.controlOrigin + '/?workingCopyId=' + fixture.a.workingCopyId + '&canvasId=canvas-landing');
        const status = page.getByRole('link', { name: 'Synced · ' + synced.slice(0, 8) });
        await expect(status).toBeVisible();
        await status.click();
        await expect(page).toHaveURL(settings);
        await expect(page.locator('.project-sync-summary code')).toHaveText(synced);
      } finally { await dark.close(); }
      const light = await browser.newContext({ colorScheme: 'light', locale: 'ru-RU', viewport: { width: 390, height: 844 } });
      try {
        const page = await light.newPage();
        await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'ru');
        await page.goto(settings);
        await expect(page.locator('.project-sync-summary')).toContainText('Синхронизировано');
        await expect(page.locator('.project-sync-summary code')).toHaveText(await remote.head());
        await verifyAccountUi(page, 390, 'light');
        await page.screenshot({ path: 'test-results/external-w7/A04-synced-light.png', animations: 'disabled' });
      } finally { await light.close(); }
    } finally { await browser.close(); }
  } finally {
    try { await fixture.close(); } finally { await provider.close(); }
  }
});
