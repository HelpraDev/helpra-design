import { lstat, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Locator, Page, Request } from '@playwright/test';
import { z } from 'zod';
import { artboardSchema, canvasSchema, pageSchema } from '../../src/contracts/project.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { fitArea } from '../../src/ui/canvasFit.js';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { createComment, threadSchema } from './comments.js';
import { test, expect, type DesignScenario } from './fixture.js';
import { controlReviewEvents } from './review-events.js';
import { renderSchema } from './schemas.js';

const canvasId = 'canvas-landing';
const boardId = 'artboard-landing-desktop';
const canvasPath = 'canvases/landing/canvas.json';
const firstPagePath = 'canvases/landing/pages/main/page.json';
const boardPath = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
const clientArtboardId = 'artboard-app-desktop';

async function allocateLegacyHistory(filename: string) {
  const chunk = Buffer.alloc(1024 * 1024, 0xa5);
  const file = await open(filename, 'wx');
  try { for (let mib = 0; mib < 513; mib++) await file.writeFile(chunk); }
  finally { await file.close(); }
  expect((await lstat(filename)).blocks * 512).toBeGreaterThan(512 * 1024 * 1024);
}

async function addArtboards(root: string, firstPage: boolean) {
  const canvas = canvasSchema.parse(JSON.parse(await readFile(join(root, canvasPath), 'utf8')));
  const first = pageSchema.parse(JSON.parse(await readFile(join(root, firstPagePath), 'utf8')));
  const board = artboardSchema.parse(JSON.parse(await readFile(join(root, boardPath), 'utf8')));
  const pagePath = firstPage ? firstPagePath : 'canvases/landing/pages/main/large-page.json';
  const pageId = firstPage ? first.id : 'page-large';
  const artboardPaths = Array.from({ length: 210 }, (_, index) =>
    `canvases/landing/pages/main/artboards/desktop/extra-${index}.json`);
  await Promise.all(artboardPaths.map((path, index) => writeFile(join(root, path), JSON.stringify({
    ...board, id: `artboard-extra-${index}`, pageId, order: index + 2, position: { x: 3000, y: index * 1000 },
  }))));
  if (firstPage) {
    await writeFile(join(root, pagePath), JSON.stringify({ ...first, artboardPaths: [...first.artboardPaths, ...artboardPaths] }));
  } else {
    await writeFile(join(root, pagePath), JSON.stringify({ ...first, id: pageId, name: 'Extended page', order: first.order + 1, artboardPaths }));
    canvas.pagePaths.push(pagePath);
    await writeFile(join(root, canvasPath), JSON.stringify(canvas));
  }
}

