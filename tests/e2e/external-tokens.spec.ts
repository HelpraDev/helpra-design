import { expect, test, type Browser } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { connectedDeviceSchema, oauthPaths, patSecretSchema } from '../../src/contracts/external-credentials.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { longTokenName, tokenRevealMask, tokenTableWidths, verifyLongTokenConfirmation, verifyLongTokenReveal,
  verifyRevokeFocus, verifyStackedTokenDivider, verifyTokenColumns, verifyTokenTable } from '../fixtures/access-tokens-browser.js';
import { openModalListbox, signIn, verifyAccountUi, verifyCompactAccountControl, verifySettingsContentColumn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { openExternalMcp } from '../fixtures/external-mcp.js';
import { bearer, connectDevice, connectHeadlessDevice, issuePat, readPayload, tokenForm } from '../fixtures/external-oauth.js';
import { expectTabFocus, focusThemes } from '../fixtures/focus-styles.js';
import { captureReview } from '../ui/review-screenshots.js';

let fixture: ExternalEditorFixture;
let browser: Browser;
test.beforeAll(async () => {
  fixture = await externalEditorFixture({ tls: true });
  browser = await fixture.launchBrowser();
});
test.afterAll(async () => { try { await browser?.close(); } finally { await fixture?.close(); } });

for (const theme of focusThemes) {
  for (const language of ['en', 'ru'] as const) {
    test(`Studio Access tokens columns fit at desktop widths in ${theme} ${language}`, async ({}, info) => {
      const session = await fixture.session('admin');
      const sample = await issuePat(fixture, session, 'Responsive token');
      const context = await browser.newContext({ colorScheme: theme, locale: language === 'ru' ? 'ru-RU' : 'en-US' });
      try {
        const page = await context.newPage();
        await signIn(page, fixture.controlOrigin, admin.email, admin.password, language);
        await page.goto(fixture.controlOrigin + '/settings/tokens');
        await expect(page.locator('html')).toHaveAttribute('lang', language);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const row = page.getByRole('row').filter({ hasText: sample.token.label });
        for (const width of tokenTableWidths) {
          await test.step(`${width}px`, async () => {
            await page.setViewportSize({ width, height: 1000 });
            await verifyTokenColumns(page, row);
            if (width === 761 && language === 'ru') await captureReview(page, info, `studio-${theme}-ru-761.png`);
          });
        }
      } finally {
        await context.close();
        await fixture.raw(oauthPaths.tokens + '/' + sample.token.id, { ...session.headers, 'If-Match': '"1"' }, 'DELETE');
      }
    });
  }

  test(`A09 in ${theme} keeps the token list flat and revokes a live PAT and device`, async ({}, info) => {
    const context = await browser.newContext({ colorScheme: theme, locale: 'ru-RU', viewport: { width: 1440, height: 1000 },
      permissions: ['clipboard-read', 'clipboard-write'] });
    try {
      const page = await context.newPage();
      const issuer = fixture.controlOrigin;
      const session = await fixture.session('admin');
      const expired = await fixture.store.oauth({ action: 'createPat', ownerId: fixture.memberIds.admin,
        epoch: 1, issuer, label: 'Просроченный токен', days: 7, scopes: ['read'],
        now: Date.now() - 14 * 24 * 60 * 60_000, creationKey: secretDigest(randomUUID()) });
      if (!expired || typeof expired === 'string') throw new Error('Expired fixture token was not issued');
      await signIn(page, issuer, admin.email, admin.password, 'ru');
      await page.goto(issuer + '/settings/tokens');
      await expect(page.getByText('Персональных токенов пока нет.')).toBeVisible();
      await expect(page.getByRole('table')).toHaveCount(0);

      const seed = await issuePat(fixture, session, 'CI · проверка макетов');
      await fixture.raw(oauthPaths.identity, bearer(seed.secret));
      const secondary = await connectHeadlessDevice(fixture, session, 'Рабочая станция');
      const terminal = await connectDevice(fixture, 'admin', { label: 'MacBook Pro' });
      const devices = readPayload(z.array(connectedDeviceSchema), (await fixture.raw(oauthPaths.devices, session.headers)).body);
      const secondaryDevice = devices.find(device => device.label === 'Рабочая станция');
      if (!secondaryDevice) throw new Error('Second fixture device was not issued');
      expect(secondaryDevice.flow).toBe('device');
      const mcpDevice = await openExternalMcp(fixture, bearer(terminal.access_token).Authorization);
      await fixture.raw('/mcp', bearer(secondary.access_token));
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Токены доступа' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Подключённые устройства' })).toBeVisible();
      await expect(page.getByText('CI · проверка макетов', { exact: true })).toBeVisible();
      await verifyAccountUi(page, 1440, theme);
      await verifySettingsContentColumn(page);
      const createToken = page.getByRole('button', { name: 'Создать токен', exact: true });
      await verifyCompactAccountControl(createToken);
      const seedRow = page.getByRole('row').filter({ hasText: seed.token.label });
      await expect(page.getByRole('row')).toHaveCount(2);
      await verifyTokenTable(page, seedRow, theme);
      await captureReview(page, info, `studio-tokens-${theme}.png`);
      const seedAction = seedRow.getByRole('button');
      await verifyRevokeFocus(seedAction);
      await captureReview(page, info, `studio-${theme}-1440-focus.png`);
      await page.getByRole('heading', { level: 1 }).click();
      await page.setViewportSize({ width: 320, height: 844 });
      await verifyTokenTable(page, seedRow, theme, 'stacked');
      await verifyRevokeFocus(seedAction);
      await captureReview(page, info, `studio-${theme}-320-focus.png`);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await createToken.click();
      const dialog = page.getByRole('dialog');
      const close = dialog.locator('.helpra-modal__header .helpra-modal__close');
      await expect(close).toHaveCSS('display', 'none');
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(dialog).toBeVisible();
      await expect(close).toHaveCSS('display', 'none');
      await page.setViewportSize({ width: 320, height: 844 });
      await dialog.getByLabel('Название', { exact: true }).fill(longTokenName);
      const expiry = await openModalListbox(dialog, 'Срок действия');
      await expiry.getByRole('option', { name: '30 дней', exact: true }).click();
      await dialog.getByLabel('Текущий пароль', { exact: true }).fill(admin.password);
      await dialog.getByRole('button', { name: 'Создать токен', exact: true }).click();
      const secret = page.getByRole('textbox', { name: 'Новый персональный токен', exact: true });
      await expect(secret).toBeVisible();
      await expect(secret).toHaveValue(/^hdp_[A-Za-z0-9_-]{43}$/u);
      const token = patSecretSchema.parse(await secret.inputValue());
      await verifyLongTokenReveal(secret);
      await captureReview(page, info, `studio-${theme}-320-long-reveal.png`, tokenRevealMask);
      await expectTabFocus(secret, theme, { name: 'new-personal-token', mask: tokenRevealMask });
      await page.getByRole('button', { name: 'Скопировать', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Скопировано');
      expect(await page.evaluate(() => navigator.clipboard.readText()) === token).toBe(true);
      const mcpPat = await openExternalMcp(fixture, bearer(token).Authorization);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.reload();
      await expect(page.getByRole('row')).toHaveCount(3);
      const newRow = page.getByRole('row').filter({ hasText: longTokenName });
      await verifyTokenTable(page, newRow, theme);
      await expect(secret).toHaveCount(0);
      await page.setViewportSize({ width: 320, height: 844 });
      await verifyTokenTable(page, newRow, theme, 'stacked');
      await verifyStackedTokenDivider(page);
      await captureReview(page.getByRole('table'), info, `studio-${theme}-320-two-rows.png`);
      const revokeNew = newRow.getByRole('button');
      await revokeNew.click();
      await expect(dialog.getByRole('heading', { name: 'Отозвать доступ?' })).toBeVisible();
      const cancel = dialog.getByRole('button', { name: 'Отмена', exact: true });
      const revoke = dialog.getByRole('button', { name: 'Отозвать', exact: true });
      await verifyLongTokenConfirmation(dialog, cancel, revoke);
      await captureReview(page, info, `studio-${theme}-320-long-confirm.png`);
      await cancel.click();
      expect((await mcpPat.request('tools/list')).status).toBe(200);
      await revokeNew.click();
      await revoke.click();
      await expect(newRow).toHaveCount(0);
      expect((await mcpPat.request('tools/list')).status).toBe(401);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByRole('button', { name: 'Отозвать «MacBook Pro»', exact: true }).click();
      await dialog.getByRole('button', { name: 'Отозвать', exact: true }).click();
      await expect(page.getByText('MacBook Pro · helpra-design CLI')).toHaveCount(0);
      expect((await mcpDevice.request('tools/list')).status).toBe(401);
      expect((await fixture.form(oauthPaths.token, tokenForm(issuer,
        { grant_type: 'refresh_token', refresh_token: terminal.refresh_token }))).status).toBe(400);
      await page.setViewportSize({ width: 390, height: 844 });
      await verifyAccountUi(page, 390, theme);
      await verifyTokenTable(page, seedRow, theme, 'stacked');
      const renewed = await connectDevice(fixture, 'admin', { label: 'MacBook Pro' });
      expect((await (await openExternalMcp(fixture, bearer(renewed.access_token).Authorization)).request('tools/list')).status).toBe(200);
      const refreshed = readPayload(z.array(connectedDeviceSchema), (await fixture.raw(oauthPaths.devices, session.headers)).body)
        .find(device => device.label === 'MacBook Pro');
      if (!refreshed) throw new Error('New login was not added');
      for (const device of [secondaryDevice, refreshed]) {
        expect((await fixture.raw(oauthPaths.devices + '/' + device.id, { ...session.headers, 'If-Match': `"${device.version}"` }, 'DELETE')).status).toBe(200);
      }
      expect((await fixture.raw(oauthPaths.tokens + '/' + seed.token.id, { ...session.headers, 'If-Match': '"1"' }, 'DELETE')).status).toBe(200);
    } finally { await context.close(); }
  });
}

test('external MCP settings export an origin-bound stdio command and link to the English A09', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await page.getByRole('button', { name: 'MCP settings', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'MCP settings' });
    await expect(dialog.getByText(`npx -y @helpra/design login ${fixture.controlOrigin}`)).toBeVisible();
    await dialog.getByRole('tab', { name: 'Codex' }).click();
    const command = dialog.locator('[role="tabpanel"]:visible:not([inert]):not([aria-hidden="true"]) pre:not([inert] pre, [aria-hidden="true"] pre)');
    await expect(command).toContainText(`"--origin", "${fixture.controlOrigin}"`);
    await expect(command).not.toContainText(/hdp_|Bearer/u);
    await dialog.getByRole('link', { name: 'Personal tokens and devices' }).click();
    await expect(page.getByRole('heading', { name: 'Access tokens', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Connected devices', exact: true })).toBeVisible();
  } finally { await context.close(); }
});
