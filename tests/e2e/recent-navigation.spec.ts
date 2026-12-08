import { join } from 'node:path';
import { cp, readFile, writeFile } from 'node:fs/promises';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { expect, test } from './fixture.js';
import { captureErrors, gate } from './startup-splash-helpers.js';
import { applySchema, contextSchema } from './schemas.js';
import { pngLuminanceRange, pngPixel } from './artifact-checks.js';
import { idSchema } from '../../src/contracts/common.js';
import { listRecentsOutputSchema, touchRecentOutputSchema } from '../../src/contracts/recents.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { signIn } from '../fixtures/external-account-browser.js';

const designSystemCatalogItemSchema = z.object({ systemId: idSchema });
const list = (page: Page) => page.locator('.recent-card-title');
const workspace = (page: Page) => page.locator('.workspace');
const system = (page: Page) => page.locator('.ds-shell[data-save-state]');
const homeTitle = (page: Page) => page.locator('.home-heading');
const canvasHeader = (page: Page) => page.locator('.project-switch');
const systemTitle = (page: Page) => page.locator('.ds-shell-system-title');

for (const theme of ['dark', 'light'] as const) {
  test(`navigates through Home, canvas and design system with a painted fade in ${theme}`, async ({ design, page }, info) => {
    const { systemId } = await design.client.operation('design_register_design_system',
      { rootPath: join(design.projectRoot, 'design-system') }, designSystemCatalogItemSchema);
    await design.client.operation('design_set_project_design_system', {
      workingCopyId: design.workingCopyId, designSystemId: systemId, expectedRevision: design.contentRevision,
    }, applySchema);
    await design.client.operation('design_touch_recent', { kind: 'design_system', systemId }, touchRecentOutputSchema);
    await design.client.operation('design_touch_recent', { kind: 'canvas', workingCopyId: design.workingCopyId, canvasId: 'canvas-landing' }, touchRecentOutputSchema);
    const errors = captureErrors(page);
    await page.addInitScript(theme => {
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', theme === 'dark' ? 'ru' : 'en');
      document.addEventListener('animationstart', event => {
        if (event.animationName !== 'editor-screen-out') return;
        const fade = document.getAnimations().find(animation =>
          animation instanceof CSSAnimation && animation.animationName === event.animationName);
        if (!fade) return;
        fade.pause();
        fade.currentTime = 110;
        const timing = fade.effect?.getComputedTiming();
        document.documentElement.dataset.testFade = JSON.stringify([timing?.duration, timing?.progress, event.pseudoElement]);
      });
    }, theme);

    async function checkFade(action: () => Promise<unknown>, name: string, outgoing: Locator, incoming: Locator) {
      await expect(outgoing).toBeVisible();
      const title = await outgoing.boundingBox();
      if (!title) throw new Error('The outgoing title is missing');
      await page.locator('html').evaluate(root => { delete root.dataset.testFade; });
      await action();
      await expect(page.locator('html')).toHaveAttribute('data-test-fade', '[220,0.5,"::view-transition-old(root)"]');
      const frame = await page.screenshot({ path: info.outputPath(`${theme}-${name}.png`) });
      const panel = pngPixel(frame, 4, 130);
      if (theme === 'dark') expect(Math.max(...panel)).toBeLessThan(85);
      else expect(panel).not.toEqual([255, 255, 255]);
      expect(pngLuminanceRange(frame, title)).toBeGreaterThan(24);
      const mark = await page.locator('html').evaluate(root => root.hasAttribute('data-editor-transition'));
      expect(mark).toBe(true);
      await page.evaluate(() => document.getAnimations().forEach(animation => animation.play()));
      await expect(page.locator('html')).not.toHaveAttribute('data-editor-transition');
      await expect(incoming).toBeVisible();
      await expect(incoming).toHaveCSS('opacity', '1');
    }

    await page.goto(design.controlOrigin);
    await expect(list(page)).toHaveCount(2);
    await checkFade(() => page.locator('.recent-card').filter({ has: page.locator('.recent-thumb-canvas') }).click(), 'home-canvas', homeTitle(page), canvasHeader(page));
    await expect(workspace(page)).toHaveCSS('opacity', '1');
    await expect(workspace(page).locator('article.artboard').first()).toBeVisible();
    await expect(page.locator('.editor-center')).toBeFocused();
    await page.locator('.project-menu-toggle').click();
    await checkFade(() => page.locator('.project-menu').getByRole('button', { name: /^(Дизайн-система|Design system)$/ }).click(), 'canvas-system', canvasHeader(page), systemTitle(page));
    await expect(system(page).locator('.ds-workspace')).toHaveCSS('opacity', '1');
    await expect(page.locator('.ds-workspace')).toBeFocused();
    await checkFade(() => page.goBack(), 'system-canvas', systemTitle(page), canvasHeader(page));
    await expect(workspace(page)).toHaveCSS('opacity', '1');
    await checkFade(() => page.locator('.brand-home').click(), 'canvas-home', canvasHeader(page), homeTitle(page));
    await expect(homeTitle(page)).toBeFocused();
    await expect(list(page)).toHaveCount(2);
    await checkFade(() => page.locator('.recent-card').filter({ has: page.locator('.recent-thumb-ds') }).click(), 'home-system', homeTitle(page), systemTitle(page));
    await expect(system(page)).toBeVisible();
    await checkFade(() => page.goBack(), 'system-home', systemTitle(page), homeTitle(page));
    await expect(list(page)).toHaveCount(2);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('html').evaluate(root => { delete root.dataset.testFade; });
    await page.locator('.recent-card').filter({ has: page.locator('.recent-thumb-canvas') }).click();
    await expect(workspace(page)).toBeVisible();
    await expect(workspace(page)).not.toHaveAttribute('data-canvas-opening', /waiting|revealing/);
    await expect(page.locator('html')).not.toHaveAttribute('data-test-fade');
    await expect(page.locator('html')).not.toHaveAttribute('data-editor-transition');

    const breadcrumb = page.getByTestId('canvas-breadcrumb');
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 360 }]) {
      await page.setViewportSize(viewport);
      await breadcrumb.locator('button').click();
      const panel = page.getByTestId('canvas-nav-panel');
      const [pillRect, panelRect] = await Promise.all([breadcrumb.boundingBox(), panel.boundingBox()]);
      if (!pillRect || !panelRect) throw new Error('The navigation panel is missing');
      const gap = panelRect.y - pillRect.y - pillRect.height;
      expect(gap).toBeGreaterThanOrEqual(8);
      expect(gap).toBeLessThanOrEqual(10);
      const toolbar = await page.locator('.editor-toolbar').boundingBox();
      if (!toolbar) throw new Error('The lower canvas toolbar is missing');
      expect(panelRect.y + panelRect.height + 8).toBeLessThanOrEqual(toolbar.y);
      await expect(panel).toHaveCSS('border-top-width', '0px');
      await page.screenshot({ path: info.outputPath(`${theme}-navigation-${viewport.width}.png`) });
      if (viewport.width === 390) {
        const scroller = panel.locator('.canvas-nav-scroll');
        await scroller.hover();
        await page.mouse.wheel(0, 120);
        await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
        await breadcrumb.locator('button').focus();
        await page.keyboard.press('Control+c');
        const toast = page.locator('.toast-stack .global-notice');
        await expect(toast).toContainText(/скопирован|copied/i);
        await expect.poll(async () => (await page.locator('.editor-toolbar').boundingBox())?.y ?? Infinity).toBeLessThan(toolbar.y);
        await expect.poll(async () => {
          const [currentPanel, lifted] = await Promise.all([panel.boundingBox(), page.locator('.editor-toolbar').boundingBox()]);
          return currentPanel && lifted ? lifted.y - currentPanel.y - currentPanel.height : -Infinity;
        }).toBeGreaterThanOrEqual(8);
        await fitWithinCanvas(page, panel);
        await toast.getByRole('button', { name: /Скрыть сообщение|Dismiss message/i }).click();
      }
      await breadcrumb.locator('button').click();
      await fitWithinCanvas(page);
    }
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  });
}

