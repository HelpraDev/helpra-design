import { previewTimeFixture } from '../fixtures/preview-time.js';
import { previewLeasePath, previewSessionHeader } from '../../src/contracts/preview-lease.js';
import { DatabaseSync } from 'node:sqlite';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { ageTree, cacheBuild, deferred, old, seedVerifiedCacheClock } from '../render/preview-cache-fixture.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { atomicProjectWrite } from '../../src/project/paths.js';

const beforeScan = vi.hoisted(() => vi.fn<(directory: string) => void | Promise<void>>());
const beforeRename = vi.hoisted(() => vi.fn<(target: string) => void | Promise<void>>());
vi.mock('node:fs/promises', async importOriginal => {
 const fs = await importOriginal<typeof import('node:fs/promises')>();
 return {
  ...fs,
  async opendir(directory: string, options?: Parameters<typeof fs.opendir>[1]) {
   await beforeScan(directory);
   return fs.opendir(directory, options);
  },
  async rename(source: string, target: string) {
   await beforeRename(target);
   return fs.rename(source, target);
  },
 };
});

afterEach(() => {
 beforeScan.mockReset();
 beforeRename.mockReset();
 vi.unstubAllEnvs();
 vi.restoreAllMocks();
});

function advanceStartupGrace() {
 const now = performance.now.bind(performance);
 let offset = 0;
 vi.spyOn(performance, 'now').mockImplementation(() => now() + offset);
 return () => { offset += 20 * 60_000; };
}

function makeCacheSmall() {
 vi.stubEnv('HELPRA_DESIGN_PREVIEW_CACHE_MAX_BUILDS', '1');
 vi.stubEnv('HELPRA_DESIGN_PREVIEW_CACHE_KEEP_RECENT', '0');
 vi.stubEnv('HELPRA_DESIGN_PREVIEW_CACHE_BUILD_DEBOUNCE_MS', '1000');
}

it('serves local health while startup GC is blocked, then sweeps after a build without deleting a concurrent unpublished build', async () => {
 makeCacheSmall();
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-cache-local-'));
 const stateDir = path.join(root, 'state');
 const startup = deferred<void>(), resumeScan = deferred<void>();
 const publishing = deferred<string>(), resumePublish = deferred<void>();
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 try {
  const orphan = await cacheBuild(stateDir, 17, { staging: true });
  await seedVerifiedCacheClock(stateDir);
  beforeScan.mockImplementation(async directory => {
   if (await realpath(directory) === path.join(stateDir, 'builds')) {
    startup.resolve();
    return resumeScan.promise;
   }
  });
  const advance = advanceStartupGrace();
  service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  const running = service;
  await startup.promise;
  const health = await fetch(running.controlOrigin + '/api/health', { signal: AbortSignal.timeout(3000) });
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ state: 'ready' });
  await expect(lstat(orphan.build)).resolves.toBeDefined();
  advance();
  resumeScan.resolve();
  await vi.waitFor(async () => expect(await readdir(path.join(stateDir, 'builds'))).not.toContain(orphan.id), { timeout: 3000 });

  const projectRoot = path.join(root, 'project');
  await createDemoProject(projectRoot);
  const { workingCopyId } = await running.workspace.openProject({ rootPath: projectRoot });
  const render = (artboardId: string) => running.operations.execute('design_render', { workingCopyId, artboardId }, { kind: 'human', trustedLocal: true });
  let halted = false;
  beforeRename.mockImplementation(target => {
   if (!halted && target.startsWith(path.join(stateDir, 'renders') + path.sep) && target.endsWith('.output.json')) {
    halted = true;
    publishing.resolve(path.basename(target, '.output.json'));
    return resumePublish.promise;
   }
  });
  const first = render('artboard-landing-desktop');
  const unpublished = await publishing.promise;
  const build = path.join(stateDir, 'builds', unpublished);
  await ageTree(build, old);
  const postBuild = await cacheBuild(stateDir, 18, { staging: true });
  expect(await render('artboard-landing-mobile')).toMatchObject({ ok: true, data: { status: 'ready' } });
  await vi.waitFor(async () => expect(await readdir(path.join(stateDir, 'builds'))).not.toContain(postBuild.id), { timeout: 5000 });
  await expect(lstat(build)).resolves.toBeDefined();
  resumePublish.resolve();
  const result = await first;
  expect(result).toMatchObject({ ok: true, data: { status: 'ready', renderId: unpublished } });
  if (!result.ok || !result.data.previewUrl) throw new Error('Desktop render was unavailable');
  const preview = await fetch(result.data.previewUrl);
  expect(preview.status).toBe(200);
  await preview.text();
 } finally {
  resumeScan.resolve();
  resumePublish.resolve();
  await service?.close();
  await rm(root, { force: true, recursive: true });
 }
});

