import { expect, test, type Browser } from '@playwright/test';
import { setTimeout as delay } from 'node:timers/promises';
import { oauthPaths, oauthTokensSchema, deviceAuthorizationSchema, deviceGrantType } from '../../src/contracts/external-credentials.js';
import { startLoopbackCallback } from '../../src/service/external/client/loopback-callback.js';
import { verifyAccountUi } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { authorizationForm, bearer, browserRequest, codeForm, tokenForm } from '../fixtures/external-oauth.js';

let fixture: ExternalEditorFixture;
let browser: Browser;
test.beforeAll(async () => {
  fixture = await externalEditorFixture({ tls: true });
  browser = await fixture.launchBrowser();
});
test.afterAll(async () => { try { await browser?.close(); } finally { await fixture?.close(); } });

for (const theme of ['dark', 'light'] as const) {
  test(`A06 in ${theme} resumes after login, compares the device code and authorizes only on Allow`, async () => {
    const context = await browser.newContext({ colorScheme: theme, locale: 'ru-RU', viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      const issuer = fixture.controlOrigin;
      const response = await fixture.form(oauthPaths.deviceAuthorization, authorizationForm(issuer, 'MacBook Pro'));
      expect(response.status).toBe(200);
      const { user_code, device_code, verification_uri } = deviceAuthorizationSchema.parse(JSON.parse(response.body));
      await page.goto(verification_uri);
      await expect(page).toHaveURL(/\/login\?returnTo=%2Fdevice/u);
      await page.getByLabel('Email', { exact: true }).fill(fixtureEmail('designer'));
      await page.getByLabel('Пароль', { exact: true }).fill(admin.password);
      await page.getByRole('button', { name: 'Войти', exact: true }).click();
      await expect(page).toHaveURL(verification_uri);
      await page.getByLabel('Код устройства').fill(user_code);
      await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Разрешить доступ CLI и MCP?' })).toBeVisible();
      await expect(page.getByText('Терминал на MacBook Pro')).toBeVisible();
      await expect(page.getByText(fixtureEmail('designer'))).toBeVisible();
      await expect(page.getByText(new URL(issuer).host, { exact: false })).toBeVisible();
      await expect(page.getByText(user_code.replace('-', ' · '))).toBeVisible();
      await verifyAccountUi(page, 1440, theme);
      expect(await page.locator('.cli-consent-card').boundingBox()).toMatchObject({ x: 440, width: 560 });
      await page.screenshot({ path: `test-results/external-w6/A06-${theme}.png`, animations: 'disabled' });
      await page.getByText('Только в пределах ваших прав в каждом проекте.').click();
      await expect(page.getByText(/Выдаваемые права/u)).toBeVisible();
      await page.getByText('Только в пределах ваших прав в каждом проекте.').click();
      const flow = tokenForm(issuer, { grant_type: deviceGrantType, device_code });
      expect(JSON.parse((await fixture.form(oauthPaths.token, flow)).body)).toEqual({ error: 'authorization_pending' });
      await page.setViewportSize({ width: 390, height: 844 });
      await verifyAccountUi(page, 390, theme);
      await page.getByRole('button', { name: 'Разрешить доступ', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Доступ разрешён' })).toBeVisible();
      await expect(page.getByRole('status')).toHaveText(/Вернитесь в терминал/u);
      await expect(page.getByRole('button', { name: 'Закрыть вкладку' })).toBeVisible();
      await delay(5100);
      expect((await fixture.form(oauthPaths.token, flow)).status).toBe(200);
    } finally { await context.close(); }
  });
}

test('A06 opens the literal loopback callback with allow or deny after a PKCE request in English', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    for (const allow of [true, false]) {
      const issuer = fixture.controlOrigin;
      const start = browserRequest(issuer, { label: 'Local terminal' });
      const callback = await startLoopbackCallback(issuer, start.state, new AbortController().signal, async (code, redirect) => {
        const exchanged = await fixture.form(oauthPaths.token, codeForm(issuer, { verifier: start.verifier, redirect }, code, 'api'));
        expect(exchanged.status).toBe(200);
        const tokens = oauthTokensSchema.parse(JSON.parse(exchanged.body));
        const identity = await fixture.raw(oauthPaths.identity, bearer(tokens.access_token));
        expect(JSON.parse(identity.body)).toMatchObject({ ok: true, data: { id: fixture.memberIds.developer } });
      });
      try {
        start.params.set('redirect_uri', callback.redirectUri);
        await page.goto(issuer + oauthPaths.authorize + '?' + start.params.toString());
        if (allow) {
          await page.getByLabel('Email', { exact: true }).fill(fixtureEmail('developer'));
          await page.getByLabel('Password', { exact: true }).fill(admin.password);
          await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        }
        await expect(page.getByRole('heading', { name: 'Allow CLI and MCP access?' })).toBeVisible();
        await expect(page.getByText('Developer', { exact: true })).toBeVisible();
        await expect(page.locator('.cli-confirmation-code')).toHaveCount(0);
        await page.getByRole('button', { name: allow ? 'Allow access' : 'Cancel', exact: true }).click();
        await expect(page.getByRole('heading', { name: allow ? 'You’re signed in to Helpra Design' : 'Sign-in was cancelled' })).toBeVisible();
        await expect(page).toHaveURL(callback.redirectUri);
        expect(await callback.result).toEqual({ kind: allow ? 'success' : 'cancelled' });
      } finally { await callback.close(); }
    }
  } finally { await context.close(); }
});
