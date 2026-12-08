import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { orcaTabMarkerParam } from '../../src/contracts/orca-browser-context.js';
import { findSystemChromium } from '../../src/render/system-chromium.js';
import { admin, controlHost, freePort, launchCli, makeTestAuthority, previewHost, request, stopCli, writeAdminFixture } from '../fixtures/external-network.js';

let directory: string;
let service: ChildProcess | undefined;
let browser: Browser;
let origin: string;
let preview: string;
let ca: string;

test.beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-external-e2e-'));
  const port = await freePort();
  origin = `https://${controlHost}:${port}`;
  preview = `https://${previewHost}:${port}`;
  const stateDir = path.join(directory, 'state');
  const authority = await makeTestAuthority(directory);
  ca = authority.ca;
  const certificate = await authority.issue();
  service = await launchCli(['--external', '--state-dir', stateDir, '--public-origin', origin,
    '--tls-mode', 'pem', '--tls-cert-file', certificate.cert, '--tls-key-file', certificate.key,
    '--bootstrap-admin-file', await writeAdminFixture(directory)]);
  const args = ['--no-proxy-server', `--host-resolver-rules=MAP ${controlHost} 127.0.0.1,MAP ${previewHost} 127.0.0.1`,
    `--ignore-certificate-errors-spki-list=${certificate.spki}`];
  const executablePath = await findSystemChromium();
  browser = executablePath
    ? await chromium.launch({ args, executablePath }).catch(() => chromium.launch({ args }))
    : await chromium.launch({ args });
});

test.afterAll(async () => {
  try { await browser?.close(); }
  finally {
    if (service) await stopCli(service);
    await rm(directory, { recursive: true, force: true });
  }
});