it('collects the external workspace layout after restart while serving both projects and an older granted render', async () => {
 makeCacheSmall();
 const advance = advanceStartupGrace();
 const fx = await externalEditorFixture();
 try {
  const admin = await fx.session('admin');
  const render = (workingCopyId: string) => fx.success('design_render', { workingCopyId, artboardId: 'artboard-landing-desktop' }, admin.headers);
  const previous = await render(fx.a.workingCopyId);
  const other = await render(fx.b.workingCopyId);
  await atomicProjectWrite(fx.a.rootPath, 'src/landing.html', '<!doctype html><title>Updated project</title>');
  const latest = await render(fx.a.workingCopyId);
  expect(latest.renderId).not.toBe(previous.renderId);
  const displayInput = {
   workingCopyId: fx.a.workingCopyId, renderId: previous.renderId, release: false,
   leaseId: '00000000-0000-4000-8000-000000000001',
   displayKey: previous.displayLeaseKey,
  };
  const route = new URL(previous.previewUrl ?? '').pathname;
  const anotherSession = await fx.session('admin');
  expect((await fx.raw(previewLeasePath, { Origin: fx.controlOrigin }, 'POST', displayInput)).status).toBe(401);
  expect((await fx.raw(previewLeasePath, anotherSession.headers, 'POST', displayInput)).status).toBe(404);
  expect((await fx.raw(previewLeasePath, admin.headers, 'POST', { ...displayInput, workingCopyId: fx.b.workingCopyId })).status).toBe(404);
  expect((await fx.raw(previewLeasePath, {}, 'POST', displayInput, true)).status).toBe(404);
  const workspaceState = path.join(fx.stateDir, 'workspace');
  const root = path.join(workspaceState, 'builds');
  const time = previewTimeFixture();
  time.advanceTo(105_000);
  try {
   expect((await fx.raw(previewLeasePath, admin.headers, 'POST', displayInput)).status).toBe(204);
   time.advanceTo(190_000);
   advance();
   expect((await fx.raw(previewLeasePath, admin.headers, 'POST', displayInput)).status).toBe(204);
   expect((await fx.raw(route, {}, 'GET', undefined, true)).status).toBe(410);
   const oldBuild = path.join(root, previous.renderId);
   await ageTree(oldBuild, old);
   const evictable = await cacheBuild(workspaceState, 57, { staging: true });
   await render(fx.b.workingCopyId);
   await vi.waitFor(() => expect(lstat(evictable.build)).rejects.toMatchObject({ code: 'ENOENT' }), { timeout: 5000 });
   await expect(lstat(oldBuild)).resolves.toBeDefined();
  } finally { time.restore(); }
  await fx.stop();
  for (const record of [previous, other, latest]) await ageTree(path.join(root, record.renderId), old);
  const orphan = await cacheBuild(workspaceState, 19, { staging: true });
  const outsideCache = await cacheBuild(fx.stateDir, 20, { staging: true });
  await fx.restart();
  advance();
  await vi.waitFor(async () => expect(await readdir(root)).not.toContain(orphan.id), { timeout: 5000 });
  await expect(lstat(outsideCache.build)).resolves.toBeDefined();
  for (const record of [previous, other, latest]) {
   const route = new URL(record.previewUrl ?? '').pathname;
   expect((await fx.raw(route, {}, 'GET', undefined, true)).status).toBe(410);
  }
  const fresh = await render(fx.a.workingCopyId);
  expect((await fx.raw(new URL(fresh.previewUrl ?? '').pathname, {}, 'GET', undefined, true)).status).toBe(200);
 } finally { await fx.close(); }
});

