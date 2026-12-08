import { access, unlink } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { signIn } from '../fixtures/external-account-browser.js';
import { admin } from '../fixtures/external-network.js';
import { normalizedGitImportFixture } from '../fixtures/git-import-normalization.js';

const variants = [
  { theme: 'dark', language: 'ru', sync: 'Синхронизировать проект', pull: 'Подтянуть из Git',
    mismatch: 'Исходники проекта и папки в Git расходятся.' },
  { theme: 'light', language: 'en', sync: 'Sync project', pull: 'Pull from Git',
    mismatch: 'The project sources and the Git folder differ.' },
] as const;

for (const labels of variants) test(`explains a local deletion at the same Git head · ${labels.theme}`, async ({}, info) => {
  const imported = await normalizedGitImportFixture({ tls: true });
  try {
    const { fx, projectKey, workingCopyId } = imported;
    const browser = await fx.launchBrowser();
    try {
      const page = await browser.newPage({ colorScheme: labels.theme, locale: labels.language });
      await page.addInitScript(language => localStorage.setItem('helpra.ui.language', language), labels.language);
      await signIn(page, fx.controlOrigin, admin.email, admin.password, labels.language);
      await expect(page.locator('html')).toHaveAttribute('data-theme', labels.theme);
      const row = page.locator(`[data-working-copy-id="${workingCopyId}"]`);
      const refresh = row.getByRole('button', { name: labels.sync });
      await expect(refresh).toBeVisible();
      const file = 'src/pull-mismatch.css';
      const oid = await imported.advanceFile(file, '/* Unreferenced tracked source */');
      const refreshed = page.waitForResponse(response =>
        response.url().endsWith('/git-auto-sync') && response.request().method() === 'POST');
      await refresh.click();
      expect((await refreshed).ok()).toBe(true);
      const copy = (await fx.editor.workspace.listWorkingCopies()).find(entry => entry.workingCopyId === workingCopyId);
      if (!copy) throw new Error('Missing imported working copy');
      const localFile = path.join(copy.rootPath, file);
      await unlink(localFile);

      await page.goto(fx.controlOrigin + '/settings/projects?project=' + projectKey);
      const binding = page.locator('.project-git');
      await expect(binding.getByRole('status')).toContainText(oid);
      await binding.getByRole('button', { name: labels.pull, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: labels.pull });
      const refused = page.waitForResponse(response =>
        response.url().endsWith('/git-binding/pull') && response.request().method() === 'POST');
      await dialog.getByRole('button', { name: labels.pull, exact: true }).click();
      const response = await refused;
      expect(response.status()).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'git_baseline_conflict' } });
      await expect(dialog.getByRole('alert')).toHaveText(labels.mismatch);
      await expect(dialog).toHaveCSS('opacity', '1');
      await expect(dialog).toHaveCSS('border-top-width', '0px');
      await expect(access(localFile)).rejects.toMatchObject({ code: 'ENOENT' });
      await page.screenshot({ path: info.outputPath(`git-pull-local-mismatch-${labels.theme}.png`), animations: 'disabled' });
    } finally { await browser.close(); }
  } finally { await imported.close(); }
});
