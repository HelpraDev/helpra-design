import { describe, expect, test, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renderHarness } from './harness.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { assertPixels } from '../../src/render/budgets.js';
import { createCapture } from '../../src/render/capture.js';
import { ReplayBrowser } from '../../src/render/replay.js';
import { ResourceStore } from '../../src/render/resources.js';
import { exportProject } from '../../src/render/export.js';
import type { ExportPorts } from '../../src/render/export.js';

describe('bounded server work', () => {
 test('one active job and four queued jobs release even after failure', async () => {
  const budget = new WorkBudget();
  let release = () => {}, active = 0, maximum = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = budget.run(async () => { maximum = Math.max(maximum, ++active); await gate; active--; throw new Error('owned failure'); });
  const firstFailure = expect(first).rejects.toThrow('owned failure');
  const jobs = Array.from({ length: 4 }, () => budget.run(async () => { maximum = Math.max(maximum, ++active); await Promise.resolve(); active--; }));
  await expect(budget.run(async () => undefined)).rejects.toMatchObject({ code: 'resource_limit', details: { retryable: true } });
  expect(active).toBe(1); release(); await firstFailure; await Promise.all(jobs); expect(maximum).toBe(1);
  await expect(budget.run(async () => 'reused')).resolves.toBe('reused');
 });
 test('an expired queued job never runs and releases its place for later work', async () => {
  const budget = new WorkBudget();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const active = budget.run(async () => gate);
  const expiredWork = vi.fn(async () => 'unexpected');
  await expect(budget.run(expiredWork, Date.now() + 30)).rejects.toMatchObject({ code: 'service_unavailable' });
  const next = budget.run(async () => 'next');
  release();
  await active;
  await expect(next).resolves.toBe('next');
  expect(expiredWork).not.toHaveBeenCalled();
  await expect(budget.run(async () => 'reused')).resolves.toBe('reused');
 });
 test('scale contributes to pixel budget before browser creation', () => {
  expect(() => assertPixels(4096, 4096, 1, 16_777_216)).not.toThrow();
  expect(() => assertPixels(4096, 4096, 2, 16_777_216)).toThrow('pixel budget');
 });
 test('full-page bounds fail before screenshot allocation', async () => {
  const h = await renderHarness(), browser = new ReplayBrowser();
  const file = path.join(h.root, 'src/landing.html');
  await writeFile(file, '<!doctype html><title>Tall document</title><body style="margin:0;min-height:20000px">Tall</body>');
  let screenshot: ReturnType<typeof vi.spyOn> | undefined;
  const withReplay = browser.withReplay.bind(browser);
  vi.spyOn(browser, 'withReplay').mockImplementation((record, scale, use) => withReplay(record, scale, replay => {
   screenshot = vi.spyOn(replay.page, 'screenshot');
   return use(replay);
  }));
  const capture = createCapture({ render: input => h.renderer.render(input), getRender: id => h.renderer.getRender(id), browser, resources: new ResourceStore(path.join(h.dir, 'limited-resources')), maximumPixels: 2_000_000 });
  try {
   await expect(capture.artboard({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-mobile', fullPage: true })).rejects.toMatchObject({ code: 'resource_limit' });
   expect(screenshot).toBeDefined(); expect(screenshot).not.toHaveBeenCalled();
  } finally { await browser.close(); await h.close(); }
 });
 test('resolved target and source byte limits fail before collection/render', async () => {
  const h = await renderHarness();
  const render = vi.fn(h.renderer.render.bind(h.renderer));
  const ports: ExportPorts = { workspace: h.workspace, render, captureArtboard: input => h.renderer.captureArtboard(input), readResource: id => h.renderer.readResource(id), getOutput: async () => { throw new Error('Not reached'); }, persistResource: async () => { throw new Error('Not reached'); }, budget: { exportTargets: 1, exportBytes: 100, pixels: 16_777_216 } };
  try {
   await expect(exportProject({ workingCopyId: h.project.workingCopyId, scope: { kind: 'project' }, format: 'png' }, ports)).rejects.toMatchObject({ code: 'resource_limit' });
   expect(render).not.toHaveBeenCalled();
   await expect(exportProject({ workingCopyId: h.project.workingCopyId, scope: { kind: 'project' }, format: 'source' }, ports)).rejects.toMatchObject({ code: 'resource_limit' });
   const revision = await h.workspace.revision(h.project.workingCopyId);
   await expect(h.workspace.exportFiles(h.project.workingCopyId, revision.contentRevision, 100)).rejects.toMatchObject({ code: 'resource_limit' });
  } finally { await h.close(); }
 });
});
