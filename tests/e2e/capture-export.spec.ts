import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { test, expect, fileChange } from './fixture.js';
import { applySchema, captureSchema, contextSchema, exportSchema, renderSchema } from './schemas.js';
import { pngDimensions, pngPixel, zipEntries, pdfPages, decodeJson } from './artifact-checks.js';
import { threadSchema, commentsSchema } from './comments.js';
import { saveEvidence } from './evidence.js';

test('real PNG and region capture apply 1x/2x/3x scale once and preserve source revision', async ({ design }, testInfo) => {
  for (const scale of [1, 2, 3] as const) {
    const capture = await design.client.operation('design_screenshot_artboard', { workingCopyId: design.workingCopyId, artboardId: 'artboard-landing-mobile', scale }, captureSchema);
    const bytes = await design.client.resource(capture.resource.url);
    expect(pngDimensions(bytes)).toEqual({ width: 390 * scale, height: 844 * scale });
    expect(capture.width).toBe(390 * scale);
    expect(capture.height).toBe(844 * scale);
    expect(capture.contentRevision).toBe(design.contentRevision);
    if (scale === 1) {
      await testInfo.attach('landing-mobile', { body: Buffer.from(bytes), contentType: 'image/png' });
      await saveEvidence(testInfo, 'landing-mobile.png', bytes, capture);
    }
  }
  const render = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: 'artboard-landing-desktop' }, renderSchema);
  const region = await design.client.operation('design_screenshot_region', { workingCopyId: design.workingCopyId, renderId: render.renderId, rect: { x: 40, y: 50, width: 120, height: 80 }, scale: 2 }, captureSchema);
  expect(pngDimensions(await design.client.resource(region.resource.url))).toEqual({ width: 240, height: 160 });
  await design.client.failure('design_screenshot_region', { workingCopyId: design.workingCopyId, renderId: render.renderId, rect: { x: -20, y: 0, width: 120, height: 80 } }, 400, ['invalid_input']);
  const context = await design.client.operation('design_get_context', { workingCopyId: design.workingCopyId }, contextSchema);
  expect(context.contentRevision).toBe(design.contentRevision);
});

test('batch export racing a shared source edit contains one actual visual state in every PNG', async ({ design, page }, testInfo) => {
  const boards = [{ id: 'artboard-landing-desktop', label: 'Start your workspace' }, { id: 'artboard-admin-desktop', label: 'Invite a member' }];
  const points = new Map<string, { x: number; y: number }>();
  let originalPrimary: number[] | undefined;
  for (const board of boards) {
    const render = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: board.id }, renderSchema);
    if (!render.previewUrl) throw new Error('Batch fixture preview unavailable');
    await page.setViewportSize(render.viewport);
    await page.goto(render.previewUrl);
    const rect = await page.getByRole('button', { name: board.label, exact: true }).boundingBox();
    if (!rect) throw new Error('Batch fixture primary button unavailable');
    points.set(board.id, { x: Math.round(rect.x + 10), y: Math.round(rect.y + 10) });
    const sample = pngPixel(await page.screenshot(), Math.round(rect.x + 10), Math.round(rect.y + 10));
    if (originalPrimary) expect(sample).toEqual(originalPrimary);
    else originalPrimary = sample;
  }
  const change = await fileChange(design.projectRoot, 'components/button/button.css', (source) => source + '\n.hd-button[data-component-variant="primary"]{background:rgb(176,32,80)}\n');
  const [exported, applied] = await Promise.all([
    design.client.operation('design_export', { workingCopyId: design.workingCopyId, format: 'png', scope: { kind: 'artboards', ids: boards.map((board) => board.id) } }, exportSchema),
    design.client.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, changeScope: { kind: 'variant', componentId: 'component-button', variant: 'primary' }, changes: [change] }, applySchema),
  ]);
  expect([design.contentRevision, applied.contentRevision]).toContain(exported.contentRevision);
  const file = exported.files[0];
  if (!file) throw new Error('Racing batch omitted ZIP');
  const bytes = await design.client.resource(file.resource.url);
  const entries = zipEntries(bytes);
  const samples = exported.mapping.map((entry) => {
    const image = entries[entry.file], point = points.get(entry.artboardId);
    if (!image || !point) throw new Error('Racing batch mapping is incomplete');
    return pngPixel(image, point.x, point.y);
  });
  expect(samples).toHaveLength(2);
  expect(samples[0]).toEqual(samples[1]);
  expect([originalPrimary, [176, 32, 80]]).toContainEqual(samples[0]);
  await saveEvidence(testInfo, 'immutable-batch.zip', bytes, { exported, applied, sampledPrimaryRgb: samples });
});