it('returns 404 for evicted output and can render the same saved revision again', async () => {
 makeCacheSmall();
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-cache-history-'));
 const projectRoot = path.join(root, 'project'), stateDir = path.join(root, 'state');
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 try {
  await createDemoProject(projectRoot);
  service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  const { workingCopyId } = await service.workspace.openProject({ rootPath: projectRoot });
  const active = () => {
   if (!service) throw new Error('Service unavailable');
   return service;
  };
  const render = async (contentRevision?: string) => {
   const result = await active().operations.execute('design_render',
    { workingCopyId, artboardId: 'artboard-landing-desktop', ...(contentRevision ? { contentRevision } : {}) },
    { kind: 'human', trustedLocal: true });
   if (!result.ok || result.data.status !== 'ready' || !result.data.previewUrl) throw new Error('Preview unavailable in test');
   return { ...result.data, previewUrl: result.data.previewUrl };
  };
  const previous = await render();
  const readOriginal = async () => (await active().workspace.openSnapshot(workingCopyId, previous.contentRevision, { requireSaved: true })).readBytes('src/landing.html');
  const originalEntry = await readOriginal();
  const metadata = path.join(stateDir, 'renders', previous.renderId + '.json');
  const originalMetadata = await readFile(metadata);
  expect((await fetch(previous.previewUrl)).status).toBe(200);
  await atomicProjectWrite(projectRoot, 'src/landing.html', '<!doctype html><title>New current preview</title>');
  const latest = await render();
  await service.close();
  for (const entry of [previous, latest]) await ageTree(path.join(stateDir, 'builds', entry.renderId), old);
  const advance = advanceStartupGrace();
  service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  advance();
  const preview = (entry: typeof previous) => active().previewOrigin + new URL(entry.previewUrl).pathname;
  await vi.waitFor(() => {
   const db = new DatabaseSync(path.join(stateDir, 'render-index-v1.sqlite'), { readOnly: true });
   try { expect(db.prepare('SELECT build, invalid FROM renders WHERE id = ?').get(previous.renderId)).toMatchObject({ build: null, invalid: 0 }); }
   finally { db.close(); }
  }, { timeout: 5000 });
  expect(await readdir(path.join(stateDir, 'builds'))).toContain(latest.renderId);
  expect((await fetch(preview(previous))).status).toBe(404);
  expect((await fetch(preview(latest))).status).toBe(200);
  expect(await readFile(metadata)).toEqual(originalMetadata);
  expect(await readOriginal()).toEqual(originalEntry);
  const rebuilt = await render(previous.contentRevision);
  expect(rebuilt.renderId).not.toBe(previous.renderId);
  expect(rebuilt.diagnostics.map(entry => entry.code)).not.toContain('render_record_unavailable');
  const response = await fetch(rebuilt.previewUrl);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('Good work starts');
  const replayed = await active().operations.execute('design_screenshot_region', {
   workingCopyId, renderId: previous.renderId, rect: { x: 0, y: 0, width: 150, height: 100 },
  }, { kind: 'human', trustedLocal: true });
  expect(replayed).toMatchObject({ ok: true, data: { renderId: previous.renderId, contentRevision: previous.contentRevision } });
  expect(await readFile(metadata)).toEqual(originalMetadata);
 } finally {
  await service?.close();
  await rm(root, { force: true, recursive: true });
 }
});

