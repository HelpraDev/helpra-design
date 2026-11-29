import { expect, test, vi } from 'vitest';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderHarness } from '../render/harness.js';
import { createOperations } from '../../src/service/operations.js';
import { createDesignService } from '../../src/system/service.js';
import { createReviewService } from '../../src/review/service.js';
import { createControlHandler } from '../../src/service/http.js';
import { createDemoProject } from '../../src/project/index.js';
import { manifestSchema } from '../../src/contracts/project.js';
import type { RenderRequest } from '../../src/contracts/render.js';
import { DesignError } from '../../src/contracts/common.js';

async function admissionHarness() {
 const h = await renderHarness();
 try {
  const input = { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: h.project.contentRevision };
  const record = await h.renderer.render(input);
  const design = createDesignService(h.workspace);
  const review = createReviewService(h.workspace, { evidence: {
   getRender: id => h.renderer.getRender(id), inspectDom: request => h.renderer.inspectDom(request),
   getCapture: id => h.renderer.getCapture(id), readResource: id => h.renderer.readResource(id),
   getValidation: async () => { throw new Error('Not used by render admission'); },
  } });
  const operations = createOperations({ workspace: h.workspace, design, renderer: h.renderer, review, mode: 'server' });
  return { ...h, input, record, design, operations, actor: { kind: 'human' as const, trustedLocal: false } };
 } catch (error) { await h.close(); throw error; }
}

test('identical simultaneous renders share one lease; distinct work stays bounded and failures release the key', async () => {
 const h = await admissionHarness();
 try {
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const render = vi.spyOn(h.renderer, 'render').mockImplementation(async request => {
   await gate; return { ...h.record, artboardId: request.artboardId };
  });
  const same = Array.from({ length: 3 }, () => h.operations.execute('design_render', h.input, h.actor));
  await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
  expect(await h.operations.execute('design_render', { ...h.input, viewport: { width: -1, height: 400 } }, h.actor)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  const queuedInput = { ...h.input, artboardId: 'artboard-queued-0', scenario: 'queued-before' };
  const distinct = Array.from({ length: 4 }, (_, index) => h.operations.execute('design_render', index === 0 ? queuedInput : { ...h.input, artboardId: `artboard-queued-${index}` }, h.actor));
  expect(await h.operations.execute('design_render', { ...h.input, artboardId: 'artboard-over-capacity' }, h.actor)).toMatchObject({ ok: false, error: { code: 'resource_limit' } });
  expect(render).toHaveBeenCalledOnce();
  queuedInput.scenario = 'queued-after';
  release();
  expect((await Promise.all([...same, ...distinct])).every(result => result.ok)).toBe(true);
  expect(render).toHaveBeenCalledTimes(5);
  expect(render).toHaveBeenNthCalledWith(2, { ...h.input, artboardId: 'artboard-queued-0', scenario: 'queued-before' });
  // No ready-result cache: a later read re-enters the renderer/integrity boundary.
  expect(await h.operations.execute('design_render', h.input, h.actor)).toMatchObject({ ok: true });
  expect(render).toHaveBeenCalledTimes(6);
  render.mockRejectedValueOnce(new DesignError('snapshot_unavailable', 'Controlled missing snapshot'));
  expect(await h.operations.execute('design_render', h.input, h.actor)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  expect(await h.operations.execute('design_render', h.input, h.actor)).toMatchObject({ ok: true });
 } finally { vi.restoreAllMocks(); await h.close(); }
}, 30000);

test('project/working copy, revision, artboard, theme, scenario and both viewport dimensions isolate render jobs', async () => {
 const h = await admissionHarness();
 try {
  const otherRoot = join(h.dir, 'other-project'); await createDemoProject(otherRoot);
  const file = join(otherRoot, 'design.manifest.json');
  const manifest = manifestSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  await writeFile(file, JSON.stringify({ ...manifest, projectId: 'project-admission-other' }));
  const other = await h.workspace.openProject({ rootPath: otherRoot });
  const input: RenderRequest = { ...h.input, theme: 'light', scenario: 'fixture', viewport: { width: 640, height: 400 } };
  const variants: RenderRequest[] = [
   { ...input, workingCopyId: other.workingCopyId }, { ...input, contentRevision: `sha256:${'f'.repeat(64)}` },
   { ...input, artboardId: 'artboard-other' }, { ...input, theme: 'dark' }, { ...input, scenario: 'other' },
   { ...input, viewport: { width: 641, height: 400 } }, { ...input, viewport: { width: 640, height: 401 } },
  ];
  const render = vi.spyOn(h.renderer, 'render');
  for (const variant of variants) {
   let release = () => {};
   const gate = new Promise<void>(resolve => { release = resolve; });
   render.mockClear().mockImplementation(async request => { await gate; return { ...h.record, ...request }; });
   const first = h.operations.execute('design_render', input, h.actor);
   await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
   const second = h.operations.execute('design_render', variant, h.actor);
   release();
   expect((await Promise.all([first, second])).every(result => result.ok)).toBe(true);
   expect(render).toHaveBeenCalledTimes(2);
   expect(render).toHaveBeenNthCalledWith(1, input);
   expect(render).toHaveBeenNthCalledWith(2, variant);
  }
 } finally { vi.restoreAllMocks(); await h.close(); }
}, 30000);

test('HTTP auth precedes joining; aborting one authorized client leaves the shared render available to another', async () => {
 const h = await admissionHarness();
 let origin = '';
 const token = 'h'.repeat(43), agentToken = 'a'.repeat(43);
 const handler = createControlHandler({ mode: 'server', token, agentToken, workspace: h.workspace, operations: h.operations,
  origin: () => origin, previewOrigin: () => h.previewOrigin, uiDir: h.dir,
  readGuide: () => h.design.getGuide(), readResource: id => h.renderer.readResource(id) });
 const server = createServer((request, response) => { void handler.handle(request, response); });
 let release = () => {};
 const gate = new Promise<void>(resolve => { release = resolve; });
 try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No HTTP test port');
  origin = `http://127.0.0.1:${address.port}`;
  const render = vi.spyOn(h.renderer, 'render').mockImplementation(async () => { await gate; return h.record; });
  const registeredReads = vi.spyOn(h.workspace, 'listWorkingCopies');
  const post = (credential: string, signal?: AbortSignal) => fetch(`${origin}/api/operations/design_render`, {
   method: 'POST', headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' }, body: JSON.stringify(h.input), signal,
  });
  const controller = new AbortController();
  const first = post(token, controller.signal).catch((error: unknown) => error);
  await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
  const beforeDenied = registeredReads.mock.calls.length;
  const denied = await post('invalid');
  expect(denied.status).toBe(401);
  expect(registeredReads).toHaveBeenCalledTimes(beforeDenied);
  const second = post(agentToken);
  await vi.waitFor(() => expect(registeredReads).toHaveBeenCalledTimes(beforeDenied + 1));
  controller.abort();
  expect(await first).toBeInstanceOf(Error);
  expect(render).toHaveBeenCalledOnce();
  release();
  expect(await (await second).json()).toMatchObject({ ok: true, data: { renderId: h.record.renderId } });
  expect(render).toHaveBeenCalledOnce();
  expect(await (await post(token)).json()).toMatchObject({ ok: true });
  expect(render).toHaveBeenCalledTimes(2);
 } finally {
  release(); handler.close(); server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.restoreAllMocks(); await h.close();
 }
}, 30000);
