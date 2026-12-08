import { cp, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { artboardSchema, canvasSchema, pageSchema } from '../../src/contracts/project.js';
import { expect, fileChange, test, type DesignScenario } from './fixture.js';
import { applySchema, contextSchema } from './schemas.js';
import { pngPixel } from './artifact-checks.js';

const canvasId = 'canvas-landing';
const targetPage = 'page-details';
const emptyPage = 'page-empty-first';
const targetBoard = 'artboard-landing-mobile';
const emptyHeading = /На холсте пока нет макетов|No artboards on this canvas yet/;
const loader = '.canvas-opening-feedback';
const motionSource = 'src/canvas-motion.html';
const originalColor = [68, 100, 140];
const updatedColor = [144, 96, 72];
declare global {
  interface Window { canvasFeedbackEvents: string[] }
}

function gate() {
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

async function seedPages(design: DesignScenario, motionFixture = false) {
  await design.stop();
  const file = (name: string) => join(design.projectRoot, 'canvases/landing', name);
  const read = async (name: string): Promise<unknown> => JSON.parse(await readFile(file(name), 'utf8'));
  const write = (name: string, data: unknown) => writeFile(file(name), JSON.stringify(data));
  const canvas = canvasSchema.parse(await read('canvas.json'));
  const main = pageSchema.parse(await read('pages/main/page.json'));
  const mobileFile = 'pages/main/artboards/mobile/artboard.json';
  const mobile = artboardSchema.parse(await read(mobileFile));
  const firstPages = motionFixture ? [] : ['canvases/landing/empty.json'];
  await write('canvas.json', { ...canvas, pagePaths: [...firstPages, ...canvas.pagePaths, 'canvases/landing/details.json'] });
  if (!motionFixture) await write('empty.json', { ...main, id: emptyPage, name: 'Empty first', order: -1, artboardPaths: [] });
  await write('pages/main/page.json', { ...main, artboardPaths: main.artboardPaths.slice(0, 1) });
  await write('details.json', { ...main, id: targetPage, name: 'Details', order: 1, artboardPaths: ['canvases/landing/' + mobileFile] });
  await write(mobileFile, { ...mobile, pageId: targetPage, ...(motionFixture && {
    background: undefined, entrypoint: { kind: 'html', path: motionSource },
  }) });
  if (motionFixture) await writeFile(join(design.projectRoot, motionSource), `<!doctype html><html><head>
    <style>html{background:linear-gradient(rgb(${originalColor.join(',')}) 90%,transparent 90%) fixed}</style></head>
    <body><h1>Motion fixture</h1><script>window.__HELPRA_SCENARIO_READY__=true</script></body></html>`);
  await design.restart();
}

// Capture insertions, including a heading that React removes before the next Playwright assertion.
async function observeFeedback(page: Page) {
  await page.addInitScript(({ empty, loader }) => {
    const events: string[] = [];
    window.canvasFeedbackEvents = events;
    const emptyText = new RegExp(empty);
    let shownAt = 0;
    new MutationObserver(records => {
      if (document.querySelector('.breadcrumb-page')?.textContent === 'Empty first') events.push('first page');
      for (const record of records) {
        if (record.type === 'attributes' && record.target instanceof Element && record.target.matches(loader + '[data-leaving]')) {
          events.push('fade');
          if (performance.now() - shownAt < 215) events.push('short loader');
        }
        if (record.type === 'characterData' && emptyText.test(record.target.textContent ?? '')) events.push('empty');
        for (const node of record.addedNodes) {
          if (emptyText.test(node.textContent ?? '')) events.push('empty');
          if (!(node instanceof Element)) continue;
          if (node.matches(loader) || node.querySelector(loader)) {
            shownAt = performance.now();
            events.push('loader');
          }
        }
      }
    }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-leaving'] });
  }, { empty: emptyHeading.source, loader });
}

const events = (page: Page) => page.evaluate(() => window.canvasFeedbackEvents);

for (const entry of ['initial', 'direct', 'reload', 'switch', 'empty'] as const) {
  test(`canvas feedback waits for complete topology on ${entry} navigation`, async ({ page, design }) => {
    await seedPages(design);
    await observeFeedback(page);
    const pageId = entry === 'switch' ? 'page-landing' : entry === 'empty' ? emptyPage : targetPage;
    const query = new URLSearchParams({ workingCopyId: design.workingCopyId, canvasId, pageId });
    const url = design.controlOrigin + '/?' + query;
    if (entry === 'reload') {
      await page.goto(url);
      await expect.poll(() => new URL(page.url()).searchParams.get('artboardId')).toBe(targetBoard);
      await expect(page.locator('.startup-content')).not.toHaveAttribute('inert');
      const saved = page.waitForResponse(res => res.url().endsWith('/design_save_ui_state') &&
        res.request().postDataJSON().pageId === targetPage && res.request().postDataJSON().selectedIds.length === 1);
      await page.locator('article.artboard.active .frame-title').press('Escape');
      expect((await saved).ok()).toBe(true);
      await expect.poll(() => new URL(page.url()).searchParams.get('pageId')).toBe(targetPage);
    }
    const held = gate();
    const isHeld = (cursor: unknown) => Boolean(cursor) === (entry !== 'initial');
    const request = page.waitForRequest(req => req.url().endsWith('/design_get_context') && isHeld(req.postDataJSON().cursor));
    await page.route('**/api/operations/design_get_context', async route => {
      const input = route.request().postDataJSON();
      if (input.detail !== 'topology') return route.continue();
      if (isHeld(input.cursor)) await held.pending;
      // The first chunk has every page and the Overview frame. Details arrives in the continuation.
      const response = await route.fetch({ postData: { ...input, limit: 9 } });
      await route.fulfill({ response });
    });
    try {
      if (entry === 'switch') {
        await page.goto(design.controlOrigin);
        await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
        await page.evaluate(target => {
          window.history.pushState(null, '', target);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, url);
      } else if (entry === 'reload') await page.reload();
      else await page.goto(url);
      await request;
      if (entry === 'switch') {
        await expect(page.locator('article[data-artboard-id="artboard-landing-desktop"]')).toBeVisible();
        await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
        expect(await events(page)).not.toContain('empty');
        await page.evaluate(() => { window.canvasFeedbackEvents.length = 0; });
        await page.locator('.canvas-breadcrumb-trigger').click();
        await page.getByTestId('canvas-nav-panel').getByRole('button', { name: 'Details', exact: true }).click();
      }
      const splash = page.locator('.startup-splash');
      if (entry === 'switch') {
        await expect(page.locator(loader + ':not([data-leaving])')).toBeVisible();
      } else {
        await expect(splash).toBeVisible();
        await expect(page.locator(loader)).toHaveCount(0);
      }
      expect(await events(page)).not.toContain('empty');
      if (entry === 'switch') {
        await expect(page.locator('.canvas-nav-artboards')).toHaveAttribute('aria-busy', 'true');
        await expect(page.locator('.canvas-nav-empty')).toHaveCount(0);
        await page.locator('.header-approvals-btn').click();
        await expect(page.locator('.approvals-scroll')).toBeVisible();
        await expect(page.locator('.approvals-empty')).toHaveCount(0);
        await page.setViewportSize({ width: 360, height: 700 });
        await expect.poll(() => page.locator(loader).evaluate(mark => {
          const bounds = mark.getBoundingClientRect();
          const glyph = mark.querySelector('.canvas-opening-mark')?.getBoundingClientRect();
          const surface = document.querySelector('.workspace')?.getBoundingClientRect();
          if (!surface || !glyph) return false;
          const controls = document.querySelectorAll('.canvas-breadcrumb, .canvas-nav-panel, .approvals-panel, .zoom-control');
          const upper = Math.max(...Array.from(controls, control => control.getBoundingClientRect().bottom));
          const lower = document.querySelector('.editor-toolbar')?.getBoundingClientRect().top ?? 0;
          return glyph.width > 0 && glyph.height > 0 && glyph.left >= bounds.left && glyph.right <= bounds.right &&
            glyph.top >= bounds.top && glyph.bottom <= bounds.bottom && bounds.left >= surface.left && bounds.right <= surface.right &&
            bounds.top >= upper && bounds.bottom <= lower && Math.abs(bounds.top + bounds.bottom - upper - lower) < 16;
        })).toBe(true);
      }
      held.release();
      if (entry === 'empty') {
        await expect(page.getByRole('heading', { name: emptyHeading })).toBeVisible();
        await expect(page.locator('.breadcrumb-page')).toHaveText('Empty first');
      } else {
        await expect(page.locator(`article[data-artboard-id="${targetBoard}"]`)).toBeVisible();
        await expect(page.locator('.breadcrumb-page')).toHaveText('Details');
        expect(await events(page)).not.toContain('empty');
        expect(await events(page)).not.toContain('first page');
      }
      await expect(page.locator(loader)).toHaveCount(0);
      await expect(splash).toBeHidden();
      const history = await events(page);
      expect(history).not.toContain('short loader');
      expect(history.filter(event => event === 'loader' || event === 'fade')).toEqual(entry === 'switch' ? ['loader', 'fade'] : []);
    } finally {
      held.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('a failed canvas topology load announces the error without an empty state', async ({ page, design }) => {
  const message = 'Canvas topology unavailable';
  await page.route('**/api/operations/design_get_context', async route => {
    if (route.request().postDataJSON().detail !== 'topology') return route.continue();
    await route.fulfill({ status: 503, json: { ok: false, error: { code: 'internal', message } } });
  });
  await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, canvasId })}`);
  await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
  await expect(page.getByRole('heading', { name: emptyHeading })).toHaveCount(0);
  await expect(page.locator(loader)).toHaveCount(0);
});

test('opening another working copy from Home waits for its own context', async ({ design, page }) => {
  const other = await design.client.operation('design_create_project', {
    operationId: randomUUID(), name: 'Other studio', template: 'empty',
  }, contextSchema);
  await observeFeedback(page);
  await page.goto(design.controlOrigin + '/?workingCopyId=' + other.workingCopyId);
  await expect(page.getByRole('heading', { name: emptyHeading })).toBeVisible();
  await page.locator('.app-header .brand-home').click();
  const project = page.locator(`.project-accordion-item[data-working-copy-id="${design.workingCopyId}"]`);
  await project.locator('.project-row-trigger').click();
  await page.evaluate(() => { window.canvasFeedbackEvents.length = 0; });
  const held = gate();
  await page.route('**/design_get_context', async route => {
    if (route.request().postDataJSON().workingCopyId === design.workingCopyId && route.request().postDataJSON().detail === 'topology')
      await held.pending;
    await route.continue();
  });
  try {
    await project.locator(`[data-home-canvas-id="${canvasId}"] .project-canvas-main`).click();
    await expect(page.locator(loader)).toBeVisible();
    held.release();
    await expect(page.locator('article[data-artboard-id="artboard-landing-desktop"]')).toBeVisible();
    expect(await events(page)).not.toContain('empty');
  } finally {
    held.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

async function readPaperPixel(paper: Locator, heightFraction = 0.8) {
  const bounds = await paper.boundingBox();
  if (!bounds) throw new Error('Artboard paper is offscreen');
  const clip = { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height * heightFraction), width: 1, height: 1 };
  return pngPixel(await paper.page().screenshot({ clip, scale: 'css' }), 0, 0).slice(0, 3);
}

function pausePreviewFade(page: Page, crossFade: boolean) {
  return page.waitForFunction(({ id, crossFade }) => {
    const stack = document.querySelector(`article[data-artboard-id="${id}"] .preview-stack`);
    if (!stack || stack.hasAttribute('data-cross-fade') !== crossFade) return false;
    const animations = stack.getAnimations({ subtree: true }).filter(animation =>
      animation instanceof CSSAnimation && animation.animationName.startsWith('artboard-preview-'));
    if (animations.length !== 2) return false;
    animations.forEach(animation => { animation.pause(); animation.currentTime = 0; });
    return true;
  }, { id: targetBoard, crossFade }, { polling: 'raf' });
}

function seekPreviewFade(paper: Locator, time: number, resume = false) {
  return paper.locator('.preview-stack').evaluate((stack, { time, resume }) => {
    for (const animation of stack.getAnimations({ subtree: true })) {
      if (!(animation instanceof CSSAnimation) || !animation.animationName.startsWith('artboard-preview-')) continue;
      animation.currentTime = time;
      if (resume) animation.play();
    }
    return Array.from(stack.children, element => Number(getComputedStyle(element).opacity));
  }, { time, resume });
}

function expectPixel(actual: number[], expected: number[]) {
  expect(actual).toHaveLength(3);
  expect(Math.max(...expected.map((value, index) => Math.abs(value - (actual[index] ?? 0))))).toBeLessThanOrEqual(3);
}

for (const theme of ['dark', 'light'] as const) {
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    test(`Home, canvas, page and live preview reveals in ${theme} with motion ${reducedMotion}`, async ({ design, page }, info) => {
      await seedPages(design, true);
      await page.addInitScript(theme => localStorage.setItem('helpra-design-ui-theme', theme), theme);
      await page.emulateMedia({ colorScheme: theme, reducedMotion });
      await observeFeedback(page);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      await page.goto(design.controlOrigin);
      const project = page.locator(`.project-accordion-item[data-working-copy-id="${design.workingCopyId}"]`);
      await project.locator('.project-row-trigger').click();

      const topology = gate(), firstDocument = gate(), replacement = gate();
      let previewGate = firstDocument;
      await page.route('**/api/operations/design_get_context', async route => {
        if (route.request().postDataJSON().detail === 'topology') await topology.pending;
        await route.continue();
      });
      const workspace = page.locator('.workspace');
      const transform = () => workspace.locator('.canvas-space').evaluate(space => getComputedStyle(space).transform);
      const nav = page.getByTestId('canvas-nav-panel');
      const select = async (name: string, canvas = false) => {
        if (!await nav.isVisible()) await page.locator('.canvas-breadcrumb-trigger').click();
        if (canvas) await nav.locator('.canvas-nav-switch').click();
        await nav.getByRole('button', { name, exact: true }).click();
      };
      const settled = async (id: string) => {
        await expect(workspace).toHaveAttribute('data-canvas-id', id);
        await expect(workspace.locator('article')).not.toHaveCount(0);
        await expect(workspace).not.toHaveAttribute('data-canvas-opening');
        await expect(workspace).toHaveCSS('opacity', '1');
      };
      try {
        await project.locator(`[data-home-canvas-id="${canvasId}"] .project-canvas-main`).click();
        await expect(page.locator('.canvas-loading')).toBeVisible();
        if (reducedMotion === 'no-preference') {
          const mark = page.locator(loader + ' .canvas-opening-mark');
          await expect(mark).toBeVisible();
          const box = await mark.boundingBox();
          const viewport = page.viewportSize();
          expect(box && box.x + box.width / 2).toBeCloseTo((viewport?.width ?? 0) / 2, 1);
          expect(box && box.y + box.height / 2).toBeCloseTo((viewport?.height ?? 0) / 2, 1);
          await expect(mark).toHaveCSS('background-color', 'rgb(211, 116, 81)');
          const start = page.waitForFunction(() => {
            const surface = document.querySelector('.workspace[data-canvas-opening="revealing"]');
            const space = surface?.querySelector('.canvas-space');
            const leaving = document.querySelector('.canvas-opening-feedback[data-leaving]');
            if (!surface || !space || !leaving) return false;
            const opacity = Number(getComputedStyle(surface).opacity);
            return opacity > 0 && opacity < 1 && getComputedStyle(space).transform;
          }, undefined, { polling: 'raf' });
          topology.release();
          const fitted = await (await start).jsonValue();
          await settled(canvasId);
          expect(await transform()).toBe(fitted);
        } else {
          topology.release();
          await settled(canvasId);
          expect(await workspace.evaluate(surface => surface.getAnimations().length)).toBe(0);
        }
        await expect(page.locator(loader)).toHaveCount(0);
        await page.evaluate(() => { window.canvasFeedbackEvents.length = 0; });
        await select('Administration', true);
        await settled('canvas-admin');
        await select('Landing', true);
        await settled(canvasId);
        expect(await events(page)).toEqual([]);

        await page.route(`${design.previewOrigin}/renders/**`, async route => {
          if (route.request().resourceType() === 'document') await previewGate.pending;
          await route.continue();
        });
        await select('Details');
        const paper = page.locator(`article[data-artboard-id="${targetBoard}"] .artboard-paper`);
        const pending = paper.locator('[data-preview-layer="pending"] iframe');
        await expect(pending).toHaveCSS('opacity', '0');
        const backing = paper.locator('.preview-stack');
        const surface = (await backing.evaluate(element => getComputedStyle(element, '::before').backgroundColor)).match(/\d+/g)?.map(Number) ?? [];
        expectPixel(await readPaperPixel(paper), surface);

        if (reducedMotion === 'no-preference') {
          const revealing = pausePreviewFade(page, false);
          firstDocument.release();
          await revealing;
          expect(await seekPreviewFade(paper, 0)).toEqual([0]);
          expectPixel(await readPaperPixel(paper), surface);
          const [opacity = 0] = await seekPreviewFade(paper, 70);
          expect(opacity).toBeGreaterThan(0);
          expect(opacity).toBeLessThan(1);
          expectPixel(await readPaperPixel(paper), originalColor.map((value, index) => value * opacity + (surface[index] ?? 0) * (1 - opacity)));
          await seekPreviewFade(paper, 220, true);
        } else firstDocument.release();
        await expect(paper.locator('[data-preview-layer="current"]')).toHaveCSS('opacity', '1');
        await expect(paper.locator('[data-preview-entering]')).toHaveCount(0);
        await expect(backing).not.toHaveAttribute('data-preview-backdrop');
        expectPixel(await readPaperPixel(paper), originalColor);
        const transparentPixel = await readPaperPixel(paper, 0.95);
        expect(transparentPixel).not.toEqual(surface);

        previewGate = replacement;
        const change = await fileChange(design.projectRoot, motionSource, source => source.replace(originalColor.join(','), updatedColor.join(',')));
        await design.client.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId: randomUUID(),
          expectedRevision: design.contentRevision, changes: [change], changeScope: { kind: 'project' } }, applySchema);
        await expect(paper.locator('[data-preview-layer="staging"]')).toHaveCSS('opacity', '0');
        expectPixel(await readPaperPixel(paper), originalColor);
        if (reducedMotion === 'no-preference') {
          const revealing = pausePreviewFade(page, true);
          replacement.release();
          await revealing;
          for (const time of [0, 40, 110, 200]) {
            const [oldOpacity = 0, newOpacity = 0] = await seekPreviewFade(paper, time);
            expect(oldOpacity + newOpacity).toBeCloseTo(1, 4);
            expectPixel(await readPaperPixel(paper), originalColor.map((value, index) => value * oldOpacity + (updatedColor[index] ?? 0) * newOpacity));
          }
          await seekPreviewFade(paper, 220, true);
        } else replacement.release();
        await expect(paper.locator('iframe')).toHaveCount(1);
        await expect(paper.locator('[data-preview-entering]')).toHaveCount(0);
        await expect(paper.locator('.preview-host')).toHaveCSS('opacity', '1');
        await expect(paper.locator('.preview-host')).toHaveCSS('will-change', 'auto');
        expectPixel(await readPaperPixel(paper), updatedColor);
        expectPixel(await readPaperPixel(paper, 0.95), transparentPixel);
        expect(await events(page)).toEqual([]);
        expect(errors).toEqual([]);
        await info.attach('settled-preview', { body: await page.screenshot(), contentType: 'image/png' });
      } finally {
        topology.release();
        firstDocument.release();
        replacement.release();
        await page.unrouteAll({ behavior: 'wait' });
      }
    });
  }
}

test('Home waits for its design system catalog, and Open DS waits for its reader', async ({ design, page }) => {
  const rootPath = join(design.root, 'catalog-system');
  await cp(join(design.projectRoot, 'design-system'), rootPath, { recursive: true });
  const system = await design.client.operation('design_register_design_system', { rootPath }, z.object({ name: z.string() }));
  const catalog = gate();
  const reader = gate();
  await page.route('**/design_list_design_systems', async route => { await catalog.pending; await route.continue(); });
  await page.route('**/design_browse_design_system', async route => { await reader.pending; await route.continue(); });
  try {
    await page.goto(design.controlOrigin + '/?view=design-systems');
    const panel = page.locator('.home-catalog-panel[data-active="true"]');
    await expect(page.locator('.startup-splash')).toBeVisible();
    await expect(panel.locator('[data-skeleton-visible]')).toBeHidden();
    await expect(panel.locator('.home-empty-list')).toHaveCount(0);
    catalog.release();
    await panel.locator('.ds-catalog-main').filter({ hasText: system.name }).click();
    await expect(page.locator('.system-loading [data-skeleton-visible]')).toBeVisible();
    await expect(page.locator('.empty-state')).toHaveCount(0);
    reader.release();
    await expect(page.locator('.ds-workspace')).toBeVisible();
  } finally {
    catalog.release();
    reader.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
