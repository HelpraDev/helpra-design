import { expect, test, type Browser } from '@playwright/test';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { captureErrors, expectExit, gate, pauseExit } from './startup-splash-helpers.js';

let fixture: ExternalEditorFixture;
let browser: Browser;
test.beforeAll(async () => {
  fixture = await externalEditorFixture({ tls: true });
  browser = await fixture.launchBrowser();
});
test.afterAll(async () => { try { await browser?.close(); } finally { await fixture?.close(); } });

for (const { theme, background, path, requests, heading, content } of [
  { theme: 'dark', background: 'rgb(29, 29, 29)', path: 'profile', requests: ['**/api/external/me'],
    heading: 'Profile', content: '#account-profile-name' },
  { theme: 'light', background: 'rgb(232, 227, 218)', path: 'people', requests: ['**/api/external/admin/roles', '**/api/external/admin/users?*'],
    heading: 'People and invitations', content: '.account-employee-list .account-list-item' },
] as const) {
  test(`external ${path} waits for its data and fades in ${theme}`, async () => {
    const context = await browser.newContext({ colorScheme: theme, locale: 'en-US' });
    const page = await context.newPage();
    const errors = captureErrors(page);
    const module = gate();
    const data = requests.map(() => gate());
    try {
      await signIn(page, fixture.controlOrigin, admin.email, admin.password);
      await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
      await page.route(/\/assets\/external-[\w-]+\.js$/, async route => { await module.pending; await route.continue(); });
      const requested = requests.map((path, index) => {
        const received = page.waitForRequest(path);
        return { path, received, delay: data[index] };
      });
      for (const { path, delay } of requested) {
        await page.route(path, async route => { await delay?.pending; await route.continue(); });
      }
      await page.goto(`${fixture.controlOrigin}/settings/${path}`, { waitUntil: 'commit' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('html')).toHaveCSS('background-color', background);
      await expect(page.locator('#root')).toBeEmpty();
      module.release();
      await Promise.all(requested.map(({ received }) => received));

      const splash = page.locator('.startup-splash');
      await expect(splash).toBeVisible();
      await expect(splash).toHaveCSS('background-color', background);
      await expect(page.locator('.account-shell')).toBeHidden();
      await expect(page.locator('.external-start-shell, .canvas-opening-feedback')).toHaveCount(0);
      for (const { path, delay } of requested.slice(0, -1)) {
        const response = page.waitForResponse(path);
        delay?.release();
        await response;
      }
      await expect(splash).toHaveCSS('opacity', '1');
      await pauseExit(page);
      data.at(-1)?.release();
      await expectExit(splash);
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
      await expect(page.locator(content).first()).toBeVisible();
      await expect(page.locator('[data-skeleton-leaving]')).toHaveCount(0);
      await expect(page.locator('.account-shell')).toHaveCSS('background-color', background);
      await splash.evaluate(node => node.getAnimations().forEach(animation => animation.finish()));
      await expect(splash).toBeHidden();
      await page.locator('.account-nav a').filter({ hasText: path === 'profile' ? 'People' : 'Profile' }).first().click();
      await expect(page).toHaveURL(new RegExp(`/settings/${path === 'profile' ? 'people' : 'profile'}$`));
      await expect(splash).toBeHidden();
      expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
    } finally {
      module.release();
      data.forEach(delay => delay.release());
      await context.close();
    }
  });
}

test('external settings navigation is available when the initial profile read stalls', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  const errors = captureErrors(page);
  const profile = gate();
  try {
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    await page.clock.install();
    await page.route('**/api/external/me', async route => { await profile.pending; await route.continue(); }, { times: 1 });
    const requested = page.waitForRequest('**/api/external/me');
    await page.goto(`${fixture.controlOrigin}/settings/profile`);
    await requested;
    const splash = page.locator('.startup-splash');
    await expect(splash).toBeVisible();
    await page.clock.fastForward(15_000);
    await expect(splash).toHaveAttribute('hidden');
    await page.locator('.account-nav a').filter({ hasText: 'People' }).click();
    await expect(page.getByRole('heading', { name: 'People and invitations' })).toBeVisible();
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    profile.release();
    await page.unrouteAll({ behavior: 'wait' });
    await context.close();
  }
});

test('external startup exposes a session failure and retries into the settings route', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  const errors = captureErrors(page);
  try {
    await signIn(page, fixture.controlOrigin, admin.email, admin.password);
    await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    await page.route('**/api/auth/session', route => route.abort('aborted'), { times: 1 });
    await page.goto(fixture.controlOrigin + '/settings/profile');
    await expect(page.getByRole('alert')).toHaveText('Could not reach Helpra Design. Try again.');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('#account-profile-name')).toBeVisible();
    await expect(page.locator('.startup-splash')).toBeHidden();
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    await context.close();
  }
});