it('protects two displayed local documents through grace and local remount, then evicts the released document', async () => {
 makeCacheSmall();
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-display-cache-'));
 const projectRoot = path.join(root, 'project'), stateDir = path.join(root, 'state');
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 const clock = performance.now.bind(performance);
 const time = vi.spyOn(performance, 'now');
 try {
  await createDemoProject(projectRoot);
  await seedVerifiedCacheClock(stateDir);
  const running = service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  const { workingCopyId } = await running.workspace.openProject({ rootPath: projectRoot });
  const render = async (artboardId = 'artboard-landing-desktop') => {
   const result = await running.operations.execute('design_render', { workingCopyId, artboardId }, { kind: 'human', trustedLocal: true });
   if (!result.ok || !result.data.previewUrl) throw new Error('Missing preview');
   return result.data;
  };
  const previous = await render();
  await atomicProjectWrite(projectRoot, 'src/landing.html', '<!doctype html><title>Next document</title>');
  const latest = await render();
  const advance = 20 * 60_000;
  time.mockImplementation(() => clock() + advance);
  const display = (id: string, leaseId: string, release = false) => fetch(running.controlOrigin + previewLeasePath, {
   method: 'POST', headers: { Origin: running.controlOrigin, Authorization: 'Bearer ' + running.token, 'Content-Type': 'application/json' },
   body: JSON.stringify({ workingCopyId, renderId: id, leaseId, release }),
  });
  const first = '00000000-0000-4000-8000-000000000001';
  const second = '00000000-0000-4000-8000-000000000002';
  const remount = '00000000-0000-4000-8000-000000000003';
  expect((await display(previous.renderId, first)).status).toBe(204);
  expect((await display(latest.renderId, second)).status).toBe(204);
  await new Promise(resolve => setTimeout(resolve, 1100));
  expect((await fetch(previous.previewUrl ?? '')).status).toBe(200);
  expect((await fetch(latest.previewUrl ?? '')).status).toBe(200);
  expect((await display(previous.renderId, first, true)).status).toBe(204);
  expect((await display(previous.renderId, remount)).status).toBe(204);
  expect((await fetch(previous.previewUrl ?? '')).status).toBe(200);
  expect((await display(previous.renderId, remount, true)).status).toBe(204);
  time.mockImplementation(() => clock() + advance * 2);
  await render('artboard-landing-mobile');
  await vi.waitFor(async () => expect(await readdir(path.join(stateDir, 'builds'))).not.toContain(previous.renderId), { timeout: 5000 });
  expect((await fetch(previous.previewUrl ?? '')).status).toBe(404);
 } finally {
  time.mockRestore();
  await service?.close();
  await rm(root, { force: true, recursive: true });
 }
});

it('retains the displayed document through a same-origin local restart after an authorized heartbeat', async () => {
 makeCacheSmall();
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-restart-preview-'));
 const stateDir = path.join(root, 'state'), project = path.join(root, 'project');
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 try {
  await createDemoProject(project);
  await seedVerifiedCacheClock(stateDir);
  service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  const running = service;
  const { workingCopyId } = await service.workspace.openProject({ rootPath: project });
  const render = async () => {
   const response = await running.operations.execute('design_render', {
    workingCopyId, artboardId: 'artboard-landing-desktop',
   }, { kind: 'human', trustedLocal: true });
   if (!response.ok || !response.data.previewUrl) throw new Error('Missing preview');
   return { ...response.data, previewUrl: response.data.previewUrl };
  };
  const previous = await render();
  await atomicProjectWrite(project, 'src/admin.html', '<!doctype html><title>Independent canvas change</title>');
  const latest = await render();
  expect(latest.renderId).not.toBe(previous.renderId);
  expect(latest.dependencyDigest).toBe(previous.dependencyDigest);
  await ageTree(path.join(stateDir, 'builds', previous.renderId), old);
  const payload = { workingCopyId, renderId: previous.renderId, leaseId: '00000000-0000-4000-8000-000000000001', release: false };
  const controlPath = running.controlOrigin + previewLeasePath;
  const unauthenticated = { Origin: running.controlOrigin, 'Content-Type': 'application/json' };
  expect((await fetch(controlPath, { method: 'POST', headers: unauthenticated, body: JSON.stringify(payload) })).status).toBe(401);
  const authenticatedFetch = { ...unauthenticated, 'Sec-Fetch-Site': 'same-origin' };
  const bootstrap = async () => {
   const identity = await fetch(running.controlOrigin + '/api/identity', { headers: authenticatedFetch });
   const proof = identity.headers.get(previewSessionHeader);
   if (!proof) throw new Error('Local display session was not issued');
   return proof;
  };
  const sendLease = (proof: string) => fetch(controlPath, {
   method: 'POST', headers: { ...authenticatedFetch, [previewSessionHeader]: proof }, body: JSON.stringify(payload),
  });
  expect((await sendLease(await bootstrap())).status).toBe(204);
  expect((await sendLease(await bootstrap())).status).toBe(403);
  const orphan = await cacheBuild(stateDir, 56, { staging: true });
  await service.close();
  service = await createService({
   stateDir, controlPort: Number(new URL(running.controlOrigin).port), previewPort: Number(new URL(running.previewOrigin).port),
  });
  expect(service.previewOrigin).toBe(running.previewOrigin);
  await expect(lstat(orphan.build)).resolves.toBeDefined();
  expect((await fetch(previous.previewUrl)).status).toBe(200);
 } finally { await service?.close(); await rm(root, { recursive: true, force: true }); }
});

