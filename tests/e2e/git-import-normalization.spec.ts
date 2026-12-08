import { expect, test } from '@playwright/test';
import { signIn } from '../fixtures/external-account-browser.js';
import { fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { normalizedGitImportFixture } from '../fixtures/git-import-normalization.js';

const variants = [
  { theme: 'dark', language: 'ru', sync: 'Синхронизировать проект', synced: /Синхронизировано/,
    conflict: 'Конфликт Git', pull: 'Подтянуть из Git',
    reason: 'Ветка Git изменилась. Синхронизация остановлена, чтобы сохранить текущие файлы.',
    refused: 'Исходники проекта и папки в Git расходятся.' },
  { theme: 'light', language: 'en', sync: 'Sync project', synced: /Synced/,
    conflict: 'Git conflict', pull: 'Pull from Git',
    reason: 'The Git branch changed. Sync stopped to preserve the current files.',
    refused: 'The project sources and the Git folder differ.' },
] as const;

for (const labels of variants) test(`syncs a normalized Git import and offers a safe Pull on conflict · ${labels.theme}`, async ({}, info) => {
  const imported = await normalizedGitImportFixture({ tls: true });
  try {
    const { fx, projectKey, projectName, workingCopyId } = imported;
    const browser = await fx.launchBrowser();
    try {
      const page = await browser.newPage({ colorScheme: labels.theme, locale: labels.language });
      await page.addInitScript(language => localStorage.setItem('helpra.ui.language', language), labels.language);
      await signIn(page, fx.controlOrigin, admin.email, admin.password, labels.language);
      await expect(page.locator('html')).toHaveAttribute('data-theme', labels.theme);
      const row = page.locator(`[data-working-copy-id="${workingCopyId}"]`);
      const refresh = row.getByRole('button', { name: labels.sync });
      await expect(refresh).toBeVisible();
      const oid = await imported.advance('Clean upstream update');
      const refreshResponse = page.waitForResponse(response =>
        response.url().endsWith('/git-auto-sync') && response.request().method() === 'POST');
      await refresh.click();
      expect((await refreshResponse).ok()).toBe(true);
      await expect(row.getByRole('status')).toHaveText(labels.synced);
      await expect(row.getByText(labels.conflict)).toHaveCount(0);
      const manifest = await imported.read('design.manifest.json');
      expect(JSON.parse(manifest.content)).toMatchObject({ name: projectName, description: 'Clean upstream update' });
      expect(JSON.parse(await imported.read('design.lock.json').then(file => file.content)))
        .toMatchObject({ dependencies: { example: 'Clean upstream update' } });
      await page.screenshot({ path: info.outputPath(`git-synced-${labels.theme}.png`), animations: 'disabled' });

      await imported.advance('Overlapping upstream update');
      const { contentRevision, files } = await fx.editor.workspace.revision(workingCopyId);
      const source = files.find(file => file.path.endsWith('.html'));
      if (!source) throw new Error('Missing fixture HTML source');
      const local = await imported.read(source.path);
      const content = local.content + '\n<!-- Studio edit to keep -->';
      await fx.success('design_apply_changes', {
        workingCopyId, operationId: 'keep-studio-edit', expectedRevision: contentRevision,
        changeScope: { kind: 'project' }, changes: [{ path: source.path, expectedHash: local.hash, content }],
      }, imported.headers);
      await expect(row.getByRole('status')).toHaveText(labels.conflict, { timeout: 20_000 });
      const pull = row.getByRole('button', { name: labels.pull, exact: true });
      await page.mouse.move(0, 0);
      await expect(pull).toHaveCSS('border-top-width', '0px');
      await expect(pull).toHaveCSS('box-shadow', 'none');
      await expect(row.locator('.git-auto-sync')).toHaveCSS('column-gap', '8px');
      await page.screenshot({ path: info.outputPath(`git-conflict-rest-${labels.theme}.png`), animations: 'disabled' });
      await page.keyboard.press('Tab');
      await pull.focus();
      await expect(pull).toHaveCSS('box-shadow', /0px 0px 0px 1px/u);
      await expect(pull).toHaveCSS('outline-color', 'rgba(0, 0, 0, 0)');
      await pull.hover();
      const tooltip = page.getByRole('tooltip');
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toHaveText(labels.reason);
      await expect(tooltip).toHaveCSS('border-top-width', '0px');
      await page.screenshot({ path: info.outputPath(`git-conflict-${labels.theme}.png`), animations: 'disabled' });

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(pull).toBeInViewport({ ratio: 1 });
      expect(await row.evaluate(element => {
        const badge = element.querySelector('.project-row-badges .badge');
        const badgeBox = badge?.getBoundingClientRect();
        const badgeGroup = badge?.parentElement?.getBoundingClientRect();
        const status = element.querySelector('.git-auto-sync')?.getBoundingClientRect();
        return Boolean(badgeBox && badgeGroup && status && badgeBox.right <= badgeGroup.right && badgeBox.bottom <= status.top);
      })).toBe(true);
      await page.screenshot({ path: info.outputPath(`git-conflict-mobile-${labels.theme}.png`), animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 1000 });

      await pull.click();
      await expect(page).toHaveURL(fx.controlOrigin + '/settings/projects?project=' + projectKey);
      const binding = page.locator('.project-git');
      await expect(binding.getByRole('status')).toContainText(labels.reason);
      await expect(binding.getByRole('status')).toContainText(oid);
      const bindingPull = binding.getByRole('button', { name: labels.pull, exact: true });
      await expect(bindingPull).toHaveClass(/helpra-button--sm/u);
      await expect(bindingPull).toHaveCSS('border-top-width', '0px');
      await bindingPull.click();
      const dialog = page.getByRole('dialog', { name: labels.pull });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveCSS('border-top-width', '0px');
      const response = page.waitForResponse(response => response.url().endsWith('/git-binding/pull') && response.request().method() === 'POST');
      await dialog.getByRole('button', { name: labels.pull, exact: true }).click();
      expect((await response).status()).toBe(409);
      await expect(dialog.getByRole('alert')).toHaveText(labels.refused);
      expect((await imported.read(source.path)).content).toBe(content);
      await page.screenshot({ path: info.outputPath(`git-pull-${labels.theme}.png`), animations: 'disabled' });

      for (const role of ['designer', 'client', 'developer'] as const) {
        await fx.store.access({ action: 'setMembership', projectKey, userId: fx.memberIds[role],
          expectedVersion: null, overrideRole: role });
        const touch = role !== 'designer';
        const member = await browser.newPage({ colorScheme: labels.theme, locale: labels.language,
          ...(touch ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {}) });
        try {
          await member.addInitScript(language => localStorage.setItem('helpra.ui.language', language), labels.language);
          await signIn(member, fx.controlOrigin, fixtureEmail(role), admin.password, labels.language);
          const memberRow = member.locator(`[data-working-copy-id="${workingCopyId}"]`);
          const trigger = memberRow.getByRole('button', { name: labels.conflict, exact: true });
          await expect(trigger).toBeInViewport({ ratio: 1 });
          await expect(trigger).toHaveCSS('border-top-width', '0px');
          await expect(trigger).toHaveCSS('box-shadow', 'none');
          await expect(memberRow.getByRole('button', { name: labels.pull, exact: true })).toHaveCount(0);
          await expect(memberRow.getByRole('button', { name: labels.sync })).toHaveCount(0);
          if (touch) {
            await trigger.tap();
          } else {
            for (let index = 0; index < 32 && !(await trigger.evaluate(node => node === document.activeElement)); index++) {
              await member.keyboard.press('Tab');
            }
            await expect(trigger).toBeFocused();
            await expect(trigger).toHaveCSS('box-shadow', /0px 0px 0px 1px/u);
            const explanation = member.getByRole('tooltip');
            await expect(explanation).toHaveText(labels.reason);
            await expect(explanation).toHaveCSS('border-top-width', '0px');
            await member.screenshot({ path: info.outputPath(`git-conflict-keyboard-${labels.theme}.png`), animations: 'disabled' });
            await member.keyboard.press('Enter');
          }
          const reasonDialog = member.getByRole('dialog', { name: labels.conflict });
          await expect(reasonDialog).toContainText(labels.reason);
          await expect(reasonDialog).toHaveCSS('opacity', '1');
          await expect(reasonDialog).toHaveCSS('border-top-width', '0px');
          await expect(member.getByRole('tooltip')).toHaveCount(0);
          if (role === 'client') await member.screenshot({
            path: info.outputPath(`git-conflict-touch-${labels.theme}.png`), animations: 'disabled',
          });
          if (role === 'designer') {
            await member.keyboard.press('Escape');
            await expect(reasonDialog).toHaveCount(0);
            await memberRow.getByRole('button', { name: projectName, exact: true }).click();
            const headerTrigger = member.getByRole('button', { name: labels.conflict, exact: true });
            await expect(headerTrigger).toBeVisible();
            await headerTrigger.click();
            await expect(reasonDialog).toContainText(labels.reason);
          }
        } finally { await member.close(); }
      }
    } finally { await browser.close(); }
  } finally { await imported.close(); }
});
