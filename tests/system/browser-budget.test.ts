import { expect, test, vi } from 'vitest';
import path from 'node:path';
import { renderHarness } from '../render/harness.js';
import { createDesignService } from '../../src/system/index.js';
import { createReviewService } from '../../src/review/index.js';
import { createOperations } from '../../src/service/operations.js';
import { drainingOperations } from '../../src/service/lifecycle.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { SystemArtifacts } from '../../src/render/system-artifacts.js';

test('remote browser persistence shares the renderer budget and drains its accepted queue', async () => {
 const h = await renderHarness();
 await h.workspace.ensureSnapshot(h.project.workingCopyId, h.project.contentRevision);
 const artifacts = new SystemArtifacts(path.join(h.dir, 'renderer'));
 const design = createDesignService(h.workspace);
 const review = createReviewService(h.workspace, { evidence: {
  getRender: id => h.renderer.getRender(id), inspectDom: input => h.renderer.inspectDom(input),
  getCapture: id => h.renderer.getCapture(id), getValidation: (id, validationId) => design.getValidation(id, validationId),
  readResource: id => h.renderer.readResource(id), currentRender: input => h.renderer.render(input),
 } });
 const budget = new WorkBudget();
 const admissions = vi.spyOn(budget, 'run');
 const lifecycle = drainingOperations(createOperations({ workspace: h.workspace, renderer: h.renderer, design, review, mode: 'server', budget, systemArtifacts: artifacts, previewOrigin: () => h.previewOrigin }));
 let enter = () => {}, release = () => {}, active = 0, maximum = 0;
 const entered = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
 const persist = artifacts.file.bind(artifacts);
 const file = vi.spyOn(artifacts, 'file').mockImplementation(async (...args) => {
  maximum = Math.max(maximum, ++active);
  try { enter(); await gate; return await persist(...args); } finally { active--; }
 });
 const render = h.renderer.render.bind(h.renderer);
 const renderer = vi.spyOn(h.renderer, 'render').mockImplementation(async input => {
  maximum = Math.max(maximum, ++active);
  try { return await render(input); } finally { active--; }
 });
 const actor = { kind: 'agent' as const, trustedLocal: false };
 const input = { workingCopyId: h.project.workingCopyId, contentRevision: h.project.contentRevision, browser: { kind: 'file' as const, path: 'design-system/system.json' } };
 const first = lifecycle.operations.execute('design_get_system', input, actor);
 let jobs: Promise<unknown>[] = [first];
 try {
  await entered;
  const queued = Array.from({ length: 3 }, () => lifecycle.operations.execute('design_get_system', input, actor));
  const native = lifecycle.operations.execute('design_render', { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-mobile' }, actor);
  jobs = [first, ...queued, native];
  // Render preflight completes asynchronously before it joins the shared queue.
  await expect.poll(() => admissions.mock.calls.length).toBe(5);
  expect(await lifecycle.operations.execute('design_get_system', input, actor)).toMatchObject({ ok: false, error: { code: 'resource_limit', details: { retryable: true } } });
  expect(file).toHaveBeenCalledTimes(1); expect(renderer).not.toHaveBeenCalled();
  lifecycle.stop();
  let drained = false;
  const draining = lifecycle.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve)); expect(drained).toBe(false);
  expect(await lifecycle.operations.execute('design_get_system', input, actor)).toMatchObject({ ok: false, error: { code: 'service_unavailable' } });
  release();
  const results = await Promise.all(jobs); await draining;
  expect(results).toHaveLength(5); for (const result of results) expect(result).toMatchObject({ ok: true });
  expect(file).toHaveBeenCalledTimes(4); expect(renderer).toHaveBeenCalledTimes(1); expect(maximum).toBe(1); expect(active).toBe(0);
 } finally { release(); await Promise.allSettled(jobs); file.mockRestore(); renderer.mockRestore(); await h.close(); }
});
