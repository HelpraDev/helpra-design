import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { artboardSchema } from '../../src/contracts/project.js';
import { board, selectedBoards, selectPage, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { expect, test, type DesignScenario } from './fixture.js';
import { applySchema } from './schemas.js';

const a = 'artboard-landing-desktop';
const b = 'artboard-landing-mobile';
const aSource = 'src/landing.html';
const bSource = 'src/landing-mobile.html';
const sharedSource = 'src/live-shared.css';
const initialTitle = 'First version';
const newTitle = 'Latest version';
const draftText = 'My unsaved comment';
const current = (frame: Locator) => frame.locator('[data-preview-layer="current"] iframe');
const heading = (frame: Locator) => current(frame).contentFrame().getByRole('heading');

const html = (title: string, extra = '') =>
  `<!doctype html><html><head><link rel="stylesheet" href="./live-shared.css">${extra}</head><body>
    <h1 data-design-id="heading">${title}</h1><script>window.__HELPRA_SCENARIO_READY__ = true;</script>
  </body></html>`;
const sharedCss = (style: 'normal' | 'italic') =>
  `body { background: var(--hd-semantic-color-background); color: var(--hd-semantic-color-text); } h1 { font-style: ${style}; }`;

async function openFixture(page: Page, design: DesignScenario, theme: 'dark' | 'light') {
  await Promise.all([
    writeFile(join(design.projectRoot, aSource), html(initialTitle)),
    writeFile(join(design.projectRoot, bSource), html('Second artboard')),
    writeFile(join(design.projectRoot, sharedSource), sharedCss('normal')),
    ...['desktop', 'mobile'].map(async (id, index) => {
      const path = join(design.projectRoot, `canvases/landing/pages/main/artboards/${id}/artboard.json`);
      const descriptor = artboardSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      await writeFile(path, JSON.stringify({ ...descriptor, theme, viewport: { width: 420, height: 300 },
        position: { x: 500 * index, y: 0 }, entrypoint: { kind: 'html', path: index ? bSource : aSource } }));
    }),
  ]);
  await setCanvasPreferences(page, theme, 'ru');
  await page.goto(`${design.controlOrigin}/?${new URLSearchParams({
    workingCopyId: design.workingCopyId, canvasId: 'canvas-landing', artboardId: a,
  })}`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name: 'По экрану', exact: true }).click();
  await expect(heading(board(page, a))).toHaveText(initialTitle);
  await expect(heading(board(page, b))).toHaveText('Second artboard');
  await expect(page.locator('.workspace[data-canvas-opening]')).toHaveCount(0);
  await expect(page.locator('[data-preview-entering]')).toHaveCount(0);
}

function camera(page: Page) {
  return page.locator('.canvas-space').evaluate(element => {
    const { a: zoom, e: x, f: y } = new DOMMatrix(getComputedStyle(element).transform);
    return { x, y, zoom };
  });
}

async function moveCamera(page: Page) {
  const before = await camera(page);
  await page.mouse.move(190, 155);
  await page.mouse.wheel(-32, -26);
  await expect.poll(() => camera(page)).not.toEqual(before);
  await page.keyboard.down('Control');
  try { await page.mouse.wheel(0, 16); }
  finally { await page.keyboard.up('Control'); }
  await expect.poll(async () => (await camera(page)).zoom).not.toBe(before.zoom);
  return camera(page);
}