async function fitWithinCanvas(page: Page, panel?: Locator) {
  await page.locator('.zoom-control').getByRole('button', { name: /^(Масштаб|Zoom)$/ }).click();
  await page.getByRole('button', { name: /^(По экрану|Fit screen)$/i }).click();
  const artboards = workspace(page).locator('article.artboard .artboard-paper');
  await expect.poll(async () => {
    const [surface, toolbar, navigator] = await Promise.all([
      workspace(page).boundingBox(), page.locator('.editor-toolbar').boundingBox(), panel?.boundingBox(),
    ]);
    if (!surface || !toolbar || panel && !navigator || !await artboards.count()) return false;
    const bounds = await Promise.all((await artboards.all()).map(frame => frame.boundingBox()));
    return bounds.every(box => box && box.x >= surface.x + 39 && box.x + box.width <= surface.x + surface.width - 39
      && box.y >= surface.y + 79 && box.y + box.height <= toolbar.y - 7
      && (!navigator || box.x >= navigator.x + navigator.width + 11 || box.y >= navigator.y + navigator.height - 1));
  }).toBe(true);
}

test('records deep links and breadcrumb visits and normalizes browser and disk history', async ({ design, page }) => {
  const errors = captureErrors(page);
  const { systemId } = await design.client.operation('design_register_design_system',
    { rootPath: join(design.projectRoot, 'design-system') }, designSystemCatalogItemSchema);
  const { workingCopyId, projectId } = design;
  const old = {
    kind: 'canvas', workingCopyId, projectName: 'Helpra Studio', canvasId: 'canvas-landing',
    canvasName: 'Landing', openedAt: '2024-01-01T00:00:00.000Z',
  };
  const latest = { ...old, projectId, canvasId: 'canvas-app', canvasName: 'Client app', openedAt: '2024-03-01T00:00:00.000Z' };
  const stale = { ...old, projectId, canvasId: 'canvas-admin', canvasName: 'Admin', openedAt: '2024-02-01T00:00:00.000Z' };
  const retired = { ...latest, workingCopyId: 'retired-copy', openedAt: '2024-04-01T00:00:00.000Z' };
  const recentsFile = join(design.stateDir, 'recents.json');
  await design.stop();
  await writeFile(recentsFile, JSON.stringify({ schemaVersion: 1, items: [stale, old, retired, { ...latest, projectId: undefined }] }));
  await design.restart();
  await page.addInitScript(items => {
    const key = 'helpra-design-recents';
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(items));
  }, [retired, { ...latest, projectId: undefined }, old, stale]);
  await page.goto(design.controlOrigin);
  await expect(list(page)).toHaveText(['Client app']);
  const savedInBrowser: unknown = await page.evaluate(() => JSON.parse(localStorage.getItem('helpra-design-recents') ?? '[]'));
  expect(savedInBrowser).toEqual([latest]);
  expect(JSON.parse(await readFile(recentsFile, 'utf8'))).toMatchObject({ schemaVersion: 1, items: [latest] });

  const read = async () => (await design.client.operation('design_list_recents', {}, listRecentsOutputSchema)).items;
  const visit = page.waitForResponse(res => res.url().endsWith('/design_touch_recent') && res.ok());
  await page.goto(design.controlOrigin + '/?' + new URLSearchParams({ workingCopyId, pageId: 'page-landing' }));
  await visit;
  await page.getByTestId('canvas-breadcrumb').locator('button').click();
  await page.locator('.canvas-nav-switch').click();
  await page.locator('.canvas-switch-menu [data-nav-canvas-id="canvas-admin"] .canvas-nav-select').click();
  await expect.poll(read).toMatchObject([{ kind: 'canvas', projectId, canvasId: 'canvas-admin', pageId: 'page-admin' }]);
  await page.locator('.brand-home').click();
  await expect(list(page)).toHaveCount(1);
  await page.locator('.recent-card').click();
  await expect(workspace(page)).toHaveAttribute('data-canvas-id', 'canvas-admin');

  for (let times = 0; times < 2; times++) {
    const touched = page.waitForResponse(res => res.url().endsWith('/design_touch_recent') && res.ok());
    await page.goto(design.controlOrigin + '/?' + new URLSearchParams({ systemId }));
    await expect(system(page)).toBeVisible();
    await touched;
  }
  await expect.poll(read).toMatchObject([{ kind: 'design_system', systemId }, { kind: 'canvas', projectId, canvasId: 'canvas-admin' }]);
  await page.goto(design.controlOrigin);
  await expect(list(page)).toHaveCount(2);
  expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
});

