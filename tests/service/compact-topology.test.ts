import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createService } from '../../src/service/index.js';
import * as paths from '../../src/project/paths.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { serverFixture } from './server-harness.js';
import { largeCatalog } from '../performance/catalog-fixture.js';

let fixture: Awaited<ReturnType<typeof serverFixture>>;
let service: Awaited<ReturnType<typeof createService>>;
let workingCopyId: string;
const actor = { kind: 'human' as const, trustedLocal: false };
beforeAll(async () => {
 fixture = await serverFixture(async (root, catalog) => {
  if (catalog !== 'business') return;
  await largeCatalog(root, 80, 0);
  const file = path.join(root, 'canvases/landing/pages/perf-0/artboards/frame-0/artboard.json');
  const value = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  await writeFile(file, JSON.stringify({ ...value, extensions: { documentation: 'Context not needed to paint a frame'.repeat(1024) } }));
 });
 service = await createService(fixture);
 const copy = (await service.workspace.listWorkingCopies()).find(item => item.projectId === fixture.business.projectId);
 if (!copy) throw new Error('Missing Business');
 workingCopyId = copy.workingCopyId;
}, 60000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await service?.close(); await rm(fixture.directory, { recursive: true, force: true }); });

test('discovery avoids eager project/graph/source hydration and keeps current status and authorization', async () => {
 const project = vi.spyOn(service.workspace, 'getProjectRevision').mockRejectedValue(new Error('No live source hydration'));
 const audit = vi.spyOn(service.workspace, 'getSnapshot').mockRejectedValue(new Error('No full saved audit'));
 const read = vi.spyOn(paths, 'readProjectBytes');
 expect(await service.operations.execute('design_list_projects', {}, actor)).toMatchObject({ ok: true, data: { projects: expect.arrayContaining([expect.objectContaining({ name: expect.any(String), publication: { ...fixture.status.catalogs[0], guide: fixture.status.guide, storeTreeDigest: fixture.status.storeTreeDigest, checkedAt: fixture.status.checkedAt, lastAttempt: 'ok', freshness: 'current' } })]) } });
 expect(project).not.toHaveBeenCalled(); expect(audit).not.toHaveBeenCalled();
 expect(read.mock.calls.every(([, file]) => file.endsWith('/manifest.json') || file.endsWith('/design.manifest.json'))).toBe(true);
 const count = read.mock.calls.length;
 const unauthorized = await fetch(`${service.controlListenerOrigin}/api/operations/design_list_projects`, { method: 'POST', headers: { Host: new URL(service.controlOrigin).host, Origin: service.controlOrigin, 'Content-Type': 'application/json' }, body: '{}' });
 expect(unauthorized.status).toBe(403);
 expect(read).toHaveBeenCalledTimes(count);
 const status = { ...fixture.status, checkedAt: new Date(Date.now() - 3600000).toISOString() };
 try {
  await writeFile(fixture.server.publicationFile, JSON.stringify(status));
  expect(await service.operations.execute('design_list_projects', {}, actor)).toMatchObject({ ok: true, data: { projects: expect.arrayContaining([expect.objectContaining({ publication: expect.objectContaining({ freshness: 'stale' }) })]) } });
 } finally { await writeFile(fixture.server.publicationFile, JSON.stringify(fixture.status)); }
});

