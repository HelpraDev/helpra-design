import { expect, test, type Locator } from '@playwright/test';
import { oauthPaths } from '../../src/contracts/external-credentials.js';
import { editorEventPath } from '../../src/contracts/external-editor-events.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { expectTransparentOpenDsControls } from '../ui/open-design-system-header.js';

const board = 'artboard-landing-desktop';

test('keeps an idle Canvas quiet and reuses its live preview after Settings', async ({}, info) => {
  test.setTimeout(150_000);
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US' });
      const origin = fixture.controlOrigin;
      await signIn(page, origin, admin.email, admin.password);
      const control: string[] = [];
      const preview: string[] = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin === origin && url.pathname.startsWith('/api/')) control.push(url.pathname);
        if (url.origin === fixture.previewOrigin && request.resourceType() === 'document') preview.push(url.pathname.split('/').at(-1) ?? '');
      });
      await page.goto(`${origin}/?${new URLSearchParams({ workingCopyId: fixture.a.workingCopyId, artboardId: board })}`);
      const iframe = page.locator(`[data-artboard-id="${board}"] iframe`);
      await expect(iframe.contentFrame().getByText(/Good work starts/i)).toBeVisible();
      await expect.poll(() => control.filter(path => path === editorEventPath).length).toBe(1);
      expect(control.filter(path => /(?:list_projects|list_design_systems|list_recents|editor-catalog)$/.test(path))).toEqual([]);
      await page.waitForTimeout(800);
      const settled = control.length;
      await page.waitForTimeout(60_000);
      const idle = control.slice(settled);
      expect(idle).toEqual([]);

      const node = await iframe.elementHandle();
      const camera = await page.locator('.canvas-space').getAttribute('style');
      const rendered = control.filter(path => path.endsWith('/design_render')).length;
      const documents = preview.length;
      await page.getByRole('button', { name: 'Project menu' }).click();
      await page.getByRole('button', { name: 'Account settings' }).click();
      await expect(page.getByRole('heading', { name: 'Profile' })).toBeVisible();
      await expect(iframe).toBeHidden();
      const started = Date.now();
      await page.goBack();
      await expect(iframe.contentFrame().getByText(/Good work starts/i)).toBeVisible();
      const backMs = Date.now() - started;
      expect(await node?.evaluate(el => el.isConnected)).toBe(true);
      expect(await page.locator('.canvas-space').getAttribute('style')).toBe(camera);
      expect(control.filter(path => path.endsWith('/design_render'))).toHaveLength(rendered);
      expect(preview).toHaveLength(documents);
      await info.attach('quiet-canvas.json', { body: JSON.stringify({ idleHttp60s: idle.length, backMs, repeatedPreviewDocuments: preview.length - documents }), contentType: 'application/json' });
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('redirects a protected, non-JSON 401 to Login in the same document', async ({}, info) => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US' });
      const origin = fixture.controlOrigin;
      await signIn(page, origin, admin.email, admin.password);
      await page.getByTestId('home-account-trigger').click();
      await page.getByRole('link', { name: 'Settings' }).click();
      const navigation = page.getByRole('navigation', { name: 'Account settings' });
      await expect(navigation).toBeVisible();
      await expectTransparent(page.locator('.account-topbar .brand-link'));
      const document = await page.evaluate(() => performance.timeOrigin);
      const protectedUrl = `${origin}${oauthPaths.tokens}`;
      await page.route(protectedUrl, route => route.fulfill({ status: 401, contentType: 'text/plain', body: 'Unauthorized' }), { times: 1 });
      const response = page.waitForResponse(response => response.url() === protectedUrl && response.status() === 401).then(() => Date.now());
      await navigation.getByRole('link', { name: 'Access tokens', exact: true }).click();
      const started = await response;
      await expect(page.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible({ timeout: 800 });
      const delayMs = Date.now() - started;
      expect(delayMs).toBeLessThan(800);
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(document);
      expect(new URL(page.url()).searchParams.get('returnTo')).toBe('/settings/tokens');
      await expect(navigation).toHaveCount(0);
      await expect(page.locator('iframe')).toHaveCount(0);
      await info.attach('login-401.json', { body: JSON.stringify({ delayMs }), contentType: 'application/json' });
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

async function expectTransparent(logo: Locator) {
  await expect(logo).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(logo).toHaveCSS('box-shadow', 'none');
  await expect(logo).toHaveCSS('border-top-style', 'none');
}

async function expectButtonReachable(button: Locator) {
  await expect(button).toBeVisible();
  expect(await button.evaluate(element => {
    const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
    return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight &&
      [.2, .5, .8].every(fraction => element.contains(document.elementFromPoint(left + width * fraction, top + height * .5)));
  })).toBe(true);
}

for (const [language, theme] of [['en', 'dark'], ['ru', 'light']] as const) {
  test(`320 px keeps Home, Canvas controls and Open DS usable in ${language}/${theme}`, async ({}, info) => {
    const fixture = await externalEditorFixture({ tls: true });
    try {
      const fixtureAdmin = await fixture.session('admin');
      const { systemId } = await fixture.success('design_create_design_system', { name: 'Mobile reader with a long name' }, fixtureAdmin.headers);
      await fixture.success('design_touch_recent', { kind: 'design_system', systemId }, fixtureAdmin.headers);
      const browser = await fixture.launchBrowser();
      try {
        const page = await browser.newPage({ locale: language, colorScheme: theme, reducedMotion: 'reduce', viewport: { width: 320, height: 720 } });
        const origin = fixture.controlOrigin;
        let allow = () => {};
        let reached = false;
        const held = new Promise<void>(resolve => { allow = resolve; });
        await page.route('**/api/operations/design_list_recents', async route => {
          reached = true;
          await held;
          await route.continue();
        }, { times: 1 });
        await signIn(page, origin, admin.email, admin.password, language);
        try {
          await expect.poll(() => reached).toBe(true);
          await expect(page.locator('.home-catalog-panels')).toHaveCount(0);
        } finally { allow(); }
        await expect(page.locator('.home-catalog-panels')).toBeVisible();
        await expectTransparent(page.locator('.home-brand'));
        const heading = page.locator('.home-heading');
        const before = await heading.boundingBox();
        await expect(page.locator('.recent-card').first()).toBeVisible();
        expect(await heading.boundingBox()).toEqual(before);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
        await page.screenshot({ path: info.outputPath('home-320.png') });

        await page.goto(`${origin}/?${new URLSearchParams({ workingCopyId: fixture.a.workingCopyId })}`);
        await expectTransparent(page.locator('.brand-home'));
        await expectTransparent(page.getByTestId('ide-status-indicator'));
        const project = page.locator('.project-menu-toggle');
        const exportButton = page.locator('.export-menu-control > button');
        const breadcrumb = page.getByTestId('canvas-breadcrumb');
        await expectButtonReachable(project);
        await expectButtonReachable(exportButton);
        const [navigation, zoom] = await Promise.all([breadcrumb.boundingBox(), page.locator('.zoom-control').boundingBox()]);
        expect(navigation && zoom && navigation.x + navigation.width <= zoom.x).toBe(true);
        await project.click();
        await expect(page.locator('.project-menu')).toBeVisible();
        await page.keyboard.press('Escape');
        await exportButton.click();
        await expect(page.locator('.export-menu')).toBeVisible();
        await page.keyboard.press('Escape');
        await page.screenshot({ path: info.outputPath('canvas-320.png') });

        await page.goto(`${origin}/?${new URLSearchParams({ systemId })}`);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const header = page.locator('.ds-shell-header');
        await page.mouse.move(0, 200);
        await expectTransparentOpenDsControls(header);
        const section = page.locator('#sec-transitions');
        const sample = section.locator('.ds-motion-sample').first();
        await expect(section).toBeAttached();
        const cardWidth = await section.evaluate(el => ({ width: el.clientWidth, scrollWidth: el.scrollWidth }));
        expect(cardWidth.width).toBeGreaterThanOrEqual(270);
        expect(cardWidth.scrollWidth).toBeLessThanOrEqual(cardWidth.width + 1);
        const topics = page.locator('.ds-topics-bar button');
        await topics.click();
        await page.locator('#ds-nav [data-section-target="sec-transitions"]').click();
        await expect(topics).toHaveAttribute('aria-expanded', 'false');
        await expect(sample).toBeInViewport();
        await expect(sample.locator('.ds-motion-dot')).toHaveCSS('transition-duration', '0s');
        await sample.focus();
        await page.keyboard.press('Enter');
        await expect(sample.locator('.ds-motion-dot')).toHaveClass(/is-shifted/);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
        await page.screenshot({ path: info.outputPath('open-ds-320.png') });
        await page.setViewportSize({ width: 1440, height: 960 });
        await expectTransparentOpenDsControls(header);
        await header.screenshot({ path: info.outputPath(`open-ds-header-external-${theme}.png`) });
      } finally { await browser.close(); }
    } finally { await fixture.close(); }
  });
}
