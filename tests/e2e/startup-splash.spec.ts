import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { updateStatusPath } from '../../src/contracts/application-update.js';
import { pngPixel } from './artifact-checks.js';
import { expect, test } from './fixture.js';
import { captureErrors, expectExit, gate, pauseExit } from './startup-splash-helpers.js';

const projectList = '**/api/operations/design_list_projects';
const startupModule = /\/assets\/index-[\w-]+\.js$/;
const home = { ru: 'Ваши проекты', en: 'Your projects' };
const loading = { ru: 'Загрузка…', en: 'Loading…' };
const background = { dark: 'rgb(29, 29, 29)', light: 'rgb(232, 227, 218)' };

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`shows a centered brand and fades into interactive Home in ${theme}/${language}`, async ({ design, page }, info) => {
      const errors = captureErrors(page);
      await page.addInitScript(({ theme, language }) => {
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, { theme, language });
      const bundle = gate();
      const projects = gate();
      const recents = gate();
      await page.route(startupModule, async route => { await bundle.pending; await route.continue(); });
      await page.route(projectList, async route => { await projects.pending; await route.continue(); }, { times: 1 });
      await page.route('**/design_list_recents', async route => { await recents.pending; await route.continue(); }, { times: 1 });
      const recentsRequested = page.waitForRequest('**/design_list_recents');

      try {
        await page.goto(design.controlOrigin, { waitUntil: 'commit' });
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.locator('html')).toHaveCSS('background-color', background[theme]);
        await expect(page.locator('#root')).toBeEmpty();
        bundle.release();

        const splash = page.locator('.startup-splash');
        const mark = splash.locator('.startup-splash-brand');
        await expect(splash).toBeVisible();
        await expect(splash).toHaveCSS('background-color', background[theme]);
        await expect(splash).toHaveAttribute('aria-hidden', 'true');
        await expect(page.getByRole('status').filter({ hasText: loading[language] })).toHaveAttribute('aria-live', 'polite');
        await expect(page.getByText(/^(Подключение|Connecting)(…|\.\.\.)$/)).toHaveCount(0);
        await expect(page.locator('.loading-screen, .empty-state')).toHaveCount(0);
        await expect(mark.locator('svg')).toBeVisible();
        await expect(mark).toHaveText(/Helpra\s*Design/);
        await expect(mark).toHaveCSS('animation-name', 'startup-splash-breathe');
        await expect(mark).toHaveCSS('animation-duration', '2.4s');
        const frames = await mark.evaluate(async element => {
          const breath = element.getAnimations().find(animation => animation instanceof CSSAnimation && animation.animationName === 'startup-splash-breathe');
          if (!breath) throw new Error('Missing live splash animation');
          breath.pause();
          await breath.ready;
          const states = [0, 1200].map(time => {
            breath.currentTime = time;
            const { opacity, transform } = getComputedStyle(element);
            return { opacity: Number(opacity), scale: new DOMMatrixReadOnly(transform).a };
          });
          breath.play();
          return states;
        });
        expect(frames[0]).toEqual({ opacity: 1, scale: 1 });
        expect(frames[1]?.opacity).toBeCloseTo(.66, 4);
        expect(frames[1]?.scale).toBeCloseTo(.985, 4);
        const center = await mark.evaluate(node => {
          const rect = node.getBoundingClientRect();
          return [rect.x + rect.width / 2 - innerWidth / 2, rect.y + rect.height / 2 - innerHeight / 2];
        });
        expect(center.every(delta => Math.abs(delta) < 1)).toBe(true);
        const splashImage = await page.screenshot({ path: info.outputPath(`splash-${theme}-${language}.png`) });

        projects.release();
        await recentsRequested;
        await expect(splash).not.toHaveAttribute('hidden');
        await pauseExit(page);
        recents.release();
        await expect(page.getByRole('heading', { name: home[language] })).toBeVisible();
        await expectExit(splash);
        const fadeImage = await page.screenshot();

        await page.getByTestId('home-mcp-settings-btn').click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toBeHidden();
        await expect(page.locator('[data-overlay-exit]')).toHaveCount(0);
        await splash.evaluate(node => node.getAnimations().forEach(animation => animation.finish()));
        await expect(splash).toBeHidden();
        await expect(page.getByRole('status').filter({ hasText: loading[language] })).toHaveCount(0);
        const homeImage = await page.screenshot({ path: info.outputPath(`home-${theme}-${language}.png`) });
        const backgroundPixel = (png: Buffer) => pngPixel(png, 1, 200);
        const expected = backgroundPixel(splashImage);
        const blended = backgroundPixel(fadeImage);
        // Chromium can round a color channel by one when compositing the translucent overlay.
        for (const [channel, value] of expected.entries()) {
          expect(blended[channel]).toBeGreaterThanOrEqual(value - 1);
          expect(blended[channel]).toBeLessThanOrEqual(value + 1);
        }
        expect(backgroundPixel(homeImage)).toEqual(expected);
        expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
      } finally {
        bundle.release();
        projects.release();
        recents.release();
        await page.unrouteAll({ behavior: 'wait' });
      }
    });
  }
}