test('returns from a delayed canvas using the keyboard before its response arrives', async ({ design, page }) => {
  const topology = gate();
  const errors = captureErrors(page);
  await design.client.operation('design_touch_recent', {
    kind: 'canvas', workingCopyId: design.workingCopyId, canvasId: 'canvas-landing',
  }, touchRecentOutputSchema);
  await page.route('**/design_get_context', async route => {
    const response = await route.fetch();
    await topology.pending;
    await route.fulfill({ response });
  });
  try {
    await page.goto(design.controlOrigin);
    await expect(page.locator('.startup-splash')).toBeHidden();
    await page.evaluate(() => {
      const root = document.documentElement;
      document.addEventListener('animationstart', event => {
        if (event.animationName !== 'editor-screen-out' || root.dataset.testFirstFade) return;
        const animation = document.getAnimations().find(candidate =>
          candidate instanceof CSSAnimation && candidate.animationName === 'editor-screen-out');
        if (!animation) return;
        animation.pause();
        animation.currentTime = 110;
        root.dataset.testFirstFade = 'paused';
        void animation.finished.then(() => { root.dataset.testFirstFade = 'finished'; },
          () => { root.dataset.testFirstFade = 'cancelled'; });
      });
    });
    const requested = page.waitForRequest('**/design_get_context');
    await page.locator('.recent-card').press('Enter');
    await requested;
    const back = page.locator('.canvas-loading').getByRole('button', { name: /На главный экран|Back to home/ });
    await expect(back).toBeVisible();
    await expect(back).toBeFocused();
    await expect(page.locator('html')).toHaveAttribute('data-test-first-fade', 'paused');
    await page.keyboard.press('Enter');
    await expect(homeTitle(page)).toBeFocused();
    await expect(page.locator('html')).toHaveAttribute('data-test-first-fade', 'cancelled');
    await expect(list(page)).toHaveText(['Landing']);
    topology.release();
    await page.unrouteAll({ behavior: 'wait' });
    await expect(page.locator('.canvas-loading, .canvas-opening-feedback, .workspace')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-editor-transition');
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    topology.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('preserves a confirmed visit when the first Home read returns an older snapshot', async ({ design, page }) => {
  const write = gate();
  const read = gate();
  const snapshotted = gate();
  const errors = captureErrors(page);
  const { systemId } = await design.client.operation('design_register_design_system',
    { rootPath: join(design.projectRoot, 'design-system') }, designSystemCatalogItemSchema);
  await design.client.operation('design_touch_recent', { kind: 'design_system', systemId }, touchRecentOutputSchema);
  await page.route('**/design_touch_recent', async route => { await write.pending; await route.continue(); });
  await page.route('**/design_list_recents', async route => {
    const response = await route.fetch();
    snapshotted.release();
    await read.pending;
    await route.fulfill({ response });
  });
  try {
    const writing = page.waitForRequest('**/design_touch_recent');
    await page.goto(design.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: design.workingCopyId, pageId: 'page-landing' }));
    await writing;
    await page.locator('.brand-home').click();
    await snapshotted.pending;
    write.release();
    await expect(list(page)).toHaveText(['Landing']);
    read.release();
    await expect(list(page)).toHaveCount(2);
    await expect(list(page).first()).toHaveText('Landing');
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  } finally {
    write.release();
    read.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('shows the four latest visits in one row and backfills from history after removal', async ({ design, page }) => {
  const errors = captureErrors(page);
  for (let index = 0; index < 4; index++) {
    const rootPath = join(design.root, 'recent-project-' + index);
    await cp(design.projectRoot, rootPath, { recursive: true, filter: file => !file.endsWith('/.system') });
    const manifestPath = join(rootPath, 'design.manifest.json');
    const manifest = z.looseObject({ projectId: idSchema }).parse(JSON.parse(await readFile(manifestPath, 'utf8')));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, projectId: 'recent-project-' + index, name: 'Recent project ' + index }));
    const { workingCopyId } = await design.client.operation('design_open_project', { rootPath }, contextSchema);
    await design.client.operation('design_touch_recent', { kind: 'canvas', workingCopyId, canvasId: 'canvas-landing' }, touchRecentOutputSchema);
  }
  await page.goto(design.controlOrigin);
  const region = page.locator('.home-recents');
  const cards = region.locator('.recent-card');
  await expect(cards).toHaveCount(4);
  await expect(cards).toContainText(['Recent project 3', 'Recent project 2', 'Recent project 1', 'Recent project 0']);

  const { systemId } = await design.client.operation('design_register_design_system',
    { rootPath: join(design.projectRoot, 'design-system') }, designSystemCatalogItemSchema);
  const touched = page.waitForResponse(res => res.url().endsWith('/design_touch_recent') && res.ok());
  await page.goto(design.controlOrigin + '/?' + new URLSearchParams({ systemId }));
  await touched;
  await expect(system(page)).toBeVisible();
  await page.goBack();
  await expect(cards.first().locator('.recent-thumb-ds')).toBeVisible();
  await expect(cards).toHaveCount(4);
  await expect(cards).toContainText([systemId, 'Recent project 3', 'Recent project 2', 'Recent project 1']);
  expect((await design.client.operation('design_list_recents', {}, listRecentsOutputSchema)).items).toHaveLength(5);
  const grid = region.locator('.recent-grid');
  for (const width of [800, 390, 1024, 1440]) {
    const desktop = width >= 1024;
    await page.setViewportSize({ width, height: desktop ? 1000 : 720 });
    const bounds = await Promise.all((await cards.all()).map(card => card.boundingBox()));
    const first = bounds[0];
    if (!first) throw new Error('The first recent card is missing');
    for (const [index, card] of bounds.entries()) {
      if (!card) throw new Error(`Recent card ${index + 1} is missing`);
      expect(card.y).toBe(first.y);
      expect(card.width).toBeCloseTo(first.width, 0);
      const previous = bounds[index - 1];
      if (previous) expect(card.x).toBeGreaterThan(previous.x + previous.width);
    }
    if (desktop) {
      for (const card of await cards.all()) await expect(card).toBeInViewport({ ratio: 1 });
      continue;
    }
    await expect(grid).toHaveCSS('overflow-x', 'auto');
    await expect(grid).toHaveCSS('scrollbar-width', 'auto');
    expect(await grid.evaluate(node => getComputedStyle(node, '::-webkit-scrollbar-button').display)).toBe('none');
    await expect(cards.first()).toBeInViewport({ ratio: 1 });
    await expect(cards.last()).not.toBeInViewport({ ratio: 1 });
    await grid.evaluate(node => node.scrollTo({ left: node.scrollWidth, behavior: 'instant' }));
    await expect(cards.last()).toBeInViewport({ ratio: 1 });
    const gutter = await grid.evaluate(node => {
      const frame = node.getBoundingClientRect();
      const last = node.querySelector('li:last-child')?.getBoundingClientRect();
      return last ? Math.min(last.top - frame.top, frame.bottom - last.bottom, frame.right - last.right) : 0;
    });
    expect(gutter).toBeGreaterThanOrEqual(5);
    await grid.evaluate(node => node.scrollTo({ left: 0, behavior: 'instant' }));
  }

  await page.locator('.project-row-main').filter({ hasText: 'Recent project 3' }).hover();
  await page.getByRole('button', { name: /^(Убрать из списка|Remove from list): Recent project 3$/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^(Убрать из списка|Remove from list)$/ }).click();
  const surviving = [systemId, 'Recent project 2', 'Recent project 1', 'Recent project 0'];
  await expect(cards).toContainText(surviving);
  await expect(cards).toHaveCount(4);
  await page.reload();
  await expect(cards).toContainText(surviving);
  await expect(cards).toHaveCount(4);
  expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
});

test('backfills external Recents after archiving a design system', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fixture.session('admin');
    await fixture.success('design_touch_recent', {
      kind: 'canvas', workingCopyId: fixture.a.workingCopyId, canvasId: 'canvas-landing',
    }, headers);
    for (let index = 1; index <= 3; index++) {
      const { systemId } = await fixture.success('design_create_design_system', { name: 'Recent system ' + index }, headers);
      await fixture.success('design_touch_recent', { kind: 'design_system', systemId }, headers);
    }
    const latest = await fixture.success('design_create_design_system', { name: 'Recent system 4' }, headers);
    await fixture.success('design_touch_recent', { kind: 'design_system', systemId: latest.systemId }, headers);

    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage();
      const errors = captureErrors(page);
      await signIn(page, fixture.controlOrigin, admin.email, admin.password, 'en');
      await expect(list(page)).toHaveText(['Recent system 4', 'Recent system 3', 'Recent system 2', 'Recent system 1']);
      await fixture.success('design_archive_design_system', {
        systemId: latest.systemId, expectedRevision: latest.contentRevision,
      }, headers);
      await page.reload();
      await expect(list(page)).toHaveText(['Recent system 3', 'Recent system 2', 'Recent system 1', 'Landing']);
      expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('opens the last page from the project catalog after its visit drops out of the four cards', async ({ design, page }) => {
  const errors = captureErrors(page);
  await design.client.operation('design_touch_recent', {
    kind: 'canvas', workingCopyId: design.workingCopyId, canvasId: 'canvas-admin', pageId: 'page-admin',
  }, touchRecentOutputSchema);
  for (let index = 1; index <= 4; index++) {
    const { systemId } = await design.client.operation(
      'design_create_design_system', { name: `System ${index}`, preset: 'blank' }, designSystemCatalogItemSchema,
    );
    await design.client.operation('design_touch_recent', { kind: 'design_system', systemId }, touchRecentOutputSchema);
  }
  const homeRead = page.waitForRequest('**/design_list_recents');
  await page.goto(design.controlOrigin);
  expect((await homeRead).postDataJSON()).toEqual({ limit: 4 });
  await expect(list(page)).toHaveText(['System 4', 'System 3', 'System 2', 'System 1']);
  const projectRead = page.waitForResponse(response => response.url().endsWith('/design_list_recents') &&
    response.request().postDataJSON()?.workingCopyId === design.workingCopyId);
  await page.locator('.project-row-main').filter({ hasText: 'Helpra Studio' }).click();
  expect(await (await projectRead).json()).toMatchObject({
    ok: true, data: { items: [{ canvasId: 'canvas-admin', pageId: 'page-admin' }] },
  });
  await expect(workspace(page)).toHaveAttribute('data-canvas-id', 'canvas-admin');
  await expect(workspace(page).locator('[data-page-id="page-admin"]').first()).toBeVisible();
  expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
});