test('compact pages read each artboard once, retain geometry and pin cursors; legacy full context stays exact', async () => {
 const full = await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', limit: 200 }, actor);
 if (!full.ok || !full.data.topology) throw new Error('Missing full topology');
 const read = vi.spyOn(paths, 'readProjectBytes');
 const ids: string[] = [];
 let cursor: string | undefined;
 do {
  const result = await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', topologyView: 'compact', limit: 20, cursor }, actor);
  if (!result.ok || !result.data.topology) throw new Error(`Missing compact topology: ${JSON.stringify(result)}`);
  expect(result.data.contentRevision).toBe(full.data.contentRevision);
  const rows = [...result.data.topology.canvases, ...result.data.topology.pages, ...result.data.topology.artboards];
  expect(rows.length).toBeLessThanOrEqual(20);
  ids.push(...rows.map(row => row.value.id));
  for (const row of result.data.topology.artboards) {
   const original = full.data.topology.artboards.find(item => item.value.id === row.value.id);
   expect(row).toEqual({ ...original, value: { ...original?.value, extensions: undefined } });
  }
  cursor = result.data.nextCursor;
  if (cursor) expect(await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', cursor }, actor)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
 } while (cursor);
 expect(new Set(ids).size).toBe(full.data.total);
 const boardReads = read.mock.calls.filter(([, file]) => file.endsWith('/artboard.json'));
 expect(boardReads).toHaveLength(full.data.topology.artboards.length);
 expect(new Set(boardReads.map(([, file]) => file)).size).toBe(boardReads.length);
 expect(read.mock.calls.some(([, file]) => file.includes('/files/src/') || file.includes('/files/design.graph.json'))).toBe(false);
 expect(await service.operations.execute('design_get_context', { workingCopyId, detail: 'summary', topologyView: 'compact' }, actor)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
});

test('warm compact reads verify consumed saved bytes; full audit still rejects unrelated saved corruption', async () => {
 const saved = path.join(fixture.roots.business, historyPrefix(fixture.business.contentRevision), 'files');
 const board = path.join(saved, 'canvases/landing/pages/perf-0/artboards/frame-0/artboard.json');
 const original = await readFile(board);
 try {
  await writeFile(board, 'corrupt');
  expect(await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', topologyView: 'compact', limit: 200 }, actor)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
 } finally { await writeFile(board, original); }
 const source = path.join(saved, 'src/perf-79.html'), bytes = await readFile(source);
 try {
  await writeFile(source, 'corrupt unrelated source');
  expect(await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', topologyView: 'compact', limit: 20 }, actor)).toMatchObject({ ok: true });
  await expect(service.workspace.getSnapshot(workingCopyId, fixture.business.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
 } finally { await writeFile(source, bytes); }
});

test('initial compact navigation finds a late saved selection without reading all artboards or graph/source', async () => {
 const live = vi.spyOn(service.workspace, 'getProjectRevision').mockRejectedValue(new Error('No extra live scan'));
 const read = vi.spyOn(paths, 'readProjectBytes');
 const artboardId = 'artboard-perf-79';
 const result = await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', topologyView: 'compact', limit: 20, navigationArtboardId: artboardId }, actor);
 if (!result.ok || !result.data.topology) throw new Error('Missing compact navigation');
 expect(result.data.navigationSelection).toEqual({ artboardId, pageId: 'page-perf-1', canvasId: 'canvas-landing' });
 expect(result.data.contentRevision).toBe(fixture.business.contentRevision);
 expect(result.data.topology.artboards.some(({ value }) => value.id === artboardId)).toBe(false);
 const worksCopy = (await service.workspace.listWorkingCopies()).find(copy => copy.projectId === fixture.works.projectId);
 if (!worksCopy) throw new Error('Missing Works');
 const other = await service.operations.execute('design_get_context', { workingCopyId: worksCopy.workingCopyId, detail: 'topology', topologyView: 'compact', limit: 1, navigationArtboardId: artboardId }, actor);
 if (!other.ok) throw new Error('Missing Works context');
 expect(other.data.projectId).toBe(fixture.works.projectId);
 expect(other.data.navigationSelection).toBeUndefined();
 const boards = read.mock.calls.filter(([, file]) => file.endsWith('/artboard.json'));
 expect(boards).toHaveLength(result.data.topology.artboards.length + 1);
 expect(boards.filter(([, file]) => file.includes('/perf-1/'))).toHaveLength(1);
 expect(live).not.toHaveBeenCalled();
 expect(read.mock.calls.some(([, file]) => file.includes('/files/src/') || file.includes('/files/design.graph.json'))).toBe(false);
 read.mockClear();
 const present = await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', topologyView: 'compact', limit: 20, navigationArtboardId: 'artboard-landing-desktop' }, actor);
 if (!present.ok || !present.data.topology) throw new Error('Missing first-packet navigation');
 expect(present.data.navigationSelection).toEqual({ artboardId: 'artboard-landing-desktop', pageId: 'page-perf-0', canvasId: 'canvas-landing' });
 expect(read.mock.calls.filter(([, file]) => file.endsWith('/artboard.json'))).toHaveLength(present.data.topology.artboards.length);
 if (!result.data.nextCursor) throw new Error('Missing cursor');
 expect(await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', topologyView: 'compact', cursor: result.data.nextCursor, navigationArtboardId: artboardId }, actor)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
 const saved = path.join(fixture.roots.business, historyPrefix(fixture.business.contentRevision), 'files/canvases/landing/pages/perf-1/artboards/frame-39/artboard.json');
 const bytes = await readFile(saved);
 try {
  await writeFile(saved, 'corrupt selected navigation');
  expect(await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', topologyView: 'compact', limit: 1, navigationArtboardId: artboardId }, actor)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
 } finally { await writeFile(saved, bytes); }
});

test('source invalidation prevents reusing the startup navigation index', async () => {
 const source = path.join(fixture.roots.business, 'src/perf-79.html'), bytes = await readFile(source);
 try {
  await writeFile(source, 'changed published generation');
  await vi.waitFor(async () => {
   expect(await service.operations.execute('design_get_context', { workingCopyId, detail: 'topology', topologyView: 'compact', limit: 1, navigationArtboardId: 'artboard-perf-79' }, actor)).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
  }, { timeout: 3000 });
 } finally { await writeFile(source, bytes); }
});