test('keeps the update offer out of the tab order until Home is ready', async ({ design, page }) => {
  const errors = captureErrors(page);
  const recents = gate();
  await page.route('**/design_list_recents', async route => { await recents.pending; await route.continue(); });
  await page.route(`**${updateStatusPath}`, route => route.fulfill({ json: {
    ok: true, data: { mode: 'self_update', currentVersion: '1.9.0', availableVersion: '1.10.0', phase: 'idle' },
  } }));
  const offer = page.waitForResponse(`**${updateStatusPath}`);
  const splash = page.locator('.startup-splash');
  const toast = page.getByTestId('update-toast');
  try {
    await page.goto(design.controlOrigin);
    await offer;
    await expect(splash).toBeVisible();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-update-layer]')))).toBe(false);
    await expect(page.locator('[data-update-layer]:visible')).toHaveCount(0);
    await expect(splash).toBeVisible();
    recents.release();
    await expect(page.getByRole('heading', { name: home.ru })).toBeVisible();
    await expect(toast).toContainText('v1.10.0');
    const update = toast.getByRole('button', { name: 'Обновить', exact: true });
    await update.focus();
    await expect(update).toBeFocused();
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    recents.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('reveals the Home controls if the initial recents request stalls', async ({ design, page }) => {
  const errors = captureErrors(page);
  const recents = gate();
  await page.clock.install();
  await page.route('**/design_list_recents', async route => { await recents.pending; await route.continue(); });
  try {
    await page.goto(design.controlOrigin);
    const splash = page.locator('.startup-splash');
    await expect(splash).toBeVisible();
    await page.clock.fastForward(15_000);
    await expect(splash).toHaveAttribute('hidden');
    await expect(page.getByRole('heading', { name: home.ru })).toBeVisible();
    await page.getByTestId('home-mcp-settings-btn').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    recents.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('reduced motion keeps the splash static and clears it immediately on a direct canvas route', async ({ design, page }) => {
  const errors = captureErrors(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const projects = gate();
  await page.route(projectList, async route => { await projects.pending; await route.continue(); }, { times: 1 });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
    const splash = page.locator('.startup-splash');
    await expect(splash).toBeVisible();
    await expect(splash).not.toHaveAttribute('hidden');
    const brand = splash.locator('.startup-splash-brand');
    await expect(brand).toHaveCSS('animation-name', 'none');
    await expect(brand).toHaveCSS('opacity', '1');
    await expect(brand).toHaveCSS('transform', 'none');
    await expect(splash).toHaveCSS('transition-duration', '0s');
    projects.release();
    await expect(splash).toBeHidden();
    await expect(page.locator('article.artboard.active')).toBeVisible();
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    projects.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('holds a single splash until the direct canvas topology is ready', async ({ design, page }) => {
  const errors = captureErrors(page);
  const topology = gate();
  await page.route('**/design_get_context', async route => {
    if (route.request().postDataJSON().detail === 'topology') await topology.pending;
    await route.continue();
  });
  const requested = page.waitForRequest(request => request.url().endsWith('/design_get_context') && request.postDataJSON().detail === 'topology');
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
    await requested;
    const splash = page.locator('.startup-splash');
    await expect(splash).toBeVisible();
    await expect(page.locator('.canvas-opening-feedback, .canvas-loading')).toHaveCount(0);
    await pauseExit(page);
    topology.release();
    await expectExit(splash);
    await expect(page.locator('article.artboard.active')).toBeVisible();
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    await expect(page.locator('.canvas-opening-feedback')).toHaveCount(0);
    await splash.evaluate(node => node.getAnimations().forEach(animation => animation.finish()));
    await expect(splash).toBeHidden();
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    topology.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('reveals a direct design system after both its catalog and overview arrive', async ({ design, page }) => {
  const errors = captureErrors(page);
  const rootPath = join(design.root, 'catalog-system');
  await cp(join(design.projectRoot, 'design-system'), rootPath, { recursive: true });
  const { systemId } = await design.client.operation('design_register_design_system', { rootPath }, z.object({ systemId: z.string() }));
  const catalog = gate();
  const docs = gate();
  await page.route('**/design_browse_design_system', async route => { await catalog.pending; await route.continue(); });
  const docsPath = `**/api/design-systems/${encodeURIComponent(systemId)}/docs`;
  await page.route(docsPath, async route => { await docs.pending; await route.continue(); });
  const requested = page.waitForRequest(docsPath);
  try {
    await page.goto(`${design.controlOrigin}/?systemId=${encodeURIComponent(systemId)}`);
    const splash = page.locator('.startup-splash');
    await expect(splash).toBeVisible();
    await expect(page.locator('.system-loading')).toHaveCount(0);
    catalog.release();
    await requested;
    await expect(splash).not.toHaveAttribute('hidden');
    await expect(page.locator('.ds-workspace')).toBeHidden();
    await pauseExit(page);
    docs.release();
    await expectExit(splash);
    await expect(page.locator('.ds-workspace')).toBeVisible();
    await expect(page.locator('.system-loading')).toHaveCount(0);
    await splash.evaluate(node => node.getAnimations().forEach(animation => animation.finish()));
    await expect(splash).toBeHidden();
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    catalog.release();
    docs.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('reveals the retry for a failed design system without leaving a startup overlay', async ({ design, page }) => {
  const errors = captureErrors(page);
  const rootPath = join(design.root, 'catalog-system');
  await cp(join(design.projectRoot, 'design-system'), rootPath, { recursive: true });
  const { systemId } = await design.client.operation('design_register_design_system', { rootPath }, z.object({ systemId: z.string() }));
  await page.route('**/design_browse_design_system', route => route.abort('aborted'), { times: 1 });
  await page.goto(`${design.controlOrigin}/?systemId=${encodeURIComponent(systemId)}`);
  const splash = page.locator('.startup-splash');
  await expect(splash).toBeHidden();
  await page.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(page.locator('.ds-workspace')).toBeVisible();
  await expect(splash).toBeHidden();
  expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
});

test('reveals Home and the error when the initial canvas cannot open', async ({ design, page }) => {
  const errors = captureErrors(page);
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  await page.route('**/design_get_context', route => route.abort('aborted'), { times: 1 });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await expect(page.getByRole('heading', { name: home.en })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Cannot reach the service.' })).toBeVisible();
  await expect(page.locator('.startup-splash')).toBeHidden();
  expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
});

test('does not show or animate a splash when startup completes before the feedback delay', async ({ design, page }) => {
  const errors = captureErrors(page);
  const startup = new Date('2026-01-01T12:00:00Z');
  await page.clock.install({ time: startup });
  await page.clock.pauseAt(new Date(startup.getTime() + 1000));
  await page.goto(design.controlOrigin);
  await expect.poll(() => page.locator('.home-page').count()).toBe(1);
  await page.clock.runFor(500);
  const splash = page.locator('.startup-splash');
  await expect(splash).toBeHidden();
  expect(await splash.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
  expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
});

test('keeps the connection failure alert and retries the failed request', async ({ design, page }) => {
  const errors = captureErrors(page);
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  await page.route(projectList, route => route.abort('aborted'), { times: 1 });
  const failure = page.waitForEvent('requestfailed', request => request.url().endsWith('/design_list_projects'));
  await page.goto(design.controlOrigin);
  expect((await failure).failure()?.errorText).toBe('net::ERR_ABORTED');
  await expect(page.getByText('Could not connect to the service', { exact: true })).toBeVisible();
  const error = page.getByRole('alert').filter({ hasText: 'Cannot reach the service.' });
  const retry = error.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeVisible();
  const recovered = page.waitForResponse(response => response.url().endsWith('/design_list_projects') && response.ok());
  await retry.click();
  await recovered;
  await expect(page.getByRole('heading', { name: home.en })).toBeVisible();
  await expect(error).toBeHidden();
  expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
});