it('continues serving the previous entry throughout an atomic replay generation switch', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-cache-replay-switch-'));
 const stateDir = path.join(root, 'state'), project = path.join(root, 'project');
 const publishing = deferred<void>(), resume = deferred<void>();
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 try {
  await createDemoProject(project);
  await atomicProjectWrite(project, 'src/preview.css', 'body { color: navy; }');
  await atomicProjectWrite(project, 'src/landing.html', '<!doctype html><link rel="stylesheet" href="./preview.css"><p>Preview</p>');
  const running = service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  const { workingCopyId } = await running.workspace.openProject({ rootPath: project });
  const actor = { kind: 'human' as const, trustedLocal: true };
  const rendered = await running.operations.execute('design_render', { workingCopyId, artboardId: 'artboard-landing-desktop' }, actor);
  if (!rendered.ok || !rendered.data.previewUrl) throw new Error('Fixture render unavailable');
  const { renderId, previewUrl } = rendered.data;
  const build = path.join(stateDir, 'builds', renderId);
  const entry = new URL(previewUrl);
  const css = new URL('preview.css', entry);
  await rm(path.join(build, 'output', 'src', 'preview.css'));
  beforeRename.mockImplementation(target => {
   if (target === path.join(build, '.preview-output')) { publishing.resolve(); return resume.promise; }
  });
  const replay = running.operations.execute('design_screenshot_region', {
   workingCopyId, renderId, rect: { x: 0, y: 0, width: 60, height: 40 },
  }, actor);
  await Promise.race([publishing.promise, replay.then(result => { throw new Error('Replay did not reach publication: ' + JSON.stringify(result)); })]);
  for (const status of await Promise.all(Array.from({ length: 8 }, async () => (await fetch(entry)).status))) expect(status).toBe(200);
  resume.resolve();
  expect(await replay).toMatchObject({ ok: true, data: { renderId } });
  expect((await fetch(entry)).status).toBe(200);
  expect((await fetch(css)).status).toBe(200);
  await vi.waitFor(() => expect(lstat(path.join(build, 'output'))).rejects.toMatchObject({ code: 'ENOENT' }));
  const selected = await readFile(path.join(build, '.preview-output'), 'utf8');
  const interrupted = path.join(build, 'output.g-00000000-0000-4000-8000-000000000001');
  await cp(path.join(build, selected), interrupted, { recursive: true });
  await service.close();
  service = await createService({
   stateDir, controlPort: Number(new URL(running.controlOrigin).port), previewPort: Number(entry.port),
  });
  await vi.waitFor(() => expect(lstat(interrupted)).rejects.toMatchObject({ code: 'ENOENT' }));
  expect(await readFile(path.join(build, '.preview-output'), 'utf8')).toBe(selected);
  expect((await fetch(entry)).status).toBe(200);
  expect((await fetch(css)).status).toBe(200);
 } finally { resume.resolve(); await service?.close(); await rm(root, { recursive: true, force: true }); }
});

it.each(['root', 'entry'])('serves 404 for a warmed output with a corrupt %s and rebuilds the revision', async damaged => {
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-cache-corrupt-output-'));
 const stateDir = path.join(root, 'state'), project = path.join(root, 'project');
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 try {
  await createDemoProject(project);
  const running = service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  const { workingCopyId, contentRevision } = await running.workspace.openProject({ rootPath: project });
  const input = { workingCopyId, contentRevision, artboardId: 'artboard-landing-desktop' };
  const actor = { kind: 'human' as const, trustedLocal: true };
  const run = () => running.operations.execute('design_render', input, actor);
  const first = await run();
  if (!first.ok || !first.data.previewUrl) throw new Error('Missing initial preview');
  expect((await fetch(first.data.previewUrl)).status).toBe(200);
  const output = path.join(stateDir, 'builds', first.data.renderId, 'output');
  if (damaged === 'root') {
   await rm(output, { recursive: true });
   await writeFile(output, 'damaged output');
  } else {
   const entry = path.join(output, new URL(first.data.previewUrl).pathname.split('/').slice(3).join('/'));
   await rm(entry);
   await mkdir(entry);
  }
  expect((await fetch(first.data.previewUrl)).status).toBe(404);
  const next = await run();
  if (!next.ok || !next.data.previewUrl) throw new Error('Missing replacement preview');
  expect(next.data.renderId).not.toBe(first.data.renderId);
  expect((await fetch(next.data.previewUrl)).status).toBe(200);
 } finally { await service?.close(); await rm(root, { recursive: true, force: true }); }
});