async function measureUpdates(workspace: Locator) {
  await workspace.evaluate((element, firstId) => {
    const probe = { opening: 0, overlap: 0, fades: 0, fadeDuration: '', fadeCurve: '', maxFrames: 0, samples: 0, minOpacity: 1 };
    Object.assign(window, { artboardUpdateProbe: probe });
    const measure = () => {
      if (document.querySelector('.canvas-opening-feedback, .workspace[data-canvas-opening], .workspace[inert]')) probe.opening++;
      const artboard = element.querySelector(`[data-artboard-id="${firstId}"]`);
      const frames = artboard?.querySelectorAll('iframe').length ?? 0;
      probe.maxFrames = Math.max(probe.maxFrames, frames);
      if (artboard?.querySelector('[data-preview-layer="current"]') &&
          artboard.querySelector('[data-preview-layer="staging"]')) probe.overlap++;
    };
    new MutationObserver(measure).observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['data-canvas-opening', 'data-preview-layer', 'data-preview-entering', 'inert'] });
    element.addEventListener('animationstart', event => {
      if (!(event instanceof AnimationEvent) || !(event.target instanceof HTMLElement) ||
          event.animationName !== 'artboard-preview-in') return;
      if (event.target.closest('[data-artboard-id]')?.getAttribute('data-artboard-id') !== firstId) return;
      probe.fades++;
      const style = getComputedStyle(event.target);
      probe.fadeDuration = style.animationDuration;
      probe.fadeCurve = style.animationTimingFunction;
      const incoming = event.target;
      const outgoing = incoming.parentElement?.querySelector('[data-preview-layer="outgoing"]');
      if (!outgoing) return;
      const sample = () => {
        if (!outgoing.isConnected) return;
        probe.samples++;
        probe.minOpacity = Math.min(probe.minOpacity,
          Number(getComputedStyle(incoming).opacity) + Number(getComputedStyle(outgoing).opacity));
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    measure();
  }, a);
}

test('rapid edits retire obsolete buffers while a comment region is being drawn', async ({ page, design }) => {
  await openFixture(page, design, 'dark');
  const frame = board(page, a);
  const second = board(page, b);
  const originalSecond = await current(second).elementHandle();
  if (!originalSecond) throw new Error('Missing neighboring live preview');
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const region = await frame.locator('[data-comment-pick]').boundingBox();
  if (!region) throw new Error('Missing comment region hitbox');
  await page.mouse.move(region.x + 24, region.y + 48);
  await page.mouse.down();
  await page.mouse.move(region.x + 110, region.y + 105, { steps: 4 });
  const outline = frame.locator('.region-rect');
  await expect(outline).toBeVisible();
  const previousOutline = await outline.getAttribute('style');
  const previousCamera = await camera(page);
  await measureUpdates(page.locator('.workspace'));

  const staging = frame.locator('[data-preview-layer="staging"] iframe').contentFrame().getByRole('heading');
  await writeFile(join(design.projectRoot, aSource), html('Intermediate version'));
  await expect(staging).toHaveText('Intermediate version');
  await expect(heading(frame)).toHaveText(initialTitle);
  await writeFile(join(design.projectRoot, aSource), html(newTitle));
  await expect(staging).toHaveText(newTitle);
  await expect(heading(frame)).toHaveText(initialTitle);
  await expect(outline).toHaveAttribute('style', previousOutline ?? '');

  await page.mouse.up();
  await expect(page.locator('.canvas-comment-composer').getByRole('textbox')).toBeFocused();
  await expect(heading(frame)).toHaveText(newTitle);
  await expect(frame.locator('iframe')).toHaveCount(1);
  await expect(page.locator('[data-preview-entering]')).toHaveCount(0);
  expect(await current(second).evaluate((element, original) => element === original, originalSecond)).toBe(true);
  expect(await camera(page)).toEqual(previousCamera);
  expect(await page.evaluate(() => Reflect.get(window, 'artboardUpdateProbe'))).toMatchObject({
    opening: 0, maxFrames: 2, fades: 1,
  });
});

for (const theme of ['dark', 'light'] as const) {
  const reduced = theme === 'light';
  test(`watched artboards update independently in ${theme}${reduced ? ' with reduced motion' : ''}`, async ({ page, design }) => {
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await openFixture(page, design, theme);
    const first = board(page, a);
    const second = board(page, b);
    const adjustedCamera = await moveCamera(page);
    await heading(second).evaluate(element => {
      Object.assign(window, { __persistMarker: 'b-alive' });
      element.setAttribute('data-live-instance', 'b-alive');
    });
    const originalSecondUrl = await current(second).getAttribute('src');

    const tool = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
    await tool.click();
    const target = await heading(first).boundingBox();
    if (!target) throw new Error('Missing live comment target');
    await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
    const draft = page.locator('.canvas-comment-composer').getByRole('textbox', { name: 'Текст комментария' });
    await draft.fill(draftText);
    await draft.press('Home');
    await draft.press('Shift+ArrowRight');
    await draft.press('Shift+ArrowRight');
    await expect(draft).toBeFocused();
    const draftInstance = await draft.evaluateHandle(element => {
      const saved = { element, focusouts: 0 };
      element.addEventListener('focusout', () => { saved.focusouts++; });
      return saved;
    });
    await measureUpdates(page.locator('.workspace'));

    const assertDraft = async () => {
      await expect(draft).toHaveValue(draftText);
      await expect(draft).toBeFocused();
      expect(await draft.evaluate((element, saved) => element === saved.element && saved.focusouts === 0, draftInstance)).toBe(true);
      expect(await draft.evaluate(element => element instanceof HTMLTextAreaElement
        ? [element.selectionStart, element.selectionEnd, element.selectionDirection] : null)).toEqual([0, 2, 'forward']);
      await expect(first).toHaveClass(/\bactive\b/);
      await expect(tool).toHaveAttribute('aria-pressed', 'true');
      expect(await camera(page)).toEqual(adjustedCamera);
    };

    // A adds a private stylesheet. The change in inventory requires rediscovering dependencies.
    await writeFile(join(design.projectRoot, 'src/landing-only.css'), 'h1 { font-weight: 500; }');
    await writeFile(join(design.projectRoot, aSource), html(newTitle, '<link rel="stylesheet" href="./landing-only.css">'));
    await expect(heading(first)).toHaveText(newTitle);
    await expect(first.locator('iframe')).toHaveCount(1);
    await expect(page.locator('[data-preview-entering]')).toHaveCount(0);
    const probe = await page.evaluate(() => Reflect.get(window, 'artboardUpdateProbe'));
    expect(probe).toMatchObject({ opening: 0, maxFrames: 2, fades: reduced ? 0 : 1 });
    expect(probe.overlap).toBeGreaterThan(0);
    if (!reduced) {
      expect(probe).toMatchObject({ fadeDuration: '0.26s', fadeCurve: 'cubic-bezier(0.2, 0, 0, 1)' });
      expect(probe.samples).toBeGreaterThan(0);
      expect(probe.minOpacity).toBeGreaterThan(0.99);
    }
    await expect(first.locator('[data-preview-layer="current"]')).toHaveCSS('opacity', '1');
    await expect(current(first)).toHaveCSS('filter', 'opacity(1)');
    await expect.poll(() => heading(first).evaluate(() => devicePixelRatio)).toBeCloseTo(adjustedCamera.zoom, 4);
    expect(await heading(first).evaluate(() => Math.abs(innerWidth - 420))).toBeLessThanOrEqual(2);

    await expect(current(second)).toHaveAttribute('src', originalSecondUrl ?? '');
    await expect(heading(second)).toHaveAttribute('data-live-instance', 'b-alive');
    expect(await heading(second).evaluate(() => Reflect.get(window, '__persistMarker'))).toBe('b-alive');
    await assertDraft();

    await writeFile(join(design.projectRoot, sharedSource), sharedCss('italic'));
    for (const frame of [first, second]) {
      await expect(heading(frame)).toHaveCSS('font-style', 'italic');
      await expect(frame.locator('iframe')).toHaveCount(1);
    }
    expect(await heading(second).evaluate(() => Reflect.get(window, '__persistMarker'))).toBeUndefined();
    expect(await page.evaluate(() => Reflect.get(window, 'artboardUpdateProbe').opening)).toBe(0);
    await assertDraft();
  });
}

async function holdNextOperation(page: Page, operation: string) {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/operations/${operation}`, async route => {
    await held;
    // The initial request can time out before the test releases the route.
    await route.continue().catch(() => {});
  }, { times: 1 });
  return release;
}

for (const comments of ['settled', 'pending'] as const) {
  test(`an empty page stays interactive during source refresh with ${comments} initial comments`, async ({ page, design }) => {
    const { workingCopyId, contentRevision } = design;
    const { steps: [[created]] } = await design.client.operation('design_batch_topology', {
      workingCopyId, expectedRevision: contentRevision, operationId: 'empty-page-fixture',
      steps: [{ kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Empty page' } }],
    }, applySchema.extend({ steps: z.tuple([z.tuple([z.object({ id: z.string(), entity: z.literal('page') })])]) }));
    await setCanvasPreferences(page, 'dark', 'ru');
    const commentsUrl = '**/api/operations/design_list_comments';
    const releaseComments = comments === 'pending' ? await holdNextOperation(page, 'design_list_comments') : undefined;
    const initialComments = comments === 'pending' ? page.waitForRequest(commentsUrl) : page.waitForResponse(commentsUrl);
    let releaseTopology: (() => void) | undefined;
    try {
      await page.goto(`${design.controlOrigin}/?${new URLSearchParams({ workingCopyId, canvasId: 'canvas-landing', pageId: created.id })}`);
      const initialRead = await initialComments;
      const workspace = page.locator('.workspace');
      await expect(workspace).toHaveAttribute('data-artboard-count', '0');
      await expect(workspace).not.toHaveAttribute('data-canvas-opening');
      await measureUpdates(workspace);
      const before = await camera(page);
      await workspace.focus();
      await expect(workspace).toBeFocused();

      releaseTopology = await holdNextOperation(page, 'design_get_context');
      const requestStarted = page.waitForRequest(request => request.url().endsWith('/design_get_context') &&
        request.postDataJSON()?.detail === 'topology');
      const source = join(design.projectRoot, aSource);
      await writeFile(source, (await readFile(source, 'utf8')) + '\n<!-- Watched edit on the other page -->');
      const request = await requestStarted;
      await workspace.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(workspace).not.toHaveAttribute('inert');
      await expect(workspace).not.toHaveAttribute('data-canvas-opening');
      await expect(page.locator('.canvas-opening-feedback')).toHaveCount(0);
      await expect(workspace).toBeFocused();
      if ('failure' in initialRead) expect(initialRead.failure()).toBeNull();

      releaseTopology();
      expect((await request.response())?.ok()).toBe(true);
      expect(await camera(page)).toEqual(before);
      expect(await page.evaluate(() => Reflect.get(window, 'artboardUpdateProbe').opening)).toBe(0);
    } finally {
      releaseTopology?.();
      releaseComments?.();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('a watched edit preserves multi-selection and an active pencil stroke', async ({ page, design }) => {
  await openFixture(page, design, 'light');
  const frame = board(page, a);
  const adjustedCamera = await moveCamera(page);
  await selectPage(page, 2);
  await writeFile(join(design.projectRoot, aSource), html('Updated with two selected'));
  await expect(heading(frame)).toHaveText('Updated with two selected');
  await expect(frame.locator('iframe')).toHaveCount(1);
  await expect(selectedBoards(page)).toHaveCount(2);
  expect(await camera(page)).toEqual(adjustedCamera);

  await page.getByTestId('tool-pencil').click();
  const paper = await frame.locator('.artboard-paper').boundingBox();
  if (!paper) throw new Error('Missing drawing surface');
  await page.mouse.move(paper.x + 30, paper.y + 52);
  await page.mouse.down();
  await page.mouse.move(paper.x + 90, paper.y + 94, { steps: 4 });
  const stroke = page.getByTestId('pencil-surface').locator('[data-draft-stroke-id]');
  await expect(stroke).toHaveCount(1);
  const path = await stroke.getAttribute('d');
  const id = await stroke.getAttribute('data-draft-stroke-id');
  await writeFile(join(design.projectRoot, aSource), html(newTitle));
  await expect(heading(frame)).toHaveText(newTitle);
  await expect(stroke).toHaveAttribute('d', path ?? '');
  await page.mouse.move(paper.x + 134, paper.y + 128, { steps: 4 });
  await page.mouse.up();
  await expect(stroke).not.toHaveAttribute('d', path ?? '');
  await expect(stroke).toHaveAttribute('data-draft-stroke-id', id ?? '');
  await expect(page.getByTestId('pencil-surface')).toBeVisible();
  expect(await camera(page)).toEqual(adjustedCamera);
});
