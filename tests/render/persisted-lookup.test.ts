import { DatabaseSync } from 'node:sqlite';
import { sweepPreviewCache } from '../../src/render/preview-cache-sweep.js';
import { previewCacheDefaults } from '../../src/render/preview-cache-config.js';
import { ageTree, old } from './preview-cache-fixture.js';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { RenderHistory } from '../../src/render/render-history.js';
import { readyRenderKeys } from '../../src/render/render-keys.js';
import { createRendererService } from '../../src/render/index.js';
import { renderHarness } from './harness.js';

const read = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async importOriginal => {
 const original = await importOriginal<typeof import('node:fs/promises')>();
 return {
  ...original,
  readFile: (...args: Parameters<typeof original.readFile>) => {
   read(args[0]);
   return original.readFile(...args);
  },
 };
});

it('loads the first saved render ID without reading unrelated render metadata', async () => {
 const h = await renderHarness();
 const stateDir = path.join(h.dir, 'renderer');
 const renders = path.join(stateDir, 'renders');
 const restarted = createRendererService({ workspace: h.workspace, stateDir, controlOrigin: h.controlOrigin, previewOrigin: h.previewOrigin });
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  const otherRecord = path.join(renders, 'render-00000000-0000-4000-8000-000000000000.json');
  await mkdir(renders, { recursive: true });
  await writeFile(otherRecord, '{"incomplete":true}');
  read.mockClear();

  await expect(restarted.getRender(record.renderId)).resolves.toMatchObject({ renderId: record.renderId });
  expect(read).not.toHaveBeenCalledWith(otherRecord);
  expect(read).toHaveBeenCalledWith(path.join(renders, record.renderId + '.json'));
 } finally { await restarted.close(); await h.close(); }
});

it('opens a verified source snapshot once for simultaneous identical render requests', async () => {
 const h = await renderHarness();
 const openSnapshot = vi.spyOn(h.workspace, 'openSnapshot');
 try {
  const request = { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: h.project.contentRevision };
  const records = await Promise.all(Array.from({ length: 8 }, () => h.renderer.render(request)));
  expect(records[0]?.status).toBe('ready');
  expect(new Set(records.map(record => record.renderId)).size).toBe(1);
  expect(openSnapshot).toHaveBeenCalledTimes(1);
 } finally { openSnapshot.mockRestore(); await h.close(); }
});

