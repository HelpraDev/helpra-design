import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.js';
import { applySchema, contextSchema, renderSchema } from './schemas.js';
import { saveEvidence } from './evidence.js';

async function selectArtboard(page: Page, canvasName: string, name: RegExp) {
  const nav = page.getByTestId('canvas-nav-panel');
  const toggle = page.getByRole('button', { name: 'Холст и страница', exact: true });
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await nav.getByRole('button', { name: 'Холсты', exact: true }).click();
  await nav.getByRole('button', { name: canvasName, exact: true }).click();
  await nav.getByRole('button', { name }).click();
  if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click();
}

async function zoomAction(page: Page, name: string) {
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

const topologySchema = contextSchema.extend({ topology: z.object({
  pages: z.array(z.object({ value: z.object({ id: z.string(), canvasId: z.string(), name: z.string() }) })),
  artboards: z.array(z.object({ value: z.object({ id: z.string(), pageId: z.string(), name: z.string() }) })),
}) });

test('one canvas shows independent frames across page groups; selection preserves camera and explicit fit controls keep canvas boundaries', async ({ design, page }, testInfo) => {
  const workingCopyId = design.workingCopyId;
  const created = await design.client.operation('design_mutate_topology', { workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Secondary group', order: 1 } }, applySchema);
  const grouped = await design.client.operation('design_get_context', { workingCopyId, detail: 'topology' }, topologySchema);
  const group = grouped.topology.pages.find(({ value }) => value.name === 'Secondary group' && value.canvasId === 'canvas-landing');
  if (!group) throw new Error('Actual second page was not created in the landing canvas');
  const duplicated = await design.client.operation('design_mutate_topology', { workingCopyId, operationId: randomUUID(), expectedRevision: created.contentRevision, kind: 'duplicate', entity: 'artboard', id: 'artboard-landing-desktop', parentId: group.value.id, value: { name: 'Landing branch frame', position: { x: 0, y: 1050 }, order: 0 } }, applySchema);
  const context = await design.client.operation('design_get_context', { workingCopyId, detail: 'topology' }, topologySchema);
  const branch = context.topology.artboards.find(({ value }) => value.pageId === group.value.id && value.name === 'Landing branch frame');
  if (!branch) throw new Error('Actual second-page artboard was not duplicated');

  const renders = new Map<string, z.infer<typeof renderSchema>>();
  let captureRequests = 0;
  let renderRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/operations/design_screenshot_')) captureRequests++;
    if (new URL(request.url()).pathname === '/api/operations/design_render') renderRequests++;
  });
  page.on('response', (response) => {
    if (new URL(response.url()).pathname !== '/api/operations/design_render' || response.status() !== 200) return;
    void response.json().then((body: unknown) => {
      const parsed = z.object({ ok: z.literal(true), data: renderSchema }).parse(body);
      renders.set(parsed.data.artboardId, parsed.data);
    }).catch(() => { /* A missing/invalid receipt fails the bounded assertion below. */ });
  });
  const assertRealPreview = async (id: string): Promise<z.infer<typeof renderSchema>> => {
    const selector = `article[data-artboard-id="${id}"] iframe`;
    await expect(page.locator(selector)).toBeVisible();
    await expect(page.frameLocator(selector).locator('main')).not.toBeEmpty();
    await expect.poll(() => renders.has(id)).toBe(true);
    const record = renders.get(id);
    if (!record?.previewUrl) throw new Error('Visible frame has no actual render receipt');
    expect(record.contentRevision).toBe(duplicated.contentRevision);
    expect(record.status).toBe('ready');
    expect(new URL(record.previewUrl).origin).toBe(design.previewOrigin);
    await expect(page.locator(selector)).toHaveAttribute('src', record.previewUrl);
    return record;
  };

  await page.goto(`${design.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=artboard-landing-desktop`);
  await page.getByRole('button', { name: 'Холст и страница', exact: true }).click();
  await page.getByRole('button', { name: 'Холсты', exact: true }).click();
  await page.getByRole('button', { name: 'Все страницы', exact: true }).click();
  await page.getByRole('button', { name: 'Холст и страница', exact: true }).click();
  const canvas = page.locator('[data-canvas-id="canvas-landing"]');
  const frames = canvas.locator('article.artboard:not(.comparison)');
  await expect(frames).toHaveCount(3);
  await expect(canvas.locator('[data-artboard-id="artboard-landing-desktop"]')).toHaveAttribute('data-page-id', 'page-landing');
  await expect(canvas.locator(`[data-artboard-id="${branch.value.id}"]`)).toHaveAttribute('data-page-id', group.value.id);
  await expect(canvas.locator('[data-artboard-id="artboard-admin-desktop"]')).toHaveCount(0);
  await expect(canvas.locator('article.artboard.active iframe')).toHaveCount(1);
  await expect(page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace', exact: true })).toBeVisible();

  await zoomAction(page, 'По экрану');
  const assertAllFit = async (): Promise<void> => {
    const viewport = await canvas.boundingBox();
    if (!viewport) throw new Error('Shared canvas has no viewport bounds');
    for (const frame of await frames.all()) {
      const bounds = await frame.boundingBox();
      if (!bounds) throw new Error('Canvas frame has no rendered bounds');
      expect(bounds.width).toBeGreaterThan(0);
      expect(bounds.x).toBeGreaterThanOrEqual(viewport.x - 2);
      expect(bounds.y).toBeGreaterThanOrEqual(viewport.y - 2);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.x + viewport.width + 2);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.y + viewport.height + 2);
    }
  };
  await assertAllFit();
  for (const id of ['artboard-landing-mobile', branch.value.id]) await assertRealPreview(id);
  const camera = await canvas.locator('.canvas-space').getAttribute('style');
  const branchSelector = `article[data-artboard-id="${branch.value.id}"] iframe`;
  const branchUrl = await page.locator(branchSelector).getAttribute('src');
  const branchBody = page.frameLocator(branchSelector).locator('body');
  await branchBody.evaluate((body) => { body.dataset.previewState = 'preserved'; });
  const rendersBeforeSelection = renderRequests;
  await canvas.locator(`[data-artboard-id="${branch.value.id}"]`).getByRole('button', { name: 'Landing branch frame', exact: true }).click();
  await expect(canvas.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', branch.value.id);
  await expect(frames).toHaveCount(3);
  expect(await canvas.locator('.canvas-space').getAttribute('style')).toBe(camera);
  await expect(page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace', exact: true })).toBeVisible();
  expect(await page.locator(branchSelector).getAttribute('src')).toBe(branchUrl);
  await expect(branchBody).toHaveAttribute('data-preview-state', 'preserved');
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  expect(renderRequests).toBe(rendersBeforeSelection);
  await assertRealPreview('artboard-landing-desktop');
  await expect(frames.locator('iframe')).toHaveCount(3);
  await expect(page.locator('.artboard-placeholder img')).toHaveCount(0);
  expect(captureRequests).toBe(0);
  await saveEvidence(testInfo, 'shared-canvas.png', await page.screenshot(), { contentRevision: duplicated.contentRevision, canvasId: 'canvas-landing', pageIds: ['page-landing', group.value.id], artboardIds: ['artboard-landing-desktop', 'artboard-landing-mobile', branch.value.id], liveIframeCount: 3, camera, previewRenders: [...renders.values()], selectedIframeAndDomPreserved: true, captureRequests });

  await zoomAction(page, 'Уместить макет');
  await expect.poll(() => canvas.locator('.canvas-space').getAttribute('style')).not.toBe(camera);
  await expect(frames).toHaveCount(3);
  await zoomAction(page, 'По экрану');
  await assertAllFit();
  await selectArtboard(page, 'Administration', /admin desktop/);
  const admin = page.locator('[data-canvas-id="canvas-admin"]');
  await expect(admin.locator('article.artboard:not(.comparison)')).toHaveCount(2);
  await expect(page.locator('[data-artboard-id="artboard-landing-desktop"]')).toHaveCount(0);
  await expect(page.locator('article.artboard.active iframe')).toHaveCount(1);
  await expect(page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Invite a member', exact: true })).toBeVisible();
  await selectArtboard(page, 'Client app', /app desktop/);
  await expect(page.locator('[data-canvas-id="canvas-app"] article.artboard:not(.comparison)')).toHaveCount(5);
  await zoomAction(page, 'По экрану');
  const statePreviews: Array<z.infer<typeof renderSchema>> = [];
  for (const [id, scenario, text] of [['artboard-app-mobile', 'default', 'Atlas workspace'], ['artboard-app-empty', 'empty', 'No projects yet. Create your first project.'], ['artboard-app-loading', 'loading', 'Loading your workspace…'], ['artboard-app-error', 'error', 'We could not load projects. Please retry.']] as const) {
    const record = await assertRealPreview(id);
    expect(record.scenario).toBe(scenario);
    await expect(page.frameLocator(`article[data-artboard-id="${id}"] iframe`).getByText(text, { exact: true })).toBeVisible();
    statePreviews.push(record);
  }
  expect(new Set(statePreviews.map((record) => record.renderId)).size).toBe(4);
  await expect(page.locator('[data-canvas-id="canvas-app"] article.artboard iframe')).toHaveCount(5);
  expect(captureRequests).toBe(0);
  await saveEvidence(testInfo, 'shared-canvas-states.png', await page.screenshot(), { contentRevision: duplicated.contentRevision, canvasId: 'canvas-app', liveIframeCount: 5, previewRenders: statePreviews, captureRequests });
});