async function enterCredentials(page: Page, language: 'ru' | 'en', password = admin.password): Promise<void> {
  await page.getByLabel('Email', { exact: true }).fill(admin.email);
  await page.getByLabel(language === 'ru' ? 'Пароль' : 'Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: language === 'ru' ? 'Войти' : 'Sign in', exact: true }).click();
}

test('cleans a pasted login URL and omits both Orca markers from the login request', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  const destination = '/settings/profile?tab=account#selection';
  const copied = destination.replace('#', `&${orcaTabMarkerParam}=copied#`);
  try {
    await page.goto(`${origin}/login?${orcaTabMarkerParam}=outer&returnTo=${encodeURIComponent(copied)}`);
    await expect(page.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible();
    const login = new URL(page.url());
    expect(login.searchParams.has(orcaTabMarkerParam)).toBe(false);
    expect(login.searchParams.get('returnTo')).toBe(destination);
    const request = page.waitForRequest(item => item.method() === 'POST' && new URL(item.url()).pathname === '/api/auth/session');
    await enterCredentials(page, 'en');
    expect((await request).postDataJSON().returnTo).toBe(destination);
    await expect(page).toHaveURL(origin + destination);
  } finally { await context.close(); }
});

for (const theme of ['dark', 'light'] as const) {
  test(`A01 ${theme} matches system-helpra and signs the Admin in and out over HTTPS`, async () => {
    const context = await browser.newContext({ colorScheme: theme, locale: 'ru-RU', viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const requests: string[] = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    await page.addInitScript(() => {
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === 'helpra-design.control-token') throw new Error('External page called the legacy key store.');
        return getItem.call(this, key);
      };
    });
    try {
      await page.goto(origin);
      await expect(page).toHaveURL(origin + '/login');
      await expect(page.getByRole('heading', { name: 'Вход в Helpra Design' })).toBeVisible();
      await expect(page.locator('.home-brand svg.home-brand-mark')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(page.locator('.home-brand svg.home-brand-mark')).toHaveCSS('box-shadow', 'none');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.getByText('Пространство команды · design.company.com')).toBeVisible();
      await expect(page.getByText('Доступ только по приглашению администратора')).toBeVisible();
      await expect(page.locator('select, [title]:not([title=""])')).toHaveCount(0);
      const fields = page.locator('form input');
      await expect(fields).toHaveCount(2);
      await expect(fields.first()).toHaveCSS('font-weight', '450');
      await expect(fields.last()).toHaveCSS('font-weight', '450');
      await expect(page.locator('html')).toHaveCSS('background-color', theme === 'dark' ? 'rgb(29, 29, 29)' : 'rgb(232, 227, 218)');
      await expect(page.getByRole('button', { name: 'Войти' })).toHaveCSS('color', 'rgb(255, 255, 255)');
      expect(await page.evaluate(() => getComputedStyle(document.documentElement, '::-webkit-scrollbar-button').display)).toBe('none');
      const form = await page.locator('form').boundingBox();
      expect(form).toMatchObject({ width: 432, x: 504 });
      expect(form?.y).toBeCloseTo(280, 0);
      expect(form?.height).toBeCloseTo(348, 0);
      expect(await page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].filter(font => font.family === 'Inter' && font.status === 'loaded').length;
      })).toBe(2);
      await page.screenshot({ path: `test-results/external-login-a01-${theme}.png`, animations: 'disabled' });

      expect(requests.some(request => request.startsWith('/api/operations') || ['/api/identity', '/api/editor-catalog'].includes(request))).toBe(false);
      await enterCredentials(page, 'ru');
      await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
      await expect(page.getByTestId('home-account-trigger')).toContainText(admin.email);
      const cookie = (await context.cookies()).find(cookie => cookie.name === '__Host-hd_ext_session');
      expect(cookie).toMatchObject({ domain: controlHost, httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
      expect(await context.cookies(preview)).toHaveLength(0);
      expect(await page.evaluate(() => document.cookie)).not.toContain('__Host-hd_ext_session');
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
      await page.getByTestId('home-account-trigger').click();
      await page.getByRole('button', { name: 'Выйти', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Вход в Helpra Design' })).toBeVisible();
      expect((await context.cookies()).some(cookie => cookie.name === '__Host-hd_ext_session')).toBe(false);
      expect(requests).toContain('/api/editor-catalog');
      expect(requests).not.toContain('/api/operations/design_list_projects');
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  });
}

test('keeps an internal settings link, query and fragment across sign-in and reload in English', async () => {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const target = origin + '/settings/profile?tab=account#selection';
  try {
    await page.goto(target);
    await expect(page.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    expect(new URL(page.url()).pathname).toBe('/login');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await enterCredentials(page, 'en', 'wrong password');
    await expect(page.getByRole('alert')).toHaveText('Email or password is incorrect.');
    await enterCredentials(page, 'en');
    await expect(page).toHaveURL(target);
    await expect(page.getByRole('heading', { name: 'Profile' })).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(target);
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await page.getByRole('button', { name: 'Account settings', exact: true }).click();
    await page.getByRole('button', { name: 'Русский' }).click();
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toBeVisible();
    await expect(page.locator('select, [title]:not([title=""])')).toHaveCount(0);
  } finally { await context.close(); }
});

test('rejects an external return URL without issuing a session and accepts a clean retry', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  try {
    await page.goto(origin + '/login?returnTo=' + encodeURIComponent('https://outside.example.test/'));
    await enterCredentials(page, 'en');
    await expect(page.getByRole('alert')).toHaveText(/requested page is unavailable/);
    await expect(page).toHaveURL(origin + '/login');
    expect((await context.cookies()).some(cookie => cookie.name === '__Host-hd_ext_session')).toBe(false);
    await enterCredentials(page, 'en');
    await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
  } finally { await context.close(); }
});

test('serves HEAD for external documents and health without a response body', async () => {
  const port = Number(new URL(origin).port);
  for (const path of ['/', '/login', '/settings/integrations', '/api/health']) {
    const response = await request(port, { path, method: 'HEAD', ca, servername: controlHost, headers: { Host: `${controlHost}:${port}` } });
    expect(response.status, path).toBe(200);
    expect(response.body).toBe('');
  }
});

test('keeps one document and the settings shell under network latency', async () => {
  const context = await browser.newContext({ locale: 'ru-RU' });
  const page = await context.newPage();
  const errors: string[] = [];
  const documents: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(`${message.text()} (${message.location().url})`); });
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents.push(request.url());
  });
  await context.route(origin + '/**', async route => { await delay(100); await route.continue(); });
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (document.querySelector('.external-start-shell')) document.documentElement.dataset.sawBootShell = 'true';
      if (/Checking your session|Провер(?:ка|яем) (?:сеанс|сесси)/i.test(document.body?.textContent ?? '')) {
        document.documentElement.dataset.sawSessionCheck = 'true';
      }
    });
    observer.observe(document, { subtree: true, childList: true, characterData: true });
  });

  try {
    await page.goto(origin + '/login');
    await enterCredentials(page, 'ru');
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await expect(page.locator('html')).not.toHaveAttribute('data-saw-boot-shell', 'true');
    await page.getByTestId('home-account-trigger').click();
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    const nav = page.locator('.account-nav');
    const header = page.locator('.account-topbar');
    await nav.evaluate(node => node.setAttribute('data-original-nav', 'true'));
    await header.evaluate(node => node.setAttribute('data-original-header', 'true'));
    const bounds = await nav.boundingBox();

    for (const [slug, label, heading] of [
      ['people', 'Сотрудники', 'Сотрудники и приглашения'],
      ['roles', 'Роли и права', 'Роли и права'],
      ['projects', 'Доступ к проектам', 'Доступ к проектам'],
      ['integrations', 'Git и почта', 'Git и почта'],
      ['profile', 'Профиль', 'Профиль'],
      ['tokens', 'Токены доступа', 'Токены доступа'],
    ]) {
      await nav.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL(origin + '/settings/' + slug);
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
      await expect(nav).toHaveAttribute('data-original-nav', 'true');
      await expect(header).toHaveAttribute('data-original-header', 'true');
      expect(await nav.boundingBox()).toEqual(bounds);
    }
    await page.goBack();
    await expect(page).toHaveURL(origin + '/settings/profile');
    await page.goForward();
    await expect(page).toHaveURL(origin + '/settings/tokens');
    for (const click of ['control', 'middle']) {
      const opened = context.waitForEvent('page');
      await nav.getByRole('link', { name: 'Профиль', exact: true }).click(click === 'control' ? { modifiers: ['Control'] } : { button: 'middle' });
      const tab = await opened;
      try {
        await expect(tab).toHaveURL(origin + '/settings/profile');
        await expect(tab.getByRole('heading', { name: 'Профиль', exact: true })).toBeVisible();
        await expect(page).toHaveURL(origin + '/settings/tokens');
      } finally { await tab.close(); }
    }
    await nav.getByRole('link', { name: 'Главная', exact: true }).click();
    await page.getByRole('button', { name: 'Добавить', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Открыть существующий', exact: true })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Новый проект', exact: true }).click();
    await page.getByRole('textbox', { name: 'Имя проекта' }).fill('Project for account navigation');
    await page.getByRole('dialog').getByRole('button', { name: 'Создать проект', exact: true }).click();
    await expect(page.locator('.canvas-view')).toBeVisible();
    await page.locator('.project-menu-toggle').click();
    await page.getByRole('button', { name: 'Настройки аккаунта', exact: true }).click();
    await page.getByRole('link', { name: 'Профиль', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Профиль', exact: true })).toBeVisible();
    await page.goBack();
    await expect(page.locator('.canvas-view')).toBeVisible();
    await expect(page.locator('html')).not.toHaveAttribute('data-saw-session-check', 'true');
    expect(documents).toEqual([origin + '/login']);
    expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(1);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