for (const language of ['ru', 'en'] as const) {
  for (const theme of ['dark', 'light'] as const) {
    test(`Home opens a project over the checkpoint quota in ${language} ${theme}`, async ({ design, page }, info) => {
      await design.workspace.ensureSnapshot(design.workingCopyId, design.contentRevision);
      await design.stop();
      const history = join(design.projectRoot, '.system/history');
      const allocation = join(history, 'legacy-history-allocation.bin');
      await allocateLegacyHistory(allocation);
      const savedEntries = (await readdir(history)).sort();
      await addArtboards(design.projectRoot, false);
      await design.restart();
      await setCanvasPreferences(page, theme, language);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.addInitScript(() => {
        const observer = new MutationObserver(() => {
          if (document.querySelector('.toast-card[role="alert"], .global-error[role="alert"]')) {
            document.documentElement.dataset.errorToastSeen = 'true';
          }
        });
        observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['role'] });
      });
      const screenshot = (surface: string) => {
        const name = `${surface}-${language}-${theme}.png`;
        const directory = process.env.DESIGN_CHECKPOINT_SCREENSHOTS;
        return page.screenshot({ path: directory ? join(directory, name) : info.outputPath(name), animations: 'disabled' });
      };
      await page.goto(design.controlOrigin);
      const html = page.locator('html');
      await expect(html).toHaveAttribute('data-theme', theme);
      await expect(html).toHaveAttribute('lang', language);
      const home = page.getByRole('heading', { name: language === 'ru' ? 'Ваши проекты' : 'Your projects' });
      await expect(home).toBeVisible();
      const project = page.locator(`.project-accordion-item[data-working-copy-id="${design.workingCopyId}"]`);
      await project.locator('.project-row-trigger').click();
      const linkedCanvas = project.locator(`[data-home-canvas-id="${canvasId}"] .project-canvas-main`);
      await expect(linkedCanvas).toBeVisible();
      await screenshot('home');
      const topology = page.waitForResponse(response => response.url().endsWith('/design_get_context') &&
        response.request().postDataJSON().detail === 'topology');
      const remaining = page.waitForResponse(response => response.url().endsWith('/api/editor/topology'));
      await linkedCanvas.click();
      const response = await topology;
      expect(response.ok(), (await response.text()).slice(0, 360)).toBe(true);
      const first = await response.json();
      expect(first).toMatchObject({ ok: true, data: { topologyIncomplete: true } });
      expect(first.data).not.toHaveProperty('nextCursor');
      expect((await remaining).ok()).toBe(true);
      const active = page.locator(`article.artboard.active[data-artboard-id="${boardId}"]`);
      await expect(active.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
      const mobile = page.locator('article[data-artboard-id="artboard-landing-mobile"]');
      await expect(mobile.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await screenshot('project');
      await page.getByTestId('canvas-breadcrumb').getByRole('button').click();
      const navigation = page.getByTestId('canvas-nav-panel');
      await navigation.getByRole('button', { name: 'Extended page', exact: true }).click();
      await expect(navigation.locator('[data-nav-artboard-actions="artboard-extra-209"]')).toBeAttached();
      await page.keyboard.press('Escape');
      await page.locator('.brand-home').click();
      await expect(home).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(html).not.toHaveAttribute('data-error-toast-seen');
      expect((await readdir(history)).sort()).toEqual(savedEntries);
      if (language === 'ru' && theme === 'dark') {
        const { workingCopyId, projectId } = design;
        const render = await design.client.operation('design_render', { workingCopyId, artboardId: boardId }, renderSchema);
        expect((await readdir(history)).sort()).toEqual(savedEntries);
        const { renderId, contentRevision, theme, viewport, scenario } = render;
        const body = 'Review the project opened over the automatic checkpoint quota.';
        const thread = await design.client.operation('design_create_comment', {
          workingCopyId, submissionId: randomUUID(), body,
          target: { projectId, artboardId: boardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
          observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
        }, threadSchema);
        expect(thread.messages[0]?.body).toBe(body);
        expect((await readdir(history)).sort()).toEqual([...savedEntries, contentRevision.slice(7)].sort());
      }
    });
  }
}

for (const language of ['ru', 'en'] as const) {
  test(`Home rotates legacy history and displays localized evidence for a resolved discussion in ${language}`, async ({ design, page }, info) => {
    const { projectRoot, workingCopyId } = design;
    await design.workspace.ensureSnapshot(workingCopyId, design.contentRevision, { automatic: true });
    const observed = await design.client.operation('design_render', { workingCopyId, artboardId: boardId }, renderSchema);
    const original = await design.client.operation('design_create_comment', {
      workingCopyId, submissionId: randomUUID(), body: 'Check the landing page button.',
      target: { projectId: design.projectId, artboardId: boardId, kind: 'node', nodeId: 'hero-primary-control' },
      changeScope: { kind: 'artboard', artboardId: boardId },
      observed: { contentRevision: observed.contentRevision, renderId: observed.renderId, theme: observed.theme,
        viewport: observed.viewport, scenario: observed.scenario, scroll: { x: 0, y: 0 } },
    }, threadSchema);
    await writeFile(join(projectRoot, 'src', 'opened-discussion.html'), '<p>Open review revision</p>');
    const next = await design.workspace.revision(workingCopyId);
    await design.workspace.ensureSnapshot(workingCopyId, next.contentRevision, { automatic: true });
    const validation = await design.agent.operation('design_validate', {
      workingCopyId, contentRevision: next.contentRevision, scope: { kind: 'artboard', artboardId: boardId }, artboardIds: [boardId], visual: true,
    }, z.object({ id: z.string(), captureIds: z.array(z.string()) }));
    const addressed = await design.agent.operation('design_mark_addressed', {
      workingCopyId, threadId: original.id, expectedThreadVersion: original.threadVersion, contentRevision: next.contentRevision,
      validationId: validation.id, captureIds: validation.captureIds, summary: 'Addressed the requested change.', limitations: ['No visual replay required.'],
    }, threadSchema);
    const closed = await design.client.operation('design_set_comment_status', {
      workingCopyId, threadId: original.id, expectedThreadVersion: addressed.threadVersion, status: 'resolved',
    }, threadSchema);
    const active = await createComment(design, boardId, 'hero-primary-control');
    const closedPath = join(projectRoot, historyPrefix(original.observed.contentRevision));
    const activePath = join(projectRoot, historyPrefix(active.observed.contentRevision));
    expect(activePath).not.toBe(closedPath);
    for (let index = 0; index < 15; index++) {
      await writeFile(join(projectRoot, 'src', 'recent-checkpoint.html'), `<p>Checkpoint ${index}</p>`);
      const { contentRevision } = await design.workspace.revision(workingCopyId);
      await design.workspace.ensureSnapshot(workingCopyId, contentRevision, { automatic: true });
    }
    await design.stop();
    for (const thread of [original, active]) {
      const { contentRevision } = thread.observed;
      await rm(join(projectRoot, historyPrefix(contentRevision), 'automatic-checkpoint.json'), { force: true });
      await rm(join(projectRoot, '.system/local/checkpoint-leases', contentRevision.slice(7)), { force: true });
    }
    await allocateLegacyHistory(join(closedPath, 'files', 'legacy-allocation.bin'));
    await addArtboards(projectRoot, false);
    await design.restart();
    await setCanvasPreferences(page, 'dark', language);
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    const failures: string[] = [];
    page.on('response', response => { if (response.status() >= 500) failures.push(response.url()); });
    await page.goto(design.controlOrigin);
    const project = page.locator(`.project-accordion-item[data-working-copy-id="${design.workingCopyId}"]`);
    await project.locator('.project-row-trigger').click();
    await project.locator(`[data-home-canvas-id="${canvasId}"] .project-canvas-main`).click();
    const canvas = page.locator(`article.artboard.active[data-artboard-id="${boardId}"]`);
    await expect(canvas.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
    await expect.poll(() => lstat(closedPath).then(() => true, () => false)).toBe(false);
    expect((await lstat(activePath)).isDirectory()).toBe(true);
    await expect(page.getByRole('alert')).toHaveCount(0);

    const link = new URL(design.controlOrigin);
    link.search = new URLSearchParams({ workingCopyId, canvasId, artboardId: boardId, threadId: closed.id }).toString();
    await page.goto(link.toString());
    const detail = page.locator('.canvas-thread-popup .thread-detail');
    await expect(detail.getByText(closed.messages[0]?.body ?? '', { exact: true })).toBeVisible();
    await detail.getByRole('button', { name: language === 'ru' ? 'Контекст и проверка' : 'Context and validation' }).click();
    const warning = language === 'ru' ? 'Для сравнения не сохранился один из снимков исходников.'
      : 'A source snapshot needed for comparison is no longer available.';
    const localizedWarning = detail.getByText(warning, { exact: true });
    await expect(localizedWarning).toBeVisible();
    await localizedWarning.scrollIntoViewIfNeeded();
    await expect(detail.getByText('An immutable source snapshot needed for this discussion diff is unavailable.')).toHaveCount(0);
    await design.client.failure('design_screenshot_comment', { workingCopyId, threadId: closed.id, mode: 'original' },
      404, ['original_capture_unavailable']);
    await expect(page.locator('article[data-artboard-id="artboard-landing-mobile"]').frameLocator('iframe')
      .getByRole('button', { name: 'Start your workspace' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(failures).toEqual([]);
    const directory = process.env.DESIGN_CHECKPOINT_SCREENSHOTS;
    const name = `resolved-rotated-checkpoint-${language}-dark.png`;
    await page.screenshot({ path: directory ? join(directory, name) : info.outputPath(name), animations: 'disabled' });
  });
}

for (const entry of ['direct link without pageId', 'Home'] as const) {
  test(`a large project opens from ${entry} while unrelated topology is pending`, async ({ design, page }) => {
    await design.stop();
    await addArtboards(design.projectRoot, entry === 'Home');
    await design.restart();
    let release = () => {};
    const pending = new Promise<void>(resolve => { release = resolve; });
    const continuation = page.waitForRequest(isTopologyContinuation);
    await page.route(/\/api\/(?:operations\/design_get_context|editor\/topology)$/, async route => {
      if (isTopologyContinuation(route.request())) await pending;
      await route.continue();
    });
    try {
      const query = new URLSearchParams({ workingCopyId: design.workingCopyId, canvasId, artboardId: boardId });
      await page.goto(entry === 'Home' ? design.controlOrigin : `${design.controlOrigin}/?${query}`);
      if (entry === 'Home') {
        const project = page.locator(`.project-accordion-item[data-working-copy-id="${design.workingCopyId}"]`);
        await project.locator('.project-row-trigger').click();
        await project.locator(`[data-home-canvas-id="${canvasId}"] .project-canvas-main`).click();
      }
      const next = await continuation;
      const active = page.locator(`article.artboard.active[data-artboard-id="${boardId}"]`);
      await expect(page.locator('.canvas-loading')).toHaveCount(0);
      await expect(active).toHaveAttribute('data-page-id', 'page-landing');
      await expect(active.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
      if (entry === 'Home') release();
      const workspace = page.locator('.workspace');
      await expect.poll(async () => {
        const [area, frame] = await Promise.all([workspace.boundingBox(), active.boundingBox()]);
        if (!area || !frame) return Infinity;
        return Math.abs(area.x + area.width / 2 - frame.x - frame.width / 2);
      }).toBeLessThan(3);
      release();
      expect((await next.response())?.ok()).toBe(true);
      await expect(active).toHaveClass(/\bactive\b/);
    } finally {
      release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('a concurrent page edit restarts the live editor continuation from Home', async ({ design, page }) => {
  await design.stop();
  await addArtboards(design.projectRoot, false);
  const history = join(design.projectRoot, '.system/history');
  await mkdir(history, { recursive: true });
  const allocation = await open(join(history, 'protected-history.bin'), 'wx');
  try { await allocation.truncate(513 * 1024 * 1024); } finally { await allocation.close(); }
  await design.restart();
  await controlReviewEvents(page, design.workingCopyId);
  await setCanvasPreferences(page, 'dark', 'en');
  await page.goto(design.controlOrigin);
  const project = page.locator(`.project-accordion-item[data-working-copy-id="${design.workingCopyId}"]`);
  await project.locator('.project-row-trigger').click();
  const editedPage = join(design.projectRoot, 'canvases/landing/pages/main/large-page.json');
  await page.route('**/api/editor/topology', async route => {
    const descriptor = pageSchema.parse(JSON.parse(await readFile(editedPage, 'utf8')));
    await writeFile(editedPage, JSON.stringify({ ...descriptor, name: 'Updated page after a concurrent edit' }));
    await route.continue();
  }, { times: 1 });
  const conflict = page.waitForResponse(response => response.url().endsWith('/api/editor/topology') && response.status() === 409);
  const complete = page.waitForResponse(response => response.url().endsWith('/api/editor/topology') && response.ok());
  await project.locator(`[data-home-canvas-id="${canvasId}"] .project-canvas-main`).click();
  expect(await (await conflict).json()).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  expect(await (await complete).json()).toMatchObject({ ok: true, data: { topology: { artboards: expect.any(Array) } } });
  await expect(page.locator(`article.artboard.active[data-artboard-id="${boardId}"]`).frameLocator('iframe')
    .getByRole('button', { name: 'Start your workspace' })).toBeVisible();
  await page.getByTestId('canvas-breadcrumb').getByRole('button').click();
  const navigation = page.getByTestId('canvas-nav-panel');
  await navigation.getByRole('button', { name: 'Updated page after a concurrent edit', exact: true }).click();
  await expect(navigation.locator('[data-nav-artboard-actions="artboard-extra-209"]')).toBeAttached();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const catalogDelay of [8_000, 0]) {
  test(catalogDelay
    ? 'a discussion link reveals its mounted canvas at the navigation deadline while topology is pending'
    : 'a discussion link completes topology and loads its discussion after the navigation deadline', async ({ design, page }) => {
    await design.stop();
    await addArtboards(design.projectRoot, false);
    await design.restart();
    const original = await createComment(design);
    const closed = await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: original.id, status: 'resolved', expectedThreadVersion: original.threadVersion,
    }, threadSchema);
    const catalog = holdRequest();
    const topology = holdRequest();
    const reads: string[] = [];
    await controlReviewEvents(page, design.workingCopyId);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    await page.route('**/api/operations/design_list_projects', async route => {
      await catalog.pending;
      await route.continue();
    }, { times: 1 });
    await page.route(/\/api\/(?:operations\/design_get_context|editor\/topology)$/, async route => {
      if (isTopologyContinuation(route.request())) await topology.pending;
      await route.continue();
    });
    page.on('request', request => {
      if (!request.url().endsWith('/design_list_comments')) return;
      const input = request.postDataJSON();
      if (input.status) reads.push(input.status);
      else if (input.threadId === closed.id) reads.push('linked');
    });
    const projectRead = page.waitForRequest('**/api/operations/design_list_projects');
    const continuation = page.waitForRequest(isTopologyContinuation);
    try {
      const query = new URLSearchParams({ workingCopyId: design.workingCopyId, canvasId, artboardId: boardId, threadId: closed.id });
      await page.goto(`${design.controlOrigin}/?${query}`);
      await projectRead;
      if (catalogDelay) await page.clock.fastForward(catalogDelay);
      catalog.release();
      const next = await continuation;
      const startup = page.locator('.startup-content');
      const workspace = page.locator('.workspace');
      await expect(workspace.locator(`article[data-artboard-id="${boardId}"]`)).toBeAttached();
      await expect(startup).toHaveAttribute('inert', '');
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
      const time = await page.evaluate(() => performance.now());
      expect(time).toBeLessThan(12_000);
      await page.clock.fastForward(Math.ceil(12_050 - time));
      await expect(startup).not.toHaveAttribute('inert');
      await expect(workspace).not.toHaveAttribute('inert');
      await expect(workspace).not.toHaveAttribute('data-canvas-opening', 'waiting');
      await expect(workspace).toHaveCSS('opacity', '1');
      const discussion = page.getByRole('region', { name: 'Обсуждение комментария' });
      await expect(discussion).toHaveCount(0);
      if (!catalogDelay) await page.clock.fastForward(1_950);
      expect(reads).toEqual([]);
      topology.release();
      await page.clock.resume();
      expect((await next.response())?.ok()).toBe(true);
      await expect(discussion).toHaveAttribute('data-thread-id', closed.id);
      await page.locator('.comment-list-toggle').click();
      const archive = page.getByRole('button', { name: 'Закрытые 1', exact: true });
      if (await archive.getAttribute('aria-expanded') === 'false') await archive.click();
      await expect.poll(() => reads).toEqual(['active', 'linked', 'resolved']);
    } finally {
      catalog.release();
      topology.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('a timed out topology continuation leaves the canvas interactive and can be retried', async ({ design, page }) => {
  const held = holdRequest();
  const retry = holdRequest();
  const reads: string[] = [];
  page.on('request', request => {
    if (!request.url().endsWith('/design_list_comments')) return;
    const input = request.postDataJSON();
    reads.push(input.status ?? 'linked');
  });
  try {
    const { continuation, thread } = await openDiscussionWithPendingTopology(design, page, [held, retry]);
    const workspace = page.locator('.workspace');
    const space = workspace.locator('.canvas-space');
    const bounds = await workspace.boundingBox();
    if (!bounds) throw new Error('Expected the released canvas to have bounds');
    const pan = async () => {
      const transform = await space.evaluate(node => getComputedStyle(node).transform);
      await page.mouse.move(bounds.x + bounds.width - 90, bounds.y + bounds.height - 140);
      await page.mouse.wheel(105, 73);
      await expect(space).not.toHaveCSS('transform', transform);
    };
    await pan();
    expect(reads).toEqual([]);
    const failed = page.waitForEvent('requestfailed', request => request === continuation);
    await page.clock.fastForward(34_000);
    const toast = page.getByRole('alert').filter({ hasText: 'Сервис не успел обновить проект' });
    await expect(toast).toBeVisible();
    await failed;
    await expect(workspace).not.toHaveAttribute('inert');
    await pan();
    expect(reads).toEqual([]);

    const restarted = page.waitForRequest(request => request !== continuation && isTopologyContinuation(request));
    await toast.getByRole('button', { name: 'Повторить', exact: true }).click();
    await restarted;
    await expect(workspace).not.toHaveAttribute('inert');
    retry.release();
    await expect(page.getByRole('region', { name: 'Обсуждение комментария' })).toHaveAttribute('data-thread-id', thread.id);
    await expect(toast).toHaveCount(0);
    expect(reads).not.toContain('resolved');
    await page.locator('.comment-list-toggle').click();
    const archive = page.getByRole('button', { name: 'Закрытые 1', exact: true });
    if (await archive.getAttribute('aria-expanded') === 'false') await archive.click();
    await expect.poll(() => [...new Set(reads)]).toEqual(['active', 'linked', 'resolved']);
  } finally {
    held.release();
    retry.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('switching a page after the discussion deadline aborts and replaces the pending topology continuation', async ({ design, page }) => {
  const held = holdRequest();
  try {
    const { continuation } = await openDiscussionWithPendingTopology(design, page, [held]);
    const oldRequestFailed = page.waitForEvent('requestfailed', {
      predicate: request => request === continuation,
      timeout: 10_000,
    });
    const replacement = page.waitForRequest(request => request.url().endsWith('/design_get_context') &&
      request.postDataJSON().workingCopyId === design.workingCopyId &&
      request.postDataJSON().navigationArtboardId === 'artboard-extra-0', { timeout: 10_000 });
    const discussions = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
      response.request().postDataJSON().status === 'active', { timeout: 15_000 });
    await page.locator('.canvas-breadcrumb-trigger').click();
    await page.getByTestId('canvas-nav-panel').getByRole('button', { name: 'Extended page', exact: true }).click();
    const [cancelled, fresh] = await Promise.all([oldRequestFailed, replacement]);
    expect(cancelled.failure()?.errorText).toBe('net::ERR_ABORTED');
    expect((await fresh.response())?.ok()).toBe(true);
    expect((await discussions).ok()).toBe(true);
    await expect(page.locator('article.artboard.active')).toHaveAttribute('data-page-id', 'page-large');
    await expect(page.locator('.workspace')).not.toHaveAttribute('inert');
    await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBeNull();
  } finally {
    held.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('manual pan and zoom after the discussion deadline survive the late topology and linked discussion', async ({ design, page }) => {
  const held = holdRequest();
  try {
    const { continuation, thread } = await openDiscussionWithPendingTopology(design, page, [held]);
    const workspace = page.locator('.workspace');
    const camera = () => workspace.locator('.canvas-space').evaluate(element => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(element).transform);
      return { x: matrix.e, y: matrix.f, zoom: matrix.a };
    });
    const before = await camera();
    const bounds = await workspace.boundingBox();
    if (!bounds) throw new Error('Expected the released canvas to have bounds');
    await page.mouse.move(bounds.x + bounds.width - 90, bounds.y + bounds.height - 140);
    await page.mouse.wheel(115, 72);
    await expect.poll(async () => (await camera()).x).not.toBe(before.x);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -360);
    await page.keyboard.up('Control');
    await expect.poll(async () => (await camera()).zoom).not.toBe(before.zoom);
    const manual = await camera();
    expect(manual.y).not.toBe(before.y);

    held.release();
    expect((await continuation.response())?.ok()).toBe(true);
    await expect(page.getByRole('region', { name: 'Обсуждение комментария' })).toHaveAttribute('data-thread-id', thread.id);
    await expect(workspace.locator('.canvas-space')).toHaveCSS('transform',
      `matrix(${manual.zoom}, 0, 0, ${manual.zoom}, ${manual.x}, ${manual.y})`);
  } finally {
    held.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const targetId of ['artboard-extra-0', 'artboard-extra-209']) {
  test(`opening a discussion on another page replaces the pending topology continuation for ${targetId}`, async ({ design, page }) => {
    const held = holdRequest();
    try {
      const { continuation, emit } = await openDiscussionWithPendingTopology(design, page, [held]);
      const thread = await createComment(design, targetId);
      await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
      await emit({ action: 'created', threadId: thread.id, thread });
      await page.locator('.comment-list-toggle').click();
      const row = page.getByTestId('discussions-panel').locator(`[data-thread-id="${thread.id}"] .discussion-row-body`);
      await expect(row).toBeVisible();
      const replaced = expectTopologyReplacement(page, continuation, targetId);
      await row.click();
      await replaced;
      await expect(page.locator(`article.artboard.active[data-artboard-id="${targetId}"]`)).toBeVisible();
      await expect(page.getByRole('region', { name: 'Обсуждение комментария' })).toHaveAttribute('data-thread-id', thread.id);
    } finally {
      held.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('creating a page awaits the replacement after selecting the new page', async ({ design, page }) => {
  const held = holdRequest();
  const creation = holdRequest();
  const selection = holdRequest();
  try {
    const { continuation } = await openDiscussionWithPendingTopology(design, page, [held, creation, selection]);
    const panel = page.getByTestId('canvas-nav-panel');
    await page.locator('.canvas-breadcrumb-trigger').click();
    const addPage = panel.getByRole('button', { name: 'Новая страница', exact: true });
    const mutated = page.waitForResponse(response => response.url().endsWith('/design_mutate_topology'));
    const replaced = expectTopologyReplacement(page, continuation, boardId);
    const canceledAfterSelection = page.waitForEvent('requestfailed', {
      predicate: request => request !== continuation && isTopologyContinuation(request),
    });
    await addPage.click();
    expect((await mutated).ok()).toBe(true);
    await replaced;
    await expect(panel.getByRole('button', { name: 'Страница 3', exact: true })).toHaveAttribute('aria-current', 'page');
    expect((await canceledAfterSelection).failure()?.errorText).toBe('net::ERR_ABORTED');
    await expect(addPage).toBeDisabled();
    const completed = page.waitForResponse(response => isTopologyContinuation(response.request()) && response.ok());
    selection.release();
    await completed;
    await expect(addPage).toBeEnabled();
    await expect(page.getByText('Изменение сохранено. Не удалось обновить проект.', { exact: true })).toHaveCount(0);
  } finally {
    held.release();
    creation.release();
    selection.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const manualZoom of [false, true]) {
  test(manualZoom ? 'manual zoom cancels deferred artboard selection on the new canvas' :
    'a canvas switch waits for the default artboard before centering it', async ({ design, page }) => {
    const held = holdRequest();
    const next = holdRequest();
    try {
      const { continuation } = await openDiscussionWithPendingTopology(design, page, [held, next]);
      const workspace = page.locator('.workspace');
      const scene = workspace.locator('.canvas-space');
      const camera = () => scene.evaluate(node => getComputedStyle(node).transform);
      const initialCamera = await camera();
      await page.locator('.canvas-breadcrumb-trigger').click();
      const panel = page.getByTestId('canvas-nav-panel');
      await panel.getByRole('button', { name: 'Холсты', exact: true }).click();
      const replaced = expectTopologyReplacement(page, continuation);
      const nextContinuation = page.waitForRequest(isTopologyContinuation);
      await panel.getByRole('button', { name: 'Client app', exact: true }).click();
      await replaced;
      const pending = await nextContinuation;
      const artboard = workspace.locator(`article.artboard[data-artboard-id="${clientArtboardId}"]`);
      await expect(artboard).toHaveCount(0);
      await expect(scene).toHaveCSS('transform', initialCamera);
      if (manualZoom) {
        await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
        await page.getByRole('button', { name: '25%', exact: true }).click();
        await expect(scene).not.toHaveCSS('transform', initialCamera);
      }
      const cameraBeforeCompletion = await camera();
      next.release();
      expect((await pending.response())?.ok()).toBe(true);
      await expect(artboard).toBeVisible();
      if (manualZoom) {
        await expect(artboard).not.toHaveClass(/\bactive\b/);
        await expect(scene).toHaveCSS('transform', cameraBeforeCompletion);
      } else {
        await expect(artboard).toHaveClass(/\bactive\b/);
        await expectCentered(workspace, artboard);
      }
    } finally {
      held.release();
      next.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const action of ['wait', 'zoom', 'choose frame'] as const) {
  test(`a canvas switch with a partial default page respects ${action}`, async ({ design, page }) => {
    const held = holdRequest();
    const destination = holdRequest();
    try {
      const { continuation } = await openDiscussionWithPendingTopology(design, page, [held, destination], seedClientApp);
      const workspace = page.locator('.workspace');
      const scene = workspace.locator('.canvas-space');
      const camera = () => scene.evaluate(node => getComputedStyle(node).transform);
      const originalCamera = await camera();
      await page.locator('.canvas-breadcrumb-trigger').click();
      const panel = page.getByTestId('canvas-nav-panel');
      await panel.getByRole('button', { name: 'Холсты', exact: true }).click();
      const replaced = expectTopologyReplacement(page, continuation);
      const pending = page.waitForRequest(isTopologyContinuation);
      await panel.getByRole('button', { name: 'Client app', exact: true }).click();
      await replaced;
      const next = await pending;
      const preferred = workspace.locator(`article.artboard[data-artboard-id="${clientArtboardId}"]`);
      const probe = workspace.locator('article.artboard[data-artboard-id="artboard-probe-0"]');
      await expect(panel.getByRole('button', { name: 'Probe 0', exact: true })).toBeVisible();
      await expect(preferred).toHaveCount(0);
      await expect(workspace).not.toHaveAttribute('inert');
      await expect(workspace).not.toHaveAttribute('data-canvas-opening', 'waiting');
      await expect(scene).toHaveCSS('transform', originalCamera);
      if (action === 'zoom') {
        const bounds = await workspace.boundingBox();
        if (!bounds) throw new Error('Expected the destination canvas to be visible');
        await page.mouse.move(bounds.x + bounds.width - 90, bounds.y + bounds.height - 140);
        await page.keyboard.down('Control');
        await page.mouse.wheel(0, -280);
        await page.keyboard.up('Control');
        await expect(scene).not.toHaveCSS('transform', originalCamera);
      } else if (action === 'choose frame') {
        await panel.getByRole('button', { name: 'Probe 0', exact: true }).click();
        await expect(probe).toHaveClass(/\bactive\b/);
        await expectCentered(workspace, probe);
      }
      const manualCamera = await camera();

      destination.release();
      expect((await next.response())?.ok()).toBe(true);
      if (action === 'wait') {
        await expect(preferred).toHaveClass(/\bactive\b/);
        await expect(preferred.locator('.artboard-approval-chip')).toHaveAttribute('data-approval-status', 'pending_approval');
        await expectCentered(workspace, preferred);
      } else {
        await expect(panel.getByRole('button', { name: 'app desktop', exact: true })).toBeVisible();
        await expect(preferred).not.toHaveClass(/\bactive\b/);
        if (action === 'choose frame') await expect(probe).toHaveClass(/\bactive\b/);
        await expect(scene).toHaveCSS('transform', manualCamera);
      }
    } finally {
      held.release();
      destination.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

async function expectCentered(workspace: Locator, artboard: Locator) {
  await expect.poll(async () => {
    const [area, canvas, frame] = await Promise.all([
      workspace.evaluate(fitArea), workspace.boundingBox(), artboard.boundingBox(),
    ]);
    if (!canvas || !frame) return Infinity;
    return Math.hypot(
      canvas.x + area.x + area.width / 2 - frame.x - frame.width / 2,
      canvas.y + area.y + area.height / 2 - frame.y - frame.height / 2,
    );
  }).toBeLessThan(3);
}

async function seedClientApp(design: DesignScenario) {
  await design.stop();
  const pagePath = 'canvases/app/pages/main/page.json';
  const desktopPath = 'canvases/app/pages/main/artboards/desktop/artboard.json';
  const read = async (path: string): Promise<unknown> => JSON.parse(await readFile(join(design.projectRoot, path), 'utf8'));
  const app = pageSchema.parse(await read(pagePath));
  const template = artboardSchema.parse(await read(desktopPath));
  const probes = Array.from({ length: 210 }, (_, index) => `canvases/app/pages/main/artboards/desktop/probe-${index}.json`);
  await Promise.all(probes.map((path, index) => writeFile(join(design.projectRoot, path), JSON.stringify({
    ...template, id: `artboard-probe-${index}`, name: `Probe ${index}`, order: index, position: { x: index * 1800, y: 0 },
  }))));
  await writeFile(join(design.projectRoot, pagePath), JSON.stringify({ ...app, artboardPaths: [...probes, ...app.artboardPaths] }));
  await design.restart();
  await design.client.operation('design_set_artboard_approval', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    artboardIds: [clientArtboardId], status: 'pending_approval',
  }, z.object({ reviewSequence: z.number() }));
}

function isTopologyContinuation(request: Request) {
  return request.url().endsWith('/api/editor/topology') ||
    request.url().endsWith('/design_get_context') && Boolean(request.postDataJSON().cursor);
}

function expectTopologyReplacement(page: Page, continuation: Awaited<ReturnType<Page['waitForRequest']>>, artboardId?: string) {
  const aborted = page.waitForEvent('requestfailed', { predicate: request => request === continuation, timeout: 10_000 });
  const read = page.waitForResponse(response => {
    if (!response.url().endsWith('/design_get_context') || !response.ok()) return false;
    const input = response.request().postDataJSON();
    return input.detail === 'topology' && !input.cursor &&
      (artboardId === undefined || input.navigationArtboardId === artboardId);
  }, { timeout: 10_000 });
  return Promise.all([aborted, read]).then(([request]) => {
    expect(request.failure()?.errorText).toBe('net::ERR_ABORTED');
  });
}

async function openDiscussionWithPendingTopology(
  design: DesignScenario, page: Page,
  continuations: ReturnType<typeof holdRequest>[],
  prepare = async (scenario: DesignScenario) => {
    await scenario.stop();
    await addArtboards(scenario.projectRoot, false);
    await scenario.restart();
  },
) {
  await prepare(design);
  const original = await createComment(design);
  const thread = await design.client.operation('design_set_comment_status', {
    workingCopyId: design.workingCopyId, threadId: original.id, status: 'resolved', expectedThreadVersion: original.threadVersion,
  }, threadSchema);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  let continuationIndex = 0;
  await page.route(/\/api\/(?:operations\/design_get_context|editor\/topology)$/, async route => {
    if (isTopologyContinuation(route.request())) await continuations[continuationIndex++]?.pending;
    await route.continue().catch(() => {});
  });
  const pending = page.waitForRequest(isTopologyContinuation);
  const query = new URLSearchParams({ workingCopyId: design.workingCopyId, canvasId, artboardId: boardId, threadId: thread.id });
  await page.goto(`${design.controlOrigin}/?${query}`);
  const continuation = await pending;
  const workspace = page.locator('.workspace');
  await expect(workspace.locator(`article[data-artboard-id="${boardId}"]`)).toBeAttached();
  const time = await page.evaluate(() => performance.now());
  expect(time).toBeLessThan(12_000);
  await page.clock.fastForward(Math.ceil(12_050 - time));
  await expect(page.locator('.startup-content')).not.toHaveAttribute('inert');
  await expect(workspace).not.toHaveAttribute('inert');
  return { continuation, thread, emit };
}

function holdRequest() {
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}
