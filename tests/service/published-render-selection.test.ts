import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serverFixture } from './server-harness.js';
import { largeCatalog } from '../performance/catalog-fixture.js';
import { createService } from '../../src/service/index.js';
import { createWorkspaceService } from '../../src/project/index.js';
import { historyPrefix } from '../../src/project/revisions.js';
import * as paths from '../../src/project/paths.js';

let fixture: Awaited<ReturnType<typeof serverFixture>>;
let service: Awaited<ReturnType<typeof createService>>;
let workingCopyId: string, historicRevision: string;
const actor = { kind: 'human' as const, trustedLocal: false };
beforeAll(async () => {
 fixture = await serverFixture(async (root, catalog) => {
  if (catalog !== 'business') return;
  await largeCatalog(root, 80, 0);
  const workspace = await createWorkspaceService({ stateDir: path.join(root, '.system/local/profile-registry'), watch: false });
  try {
   const project = await workspace.openProject({ rootPath: root });
   historicRevision = project.contentRevision;
   await workspace.ensureSnapshot(project.workingCopyId, historicRevision);
  } finally { await workspace.close(); }
 });
 service = await createService(fixture);
 const copy = (await service.workspace.listWorkingCopies()).find(entry => entry.projectId === fixture.business.projectId);
 if (!copy) throw new Error('Missing Business');
 workingCopyId = copy.workingCopyId;
}, 60000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await service?.close(); await rm(fixture.directory, { recursive: true, force: true }); });
const render = (contentRevision = fixture.business.contentRevision) => service.operations.execute('design_render', { workingCopyId, contentRevision, artboardId: 'artboard-landing-desktop' }, actor);

test('current published render verifies one saved selected chain and reuses the same ready cache record', async () => {
 const read = vi.spyOn(paths, 'readProjectBytes');
 const live = vi.spyOn(service.workspace, 'getProjectRevision').mockRejectedValue(new Error('No live scan'));
 const first = await render();
 expect(first).toMatchObject({ ok: true, data: { status: 'ready' } });
 expect(read.mock.calls.filter(([, file]) => file.endsWith('/artboard.json'))).toHaveLength(1);
 read.mockClear();
 const second = await render();
 if (!first.ok || !second.ok) throw new Error('Render failed');
 expect(second.data.renderId).toBe(first.data.renderId);
 expect(read.mock.calls.filter(([, file]) => file.endsWith('/artboard.json'))).toHaveLength(1);
 expect(live).not.toHaveBeenCalled();
 const worksCopy = (await service.workspace.listWorkingCopies()).find(entry => entry.projectId === fixture.works.projectId);
 if (!worksCopy) throw new Error('Missing Works');
 expect(await service.operations.execute('design_render', { workingCopyId: worksCopy.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: fixture.works.contentRevision }, actor)).toMatchObject({ ok: true, data: { status: 'ready', projectId: fixture.works.projectId, workingCopyId: worksCopy.workingCopyId } });
});

test('historical render keeps the full saved topology path', async () => {
 expect(historicRevision).not.toBe(fixture.business.contentRevision);
 const read = vi.spyOn(paths, 'readProjectBytes');
 expect(await render(historicRevision)).toMatchObject({ ok: true, data: { status: 'ready', contentRevision: historicRevision } });
 expect(read.mock.calls.filter(([, file]) => file.endsWith('/artboard.json')).length).toBeGreaterThan(1);
});

test('warm selected-chain corruption is permanent and unrelated saved corruption still fails full audit', async () => {
 const root = path.join(fixture.roots.business, historyPrefix(fixture.business.contentRevision), 'files');
 for (const file of ['canvases/landing/pages/perf-0/artboards/frame-0/artboard.json', 'canvases/landing/pages/perf-0/page.json', 'canvases/landing/canvas.json']) {
  const target = path.join(root, file), bytes = await readFile(target);
  try {
   await writeFile(target, 'corrupt selected chain');
   expect(await render()).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  } finally { await writeFile(target, bytes); }
 }
 const manifest = path.join(fixture.roots.business, historyPrefix(fixture.business.contentRevision), 'manifest.json');
 const originalManifest = await readFile(manifest);
 const repair = vi.spyOn(service.workspace, 'ensureSnapshot').mockRejectedValue(new Error('Published history cannot be reconstructed'));
 try {
  await rm(manifest);
  expect(await render()).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  expect(repair).not.toHaveBeenCalled();
 } finally { await writeFile(manifest, originalManifest); repair.mockRestore(); }
 const unrelated = path.join(root, 'src/perf-79.html'), bytes = await readFile(unrelated);
 try {
  await writeFile(unrelated, 'corrupt unrelated source');
  expect(await render()).toMatchObject({ ok: true, data: { status: 'ready' } });
  await expect(service.workspace.getSnapshot(workingCopyId, fixture.business.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
 } finally { await writeFile(unrelated, bytes); }
});

test('a cached render cannot bypass publication invalidation', async () => {
 const source = path.join(fixture.roots.business, 'src/perf-79.html'), bytes = await readFile(source);
 try {
  await writeFile(source, 'changed live publication');
  await vi.waitFor(async () => { expect(await render()).toMatchObject({ ok: false, error: { code: 'publication_invalid' } }); }, { timeout: 3000 });
 } finally { await writeFile(source, bytes); }
});