it('reconciles legacy records added after the index was populated', async () => {
 const h = await renderHarness();
 const stateDir = path.join(h.dir, 'renderer');
 const renders = path.join(stateDir, 'renders');
 const input = { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' };
 const createRenderer = () => createRendererService({ workspace: h.workspace, stateDir, controlOrigin: h.controlOrigin, previewOrigin: h.previewOrigin });
 const restarted = createRenderer();
 try {
  const ready = await h.renderer.render(input);
  expect((await restarted.render(input)).renderId).toBe(ready.renderId);
  await restarted.close();
  const legacyId = 'render-00000000-0000-4000-8000-000000000001';
  const oldOutput = JSON.parse(await readFile(path.join(renders, ready.renderId + '.output.json'), 'utf8'));
  delete oldOutput.renderId;
  delete oldOutput.dependencyDigest;
  await writeFile(path.join(renders, legacyId + '.output.json'), JSON.stringify(oldOutput));
  await writeFile(path.join(renders, legacyId + '.json'), JSON.stringify({
   ...ready, renderId: legacyId, status: 'ready', createdAt: '2099-01-01T00:00:00.000Z',
   previewUrl: ready.previewUrl?.replace(ready.renderId, legacyId),
  }));
  const next = createRenderer();
  try {
   await expect(next.getRender(legacyId)).resolves.toMatchObject({ renderId: legacyId });
   // The orphan metadata has no output. It cannot replace an available render.
   await expect(next.render(input)).resolves.toMatchObject({ renderId: ready.renderId });
  } finally { await next.close(); }
  const builds = path.join(stateDir, 'builds');
  await cp(path.join(builds, ready.renderId), path.join(builds, legacyId), { recursive: true });
  const restored = createRenderer();
  try {
   await expect(restored.render(input)).resolves.toMatchObject({ renderId: legacyId });
  } finally { await restored.close(); }
 } finally { await restarted.close(); await h.close(); }
});


it('reuses the older saved output after the newest indexed metadata and build files disappear', async () => {
 const h = await renderHarness();
 const stateDir = path.join(h.dir, 'renderer');
 const renders = path.join(stateDir, 'renders');
 const input = { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' };
 const restarted = createRendererService({ workspace: h.workspace, stateDir, controlOrigin: h.controlOrigin, previewOrigin: h.previewOrigin });
 const history = new RenderHistory(stateDir);
 try {
  const ready = await h.renderer.render(input);
  const newest = await Promise.all(Array.from({ length: 10 }, async (_, index) => {
   const id = `render-00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
   const filename = path.join(renders, id + '.json');
   await writeFile(filename, JSON.stringify({
    ...ready, renderId: id, createdAt: '2099-01-01T00:00:00.000Z',
    previewUrl: ready.previewUrl?.replace(ready.renderId, id),
   }));
   return filename;
  }));
  await history.prepare();
  await history.finishImport();
  await Promise.all(newest.slice(0, 4).map(filename => rm(filename)));
  await expect(restarted.render(input)).resolves.toMatchObject({ renderId: ready.renderId });
  await expect(restarted.render(input)).resolves.toMatchObject({ renderId: ready.renderId });
  expect([...history.candidates('revision', readyRenderKeys(ready).revision)]).toEqual([ready.renderId]);
 } finally { await history.close(); await restarted.close(); await h.close(); }
});

it('recovers a repaired legacy JSON file even when the render directory did not change', async () => {
 const h = await renderHarness();
 const stateDir = path.join(h.dir, 'renderer');
 const initial = new RenderHistory(stateDir);
 const restarted = new RenderHistory(stateDir);
 try {
  const ready = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  const id = 'render-00000000-0000-4000-8000-000000000099';
  const filename = path.join(stateDir, 'renders', id + '.json');
  await writeFile(filename, '{broken');
  await initial.prepare();
  expect(initial.warnings()).toContainEqual(expect.objectContaining({ code: 'render_record_unavailable' }));
  await initial.close();

  await writeFile(filename, JSON.stringify({ ...ready, renderId: id, previewUrl: ready.previewUrl?.replace(ready.renderId, id), createdAt: '2099-01-01T00:00:00.000Z' }));
  await cp(path.join(stateDir, 'builds', ready.renderId), path.join(stateDir, 'builds', id), { recursive: true });
  const metadata = JSON.parse(await readFile(path.join(stateDir, 'renders', ready.renderId + '.output.json'), 'utf8'));
  await writeFile(path.join(stateDir, 'renders', id + '.output.json'), JSON.stringify({ ...metadata, renderId: id }));
  await restarted.prepare();
  expect([...restarted.candidates('revision', readyRenderKeys(ready).revision)]).toEqual([id, ready.renderId]);
  expect(restarted.warnings()).toEqual([]);
 } finally { await initial.close(); await restarted.close(); await h.close(); }
});

it('rebuilds a damaged SQLite index from saved JSON and reuses the original render ID', async () => {
 const h = await renderHarness();
 const stateDir = path.join(h.dir, 'renderer');
 const input = { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' };
 const restored = createRendererService({ workspace: h.workspace, stateDir, controlOrigin: h.controlOrigin, previewOrigin: h.previewOrigin });
 try {
  const ready = await h.renderer.render(input);
  await h.renderer.close();
  const record = path.join(stateDir, 'renders', ready.renderId + '.json');
  const saved = await readFile(record);
  await writeFile(path.join(stateDir, 'render-index-v1.sqlite'), 'Not a SQLite database');
  await expect(restored.render(input)).resolves.toMatchObject({ renderId: ready.renderId });
  expect(await readFile(record)).toEqual(saved);
 } finally { await restored.close(); await h.close(); }
});

it('retries initialization after a temporary render directory error clears in the same process', async () => {
 const h = await renderHarness();
 const stateDir = path.join(h.dir, 'renderer');
 const renders = path.join(stateDir, 'renders');
 const history = new RenderHistory(stateDir);
 try {
  const ready = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  await h.renderer.close();
  const copied = renders + '-saved';
  await rename(renders, copied);
  await writeFile(renders, 'Temporary file where the render directory should be');
  await history.prepare();
  expect(history.warnings()).toContainEqual(expect.objectContaining({ code: 'render_index_unavailable' }));
  await rm(renders);
  await rename(copied, renders);
  await history.prepare();
  expect(history.warnings()).toEqual([]);
  expect([...history.candidates('revision', readyRenderKeys(ready).revision)]).toEqual([ready.renderId]);
 } finally { await history.close(); await h.close(); }
});

it('drops a missing output key on lookup and leaves evicted historical records unkeyed after cold import', async () => {
 const h = await renderHarness();
 const stateDir = path.join(h.dir, 'renderer');
 const input = { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' };
 let history: RenderHistory | undefined;
 try {
  const original = await h.renderer.render(input);
  const build = path.join(stateDir, 'builds', original.renderId);
  await rm(build, { recursive: true });
  const repaired = await h.renderer.render(input);
  expect(repaired.renderId).not.toBe(original.renderId);
  const db = new DatabaseSync(path.join(stateDir, 'render-index-v1.sqlite'), { readOnly: true });
  try {
   expect(db.prepare('SELECT frame, revision, build FROM renders WHERE id = ?').get(original.renderId))
    .toMatchObject({ frame: null, revision: null, build: null });
  } finally { db.close(); }
  await h.renderer.close();
  for (const suffix of ['', '-wal', '-shm']) await rm(path.join(stateDir, 'render-index-v1.sqlite' + suffix), { force: true });
  await ageTree(path.join(stateDir, 'builds', repaired.renderId), old);
  // The saved build has a current marker; remove it to model an alternate already selected away from.
  await rm(path.join(stateDir, 'builds', repaired.renderId, '.current'));
  const swept = await sweepPreviewCache({
   stateDir, config: { ...previewCacheDefaults, keepRecent: 0 }, signal: new AbortController().signal,
   isRegistered: () => true, current: async () => undefined, protected: () => false,
   beginEviction: () => () => {}, evicted: () => {},
  });
  expect(swept.removed).toBe(1);
  history = new RenderHistory(stateDir);
  await history.prepare();
  expect([...history.candidates('revision', readyRenderKeys(original).revision)]).toEqual([]);
  const cold = new DatabaseSync(path.join(stateDir, 'render-index-v1.sqlite'), { readOnly: true });
  try {
   expect(cold.prepare('SELECT frame, revision, build FROM renders WHERE id = ?').get(repaired.renderId))
    .toMatchObject({ frame: null, revision: null, build: null });
  } finally { cold.close(); }
 } finally { await history?.close(); await h.close(); }
});

it('rejects a missing declared CSS asset in a warm reuse lookup and a cold index import', async () => {
 const { atomicProjectWrite } = await import('../../src/project/paths.js');
 const h = await renderHarness(async root => {
  await atomicProjectWrite(root, 'src/preview.css', 'body { color: navy; }');
  await atomicProjectWrite(root, 'src/landing.html', '<!doctype html><link rel="stylesheet" href="./preview.css"><p>Preview</p>');
 });
 const state = path.join(h.dir, 'renderer');
 const index = path.join(state, 'render-index-v1.sqlite');
 const request = { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' };
 const assertUnkeyed = (id: string) => {
  const db = new DatabaseSync(index, { readOnly: true });
  try {
   expect(db.prepare('SELECT build, revision, frame FROM renders WHERE id = ?').get(id))
    .toMatchObject({ build: null, revision: null, frame: null });
  } finally { db.close(); }
 };
 const removeCss = (id: string) => rm(path.join(state, 'builds', id, 'output', 'src', 'preview.css'));
 const cold = new RenderHistory(state);
 try {
  const original = await h.renderer.render(request);
  await removeCss(original.renderId);
  const repaired = await h.renderer.render(request);
  expect(repaired.renderId).not.toBe(original.renderId);
  assertUnkeyed(original.renderId);
  const prefix = h.previewOrigin + '/renders/' + repaired.renderId + '/src/';
  expect((await fetch(prefix + 'landing.html')).status).toBe(200);
  expect((await fetch(prefix + 'preview.css')).status).toBe(200);
  await h.renderer.close();
  await removeCss(repaired.renderId);
  for (const suffix of ['', '-wal', '-shm']) await rm(index + suffix, { force: true });
  await cold.prepare();
  await cold.finishImport();
  assertUnkeyed(repaired.renderId);
 } finally { await cold.close(); await h.close(); }
});
