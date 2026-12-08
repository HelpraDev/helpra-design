import { expect, test, type Page, type Route } from '@playwright/test';
import { readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { externalAccountApi } from '../../src/contracts/external-account.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin, request } from '../fixtures/external-network.js';
import { expectCanvasBreadcrumbNavigation } from '../ui/canvas-breadcrumb.js';
import { expectBottomRightToast } from '../ui/toast-geometry.js';

async function waitForRoute(page: Page, url: string, respond: (route: Route) => Promise<void>) {
  let release = () => {};
  let intercepted = false;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route(target => target.href === url, async route => {
    intercepted = true;
    await wait;
    await respond(route);
  }, { times: 1 });
  const request = () => expect.poll(() => intercepted, { timeout: 8_000, message: new URL(url).pathname }).toBe(true);
  return { request, release };
}

test('uses the whole canvas breadcrumb to toggle navigation in an external session', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
      const project = path.join(fixture.editor.workspace.workspaceRoot, 'projects/project-alpha');
      const source = path.join(project, 'src/landing.html');
      const edited = new Date(Date.now() + 60_000);
      await writeFile(source, (await readFile(source, 'utf8')) + '\n<!-- New external project source -->');
      await utimes(source, edited, edited);
      const catalog = page.waitForResponse(response => new URL(response.url()).pathname === '/api/editor-catalog' && response.ok());
      await signIn(page, fixture.controlOrigin, admin.email, admin.password);
      const body = await (await catalog).text();
      expect(body).toContain(edited.toISOString());
      expect(body).not.toContain(fixture.directory);
      expect(body).not.toContain('projectFolder');
      await page.getByRole('button', { name: 'project-alpha', exact: true }).hover();
      await page.getByRole('button', { name: 'Project information: project-alpha' }).click();
      const info = page.getByRole('dialog', { name: 'project-alpha' });
      await expect(info.locator('dt', { hasText: 'Updated' }).locator('+ dd time')).toHaveAttribute('datetime', edited.toISOString());
      await expect(info).not.toContainText(fixture.directory);
      await page.goto(`${fixture.controlOrigin}/?workingCopyId=${fixture.a.workingCopyId}`);
      await expectCanvasBreadcrumbNavigation(page);
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('Home shows the changed member count without a fresh catalog response', async ({}, info) => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    expect(await fixture.store.access({ action: 'removeMembership', projectKey: fixture.b.projectKey,
      userId: fixture.memberIds.designer, expectedVersion: 1 })).toEqual({ version: null, memberCount: 0 });
    const browser = await fixture.launchBrowser();
    try {
      const origin = fixture.controlOrigin;
      const page = await browser.newPage({ locale: 'en-US', reducedMotion: 'reduce' });
      await signIn(page, origin, admin.email, admin.password);
      const access = page.locator(`[data-working-copy-id="${fixture.b.workingCopyId}"] .project-member-count`);
      await expect(access).toHaveText('0');
      await access.click();
      const catalog = `${origin}/api/editor-catalog`;
      const pending: (() => void)[] = [];
      await page.route(catalog, async route => {
        await new Promise<void>(resolve => pending.push(resolve));
        await route.continue();
      });
      const row = page.locator('.account-member-row').filter({ hasText: 'designer@example.test' });
      const home = page.locator('.account-home-link');
      try {
        await page.getByRole('button', { name: 'Add', exact: true }).click();
        const picker = page.getByRole('dialog');
        await picker.getByRole('radio', { name: /designer@example.test/ }).check();
        await picker.getByRole('button', { name: 'Add', exact: true }).click();
        await expect(row).toBeVisible();
        await home.click();
        await expect(access).toHaveText('1', { timeout: 1000 });
        await access.click();
        await row.getByRole('button', { name: 'Remove project access' }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
        await expect(row).toHaveCount(0);
        await home.click();
        await expect(access).toHaveText('0', { timeout: 1000 });
        await info.attach('member-count.json', { body: JSON.stringify({ counts: [0, 1, 0], catalogResponsesReleased: 0 }), contentType: 'application/json' });
      } finally {
        await page.unroute(catalog);
        for (const release of pending) release();
      }
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('Home opens project access in place and a direct Canvas link shows centered feedback', async ({}, testInfo) => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
      const origin = fixture.controlOrigin;
      await signIn(page, origin, admin.email, admin.password);
      const header = page.locator('.home-topbar');
      for (const theme of ['dark', 'light']) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        for (const selector of ['.home-lang-switch', '.language-trigger', 'button.header-icon-btn', 'a.header-icon-btn', '.ide-status-dot-btn', '.home-account-trigger']) {
          const control = header.locator(selector);
          await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
          await expect(control).toHaveCSS('box-shadow', 'none');
          await expect(control).toHaveCSS('border-top-width', '0px');
        }
        await expect(header.getByTestId('home-mcp-settings-btn')).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await page.screenshot({ path: testInfo.outputPath(`home-${theme}.png`), animations: 'disabled' });
      }
      const row = page.locator(`[data-working-copy-id="${fixture.b.workingCopyId}"]`).filter({ has: page.locator('.project-row-trigger') });
      const trigger = row.locator('.project-row-trigger');
      const access = row.getByRole('button', { name: 'Project access', exact: true });
      await expect(access).toHaveText('1');
      await expect(access).toHaveAttribute('data-tooltip', 'Project access');
      await trigger.click();
      await expect(row.getByRole('link', { name: 'Project access' })).toHaveCount(0);
      await trigger.click();
      const clock = await page.evaluate(() => performance.timeOrigin);
      await access.click();
      await expect(page).toHaveURL(origin + '/settings/projects?project=' + fixture.b.projectKey);
      await expect(page.getByRole('button', { name: 'project-beta', exact: true })).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByRole('button', { name: 'project-alpha', exact: true })).toHaveAttribute('aria-expanded', 'false');
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(clock);
      for (const theme of ['dark', 'light']) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        const header = page.locator('.account-topbar');
        const home = page.locator('.account-home-link');
        const brand = header.getByRole('link', { name: 'Helpra Design', exact: true });
        const signOut = header.getByRole('button', { name: 'Sign out' });
        await expect(header).toHaveCSS('background-color', await page.locator('.account-shell').evaluate(node => getComputedStyle(node).backgroundColor));
        await expect(header).toHaveCSS('box-shadow', 'none');
        await expect(header.locator('.account-menu-chevron')).toBeHidden();
        await expect(header.locator('.external-account-trigger')).toHaveCSS('font-family', /Georgia/);
        const [left, homeBox, right] = await Promise.all([brand.boundingBox(), home.boundingBox(), signOut.boundingBox()]);
        expect(left?.x).toBe(120);
        expect(homeBox?.x).toBe(left?.x);
        expect(right && right.x + right.width).toBe(1320);
      }
      await page.goBack();
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');

      const query = new URLSearchParams({ workingCopyId: fixture.b.workingCopyId });
      const delayed = await waitForRoute(page, origin + '/api/editor-target?' + query, route => route.continue());
      await page.goto(origin + '/?' + query);
      try {
        await delayed.request();
        await expect(page.getByRole('status').filter({ hasText: 'Loading…' })).toHaveCount(1);
        const mark = page.locator('.startup-splash-brand');
        await expect(mark).toBeVisible();
        await expect(mark).toHaveText(/Helpra\s*Design/);
        await expect(mark).toHaveCSS('animation-name', 'startup-splash-breathe');
        const centered = await mark.evaluate(node => {
          const rect = node.getBoundingClientRect();
          return Math.abs(rect.x + rect.width / 2 - innerWidth / 2) < 1 &&
            Math.abs(rect.y + rect.height / 2 - innerHeight / 2) < 1;
        });
        expect(centered).toBe(true);
        await expect(page.locator('.canvas-opening-feedback')).toHaveCount(0);
        await expect(page.locator('.account-skeleton')).toHaveCount(0);
      } finally { delayed.release(); }
      await expect(page.getByRole('region', { name: 'Canvas workspace' })).toBeVisible();
      await expect(page.locator('.startup-splash')).toBeHidden();
      await expect(page.locator('.canvas-opening-feedback')).toHaveCount(0);
      await expect(page.locator('.workspace')).toHaveCSS('background-image', /radial-gradient/);
      await expect(page.locator('.app-header').getByRole('button', { name: 'Account settings' })).toHaveCount(0);
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('Settings uses the canonical header and rails and keeps the old devices URL usable', async ({}, testInfo) => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      const origin = fixture.controlOrigin;
      await signIn(page, origin, admin.email, admin.password);
      await page.goto(`${origin}/settings/devices`);
      await expect(page.getByRole('heading', { name: 'Access tokens', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Connected devices', exact: true })).toBeVisible();
      const nav = page.getByRole('navigation', { name: 'Account settings' });
      await expect(nav.getByRole('link', { name: 'Access tokens' })).toHaveAttribute('aria-current', 'page');
      await expect(nav.getByRole('link', { name: 'Devices' })).toHaveCount(0);
      const routes = ['Profile', 'Access tokens', 'Git and mail', 'People', 'Project access', 'Roles'];
      for (const name of routes) {
        const link = nav.getByRole('link', { name, exact: true });
        await link.click();
        await expect(link).toHaveAttribute('aria-current', 'page');
        await expect.poll(() => page.locator('.account-content').boundingBox()).toMatchObject({ x: 356, width: 728 });
        await expect.poll(() => nav.locator('.account-nav-items a').first().boundingBox()).toMatchObject({ x: 120, y: 193, width: 204, height: 32 });
        await expect(page.locator('.account-skeleton')).toHaveCount(0);
        const header = page.locator('.account-topbar');
        const signOut = header.getByRole('button', { name: 'Sign out' });
        const notes = page.getByRole('complementary', { name: 'Role explanations' });
        await expect(header).toHaveCSS('box-shadow', 'none');
        await expect(header.locator('.account-product-name')).toHaveCSS('font-family', /Georgia/);
        if (name === 'People' || name === 'Project access') {
          await expect(page.locator('.account-shell > aside.account-permission-notes')).toBeVisible();
          await expect(page.locator('.account-employee-list .account-permission-notes, .account-projects .account-permission-notes')).toHaveCount(0);
          const [noteBox, signOutBox, content] = await Promise.all([notes.boundingBox(), signOut.boundingBox(), page.locator('.account-content').boundingBox()]);
          expect(noteBox?.width).toBe(204);
          expect(noteBox?.y).toBe(205);
          expect((noteBox?.x ?? 0) + (noteBox?.width ?? 0)).toBeCloseTo((signOutBox?.x ?? 0) + (signOutBox?.width ?? 0), 0);
          expect(noteBox?.x).toBeGreaterThan((content?.x ?? 0) + (content?.width ?? 0));
        }
        for (const theme of ['dark', 'light']) {
          await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
          if (name === 'Project access') {
            const git = page.getByRole('region', { name: 'Git profile' });
            for (const label of ['Git profile', 'Repository']) {
              const select = git.getByRole('combobox', { name: label, exact: true });
              await expect(select).toBeDisabled();
              await select.hover();
              await expect(select).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
              const box = await select.boundingBox();
              const columnWidth = await select.evaluate(element => element.closest('.account-field')?.getBoundingClientRect().width);
              expect(box?.width).toBeGreaterThanOrEqual(160);
              expect(box?.width).toBe(columnWidth);
            }
            await expect(git.getByRole('link', { name: 'Add profile', exact: true })).toHaveCount(0);
            await page.mouse.move(0, 0);
          }
          await page.screenshot({ path: testInfo.outputPath(`${name.toLowerCase().replaceAll(' ', '-')}-${theme}.png`), animations: 'disabled' });
        }
      }
      const layouts = [
        ['People', '.account-people-layout', '.account-permission-notes'],
        ['Project access', '.account-projects', '.account-permission-notes'],
        ['Roles', '.account-roles-layout > section', '.account-role-editor'],
      ] as const;
      for (const [name, primary, secondary] of layouts) {
        await nav.getByRole('link', { name, exact: true }).click();
        for (const width of [1024, 960, 959, 390]) {
          await page.setViewportSize({ width, height: 800 });
          await expect.poll(async () => {
            const [left, right] = await Promise.all([page.locator(primary).boundingBox(), page.locator(secondary).boundingBox()]);
            if (!left || !right) return false;
            if (width < 960) return right.y >= left.y + left.height;
            return right.x > left.x + left.width && (name === 'Roles' || right.width === 204);
          }, { message: `${name} columns at ${width}px` }).toBe(true);
          await expect.poll(() => page.locator('.account-main').evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
        }
      }
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('keeps one document, settings shell and warm data across external routes', async () => {
  const fixture = await externalEditorFixture({ tls: true, candidateCount: 10 });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 640 } });
      const errors: string[] = [];
      const documents: string[] = [];
      page.on('console', message => { if (message.type() === 'error') errors.push(`${message.text()} (${message.location().url})`); });
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', outgoing => {
        if (outgoing.isNavigationRequest() && outgoing.frame() === page.mainFrame()) documents.push(outgoing.url());
      });
      await page.addInitScript(() => {
        if (window !== window.top) return;
        new MutationObserver(() => {
          if (/checking your session|провер(?:яем|ка) сесси/iu.test(document.body?.textContent ?? '')) {
            document.documentElement.dataset.sawSessionCheck = 'true';
          }
        }).observe(document, { subtree: true, childList: true, characterData: true });
      });
      await page.route('**/api/**', async route => {
        await new Promise(resolve => setTimeout(resolve, 100));
        await route.continue();
      });
      const origin = fixture.controlOrigin;
      await signIn(page, origin, admin.email, admin.password);
      await page.getByTestId('home-account-trigger').click();
      await page.getByRole('link', { name: 'Settings' }).click();
      const nav = page.getByRole('navigation', { name: 'Account settings' });
      await expect(nav).toBeVisible();
      await expect(nav.locator('.account-nav-items a')).toHaveText([
        'Profile', 'Access tokens', 'Git and mail', 'People', 'Project access', 'Roles',
      ]);
      expect(documents).toEqual([origin + '/login']);
      const sidebar = await nav.elementHandle();
      const header = await page.locator('.account-topbar').elementHandle();
      const bounds = await nav.boundingBox();
      const content = page.locator('.account-content-scroll');
      const routes = [
        ['People', 'people', 'People and invitations'],
        ['Roles', 'roles', 'Roles'],
        ['Project access', 'projects', 'Project access'],
        ['Git and mail', 'integrations', 'Git and mail'],
        ['Profile', 'profile', 'Profile'],
        ['Access tokens', 'tokens', 'Access tokens'],
      ] as const;
      for (const [link, path, title] of routes) {
        await nav.getByRole('link', { name: link, exact: true }).click();
        await expect(page).toHaveURL(origin + '/settings/' + path);
        await expect(page.getByRole('heading', { name: title, exact: true }).first()).toBeVisible();
        expect(await sidebar?.evaluate(node => node.isConnected)).toBe(true);
        expect(await header?.evaluate(node => node.isConnected)).toBe(true);
        expect(await nav.boundingBox()).toEqual(bounds);
        if (path === 'people') {
          await expect(page.getByText(admin.name, { exact: true })).toBeVisible();
          await content.evaluate(node => { node.scrollTop = 100; });
          await expect.poll(() => content.evaluate(node => node.scrollTop)).toBe(100);
        }
      }
      const refresh = await waitForRoute(page, origin + externalAccountApi.admin + '/users?offset=0', route => route.continue());
      try {
        await nav.getByRole('link', { name: 'People', exact: true }).click();
        await refresh.request();
        await expect(page.getByText(admin.name, { exact: true })).toBeVisible();
        await expect(page.locator('.account-employee-list .account-skeleton')).toHaveCount(0);
        expect(await content.evaluate(node => node.scrollTop)).toBe(100);
      } finally { refresh.release(); }
      await page.goBack();
      await expect(page).toHaveURL(origin + '/settings/tokens');
      await page.goForward();
      await expect(page.getByRole('heading', { name: 'People and invitations' })).toBeVisible();
      await nav.getByRole('link', { name: 'Home' }).click();
      await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
      await page.getByRole('button', { name: 'project-alpha', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Canvas workspace' })).toBeVisible();
      await page.getByRole('button', { name: 'Project menu' }).click();
      await page.getByRole('button', { name: 'Account settings' }).click();
      await expect(page.getByRole('heading', { name: 'Profile' })).toBeVisible();
      await page.goBack();
      await expect(page.getByRole('region', { name: 'Canvas workspace' })).toBeVisible();
      await page.locator('.app-header > .brand-home').click();
      const systems = page.getByRole('tab', { name: /Design systems/ });
      await systems.click();
      const add = page.getByRole('button', { name: 'Add', exact: true });
      await add.click();
      if (await add.getAttribute('aria-haspopup') === 'menu') {
        await page.getByRole('menuitem', { name: 'Create design system', exact: true }).click();
      }
      const create = page.getByRole('dialog');
      await create.getByLabel('Design system name').fill('Studio system');
      await create.getByRole('button', { name: 'Create design system' }).click();
      await page.locator('.ds-catalog-main').filter({ hasText: 'Studio system' }).click();
      await expect(page.getByRole('button', { name: 'Back to home' })).toBeVisible();
      await page.goBack();
      await expect(systems).toHaveAttribute('aria-selected', 'true');
      expect(documents).toEqual([origin + '/login']);
      expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(1);
      await expect(page.locator('html')).not.toHaveAttribute('data-saw-session-check', 'true');
      expect(errors).toEqual([]);
      expect((await fixture.raw('/login', {}, 'HEAD')).status).toBe(200);
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('renders optimistic role permissions while saving and restores them on a rejected write', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', reducedMotion: 'reduce' });
      const origin = fixture.controlOrigin;
      const rolesPath = origin + externalAccountApi.admin + '/roles';
      await signIn(page, origin, admin.email, admin.password);
      await page.getByTestId('home-account-trigger').click();
      await page.getByRole('link', { name: 'Settings' }).click();
      await page.getByRole('link', { name: 'Roles', exact: true }).click();
      await expect(page.locator('.account-content')).toHaveCSS('animation-name', 'none');
      const row = page.getByRole('button', { name: /Approval reviewer/ });
      const editor = page.getByRole('form', { name: 'Approval reviewer' });
      const permission = editor.getByRole('switch', { name: 'Manage projects', exact: true });
      await row.click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(permission).toHaveAttribute('aria-checked', 'false');
      await permission.click();
      const write = await waitForRoute(page, rolesPath + '/approval-reviewer', route => route.fulfill({
        status: 409, json: { ok: false, error: { code: 'role_conflict' } },
      }));
      try {
        await editor.getByRole('button', { name: 'Save', exact: true }).click();
        await write.request();
        await expect(permission).toHaveAttribute('aria-checked', 'true');
        await expect(row).toBeDisabled();
      } finally { write.release(); }
      await expect(permission).toHaveAttribute('aria-checked', 'false');
      await expect(editor.getByRole('switch', { name: 'Read comments', exact: true })).toHaveAttribute('aria-checked', 'true');
      const toast = page.locator('.account-toast');
      await expect(toast).toContainText('The role changed or is in use');
      await expectBottomRightToast(page, toast);
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('serves HEAD documents and health, with a loopback health exception on the proxy control port', async () => {
  const fixture = await externalEditorFixture();
  try {
    for (const path of ['/', '/login', '/settings/integrations', '/api/health']) {
      const response = await fixture.raw(path, {}, 'HEAD');
      expect(response.status, path).toBe(200);
      expect(response.body, path).toBe('');
    }
    for (const method of ['GET', 'HEAD']) {
      expect((await request(fixture.controlPort, { method, path: '/api/health' })).status).toBe(200);
    }
    expect((await request(fixture.controlPort, { path: '/login' })).status).toBe(403);
  } finally { await fixture.close(); }
});