test('comment original image is immutable saved bytes while current uses the current exact anchor', async ({ design, page }) => {
  const render = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: 'artboard-landing-desktop' }, renderSchema);
  if (!render.previewUrl) throw new Error('Ready render did not provide a preview URL');
  await page.setViewportSize(render.viewport);
  await page.goto(render.previewUrl);
  const button = page.getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(button).toBeVisible();
  const rect = await button.boundingBox();
  if (!rect) throw new Error('Visible primary button had no bounds');
  const original = await design.client.operation('design_screenshot_region', { workingCopyId: design.workingCopyId, renderId: render.renderId, rect }, captureSchema);
  const originalBytes = await design.client.resource(original.resource.url);
  const thread = await design.client.operation('design_create_comment', { workingCopyId: design.workingCopyId, target: { projectId: design.projectId, artboardId: render.artboardId, kind: 'node', nodeId: 'hero-primary' }, changeScope: { kind: 'variant', componentId: 'component-button', variant: 'primary' }, observed: { contentRevision: render.contentRevision, renderId: render.renderId, theme: render.theme, viewport: render.viewport, scenario: render.scenario, scroll: { x: 0, y: 0 } }, body: 'Change primary background.', originalCaptureId: original.id }, threadSchema);
  const change = await fileChange(design.projectRoot, 'components/button/button.css', (source) => source + '\n.hd-button[data-component-variant="primary"]{background:rgb(176, 32, 80)}\n');
  const applied = await design.client.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, changeScope: { kind: 'variant', componentId: 'component-button', variant: 'primary' }, changes: [change] }, applySchema);
  const saved = await design.client.operation('design_screenshot_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, mode: 'original' }, captureSchema);
  expect(saved.contentRevision).toBe(design.contentRevision);
  expect(Buffer.from(await design.client.resource(saved.resource.url)).equals(Buffer.from(originalBytes))).toBe(true);
  const current = await design.client.operation('design_screenshot_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, mode: 'current' }, captureSchema);
  expect(current.contentRevision).toBe(applied.contentRevision);
  expect(Buffer.from(await design.client.resource(current.resource.url)).equals(Buffer.from(originalBytes))).toBe(false);
  await rm(join(design.projectRoot, '.system/cache'), { recursive: true, force: true });
  await design.restart();
  const preserved = await design.client.operation('design_screenshot_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, mode: 'original' }, captureSchema);
  expect(Buffer.from(await design.client.resource(preserved.resource.url)).equals(Buffer.from(originalBytes))).toBe(true);
});

test('PNG ZIP and raster PDF contain actual ordered layouts; source archive reopens with review after cache removal', async ({ design }, testInfo) => {
  const render = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: 'artboard-landing-desktop' }, renderSchema);
  const thread = await design.client.operation('design_create_comment', { workingCopyId: design.workingCopyId, target: { projectId: design.projectId, artboardId: render.artboardId, kind: 'node', nodeId: 'hero-primary' }, observed: { contentRevision: render.contentRevision, renderId: render.renderId, theme: render.theme, viewport: render.viewport, scenario: render.scenario, scroll: { x: 0, y: 0 } }, body: 'Keep this discussion in the portable archive.' }, threadSchema);
  const scope = { kind: 'artboards', ids: ['artboard-landing-desktop', 'artboard-landing-mobile'] };
  const png = await design.client.operation('design_export', { workingCopyId: design.workingCopyId, format: 'png', scope }, exportSchema);
  const pngFile = png.files[0];
  if (!pngFile) throw new Error('PNG export omitted download');
  const pngBytes = await design.client.resource(pngFile.resource.url);
  const entries = zipEntries(pngBytes);
  expect(Object.keys(entries).filter((name) => name.endsWith('.png'))).toHaveLength(2);
  const mapping = entries['mapping.json'];
  if (!mapping) throw new Error('PNG ZIP omitted mapping.json');
  expect(decodeJson(mapping)).toBeTruthy();
  expect(png.mapping.map((entry) => entry.artboardId)).toEqual(scope.ids);
  const expectedPdfSizes: Array<{ width: number; height: number }> = [];
  for (const entry of png.mapping) {
    const bytes = entries[entry.file];
    if (!bytes) throw new Error('PNG mapping points to missing image');
    const size = pngDimensions(bytes);
    expect(size.width).toBe(entry.artboardId.endsWith('mobile') ? 390 : 1120);
    expectedPdfSizes.push({ width: size.width * 0.75, height: size.height * 0.75 });
  }
  await testInfo.attach('png-batch', { body: Buffer.from(pngBytes), contentType: 'application/zip' });
  await saveEvidence(testInfo, 'png-batch.zip', pngBytes, png);
  const pdf = await design.client.operation('design_export', { workingCopyId: design.workingCopyId, format: 'pdf', scope }, exportSchema);
  const pdfFile = pdf.files[0];
  if (!pdfFile) throw new Error('PDF export omitted download');
  const pdfBytes = await design.client.resource(pdfFile.resource.url);
  const pages = await pdfPages(pdfBytes);
  expect(pages).toEqual(expectedPdfSizes);
  expect(pdf.mapping.map((entry) => entry.artboardId)).toEqual(scope.ids);
  expect(pdf.warnings.some((warning) => /raster|selectable/i.test(warning.code + warning.message))).toBe(true);
  await testInfo.attach('raster-pdf', { body: Buffer.from(pdfBytes), contentType: 'application/pdf' });
  await saveEvidence(testInfo, 'layouts.pdf', pdfBytes, pdf);
  const source = await design.client.operation('design_export', { workingCopyId: design.workingCopyId, format: 'source', scope: { kind: 'project' } }, exportSchema);
  const sourceFile = source.files[0];
  if (!sourceFile) throw new Error('Source export omitted download');
  const sourceBytes = await design.client.resource(sourceFile.resource.url);
  await saveEvidence(testInfo, 'project-source.zip', sourceBytes, source);
  const sourceEntries = zipEntries(sourceBytes);
  const relocated = join(design.root, 'relocated');
  for (const [name, bytes] of Object.entries(sourceEntries)) {
    if (name.endsWith('/')) continue;
    await mkdir(join(relocated, name, '..'), { recursive: true });
    await writeFile(join(relocated, name), bytes);
  }
  await rm(join(design.projectRoot, '.system/cache'), { recursive: true, force: true });
  expect(Buffer.from(await design.client.resource(pngFile.resource.url)).equals(Buffer.from(pngBytes))).toBe(true);
  const opened = await design.client.operation('design_open_project', { rootPath: relocated }, contextSchema);
  expect(opened.projectId).toBe(design.projectId);
  expect(opened.workingCopyId).not.toBe(design.workingCopyId);
  const relocatedThreads = await design.client.operation('design_list_comments', { workingCopyId: opened.workingCopyId }, commentsSchema);
  expect(relocatedThreads.threads.some((item) => item.thread.id === thread.id)).toBe(true);
  const manifest = z.object({ designSystem: z.literal('design-system/system.json'), components: z.literal('components'), canvases: z.array(z.string()).length(3) }).parse(JSON.parse(await readFile(join(relocated, 'design.manifest.json'), 'utf8')));
  expect(manifest.designSystem).toBe('design-system/system.json');
});
