import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serverFixture } from './server-harness.js';
import { largeCatalog } from '../performance/catalog-fixture.js';
import { createWorkspaceService } from '../../src/project/index.js';
import { systemSchema } from '../../src/contracts/system.js';
import { createDesignService } from '../../src/system/index.js';
import { PublicationStore } from '../../src/publication/store.js';
import { createService } from '../../src/service/index.js';
import { createRendererService } from '../../src/render/index.js';
import { historyPrefix } from '../../src/project/revisions.js';
import * as paths from '../../src/project/paths.js';

let fixture: Awaited<ReturnType<typeof serverFixture>>;
let workspace: Awaited<ReturnType<typeof createWorkspaceService>>;
let publication: PublicationStore;
let design: ReturnType<typeof createDesignService>;
let legacy: ReturnType<typeof createDesignService>;
let renderer: ReturnType<typeof createRendererService>;
let workingCopyId: string, historical: string;
beforeAll(async () => {
 fixture = await serverFixture(async (root, catalog) => {
  if (catalog !== 'business') return;
  await largeCatalog(root, 40, 0);
  const old = await createWorkspaceService({ stateDir: path.join(root, '.system/local/old-registry'), watch: false });
  try { const context = await old.openProject({ rootPath: root }); historical = context.contentRevision; await old.ensureSnapshot(context.workingCopyId, historical); }
  finally { await old.close(); }
 });
 workspace = await createWorkspaceService({ stateDir: fixture.stateDir, watch: false });
 publication = new PublicationStore(fixture.server, workspace); await publication.initialize();
 const publishedRevision = async (id: string) => (await publication.metadata(id))[0]?.contentRevision;
 const guide = () => publication.guide();
 design = createDesignService(workspace, { guide, publishedRevision }); legacy = createDesignService(workspace, { guide });
 renderer = createRendererService({ workspace, stateDir: path.join(fixture.directory, 'renders'), mode: 'server', publishedRevision, selectionLocation: (id, board, revision) => publication.selectionLocation(id, board, revision) });
 const entry = (await workspace.listWorkingCopies()).find(copy => copy.projectId === fixture.business.projectId);
 if (!entry) throw new Error('Missing Business'); workingCopyId = entry.workingCopyId;
}, 60000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await renderer?.close(); await publication?.close(); await workspace?.close(); await rm(fixture.directory, { recursive: true, force: true }); });

// The legacy reader populates source keys concurrently; component array order is unspecified.
const componentIdentityOrder = <T extends { components: { id: string }[] }>(value: T) => ({ ...value, components: value.components.toSorted((a, b) => a.id.localeCompare(b.id)) });

test('published metadata/full system outputs match while unpinned reads avoid live scans and unrelated source', async () => {
 const revision = fixture.business.contentRevision;
 const expectedMetadata = await legacy.getSystem(workingCopyId, revision, 'metadata');
 const expectedFull = await legacy.getSystem(workingCopyId, revision);
 const read = vi.spyOn(paths, 'readProjectBytes');
 const scan = vi.spyOn(workspace, 'revision').mockRejectedValue(new Error('No live revision scan'));
 const ensure = vi.spyOn(workspace, 'ensureSnapshot').mockRejectedValue(new Error('No history repair'));
 const audit = vi.spyOn(workspace, 'getSnapshot').mockRejectedValue(new Error('Metadata is not a full history audit'));
 expect(componentIdentityOrder(await design.getSystem(workingCopyId, undefined, 'metadata'))).toEqual(componentIdentityOrder(expectedMetadata));
 expect(componentIdentityOrder(await design.getSystem(workingCopyId, revision))).toEqual(componentIdentityOrder(expectedFull));
 expect(read.mock.calls.some(([, file]) => /\/files\/(src|assets|canvases)\//.test(file))).toBe(false);
 expect(scan).not.toHaveBeenCalled(); expect(ensure).not.toHaveBeenCalled(); expect(audit).not.toHaveBeenCalled();
 const works = (await workspace.listWorkingCopies()).find(copy => copy.projectId === fixture.works.projectId);
 if (!works) throw new Error('Missing Works');
 expect((await design.getSystem(works.workingCopyId, undefined, 'metadata')).contentRevision).toBe(fixture.works.contentRevision);
 await expect(design.getSystem('wc-unknown', undefined, 'metadata')).rejects.toMatchObject({ code: 'project_not_registered' });
});

test('draft rule metadata retains missing-path warnings instead of attempting an undeclared member read', async () => {
 const manifest = await workspace.readManifest(workingCopyId, fixture.business.contentRevision);
 const original = workspace.openSnapshot.bind(workspace);
 vi.spyOn(workspace, 'openSnapshot').mockImplementation(async (...args) => {
  const reader = await original(...args);
  return { ...reader, async readFile(file) {
   const value = await reader.readFile(file);
   if (file !== manifest.designSystem) return value;
   const system = systemSchema.parse(JSON.parse(value.content));
   system.rules.principles = { ...system.rules.principles, status: 'draft', path: 'design-system/rules/not-yet-written.md' };
   return { ...value, content: JSON.stringify(system) };
  } };
 });
 const expected = await legacy.getSystem(workingCopyId, fixture.business.contentRevision, 'metadata');
 const actual = await design.getSystem(workingCopyId, undefined, 'metadata');
 expect(componentIdentityOrder(actual)).toEqual(componentIdentityOrder(expected));
 expect(actual.rules.diagnostics).toContainEqual(expect.objectContaining({ code: 'empty_rule' }));
});

test('an unpinned published render uses the verified revision and retains ready-cache identity', async () => {
 const scan = vi.spyOn(workspace, 'revision').mockRejectedValue(new Error('No live scan before published render'));
 const first = await renderer.render({ workingCopyId, artboardId: 'artboard-landing-desktop' });
 expect(first).toMatchObject({ status: 'ready', contentRevision: fixture.business.contentRevision });
 expect((await renderer.render({ workingCopyId, artboardId: first.artboardId, contentRevision: first.contentRevision })).renderId).toBe(first.renderId);
 expect(scan).not.toHaveBeenCalled();
});

test('selected system corruption or missing saved evidence fails without reconstruction; unrelated bytes retain explicit full audit', async () => {
 const revision = fixture.business.contentRevision;
 const prefix = path.join(fixture.roots.business, historyPrefix(revision));
 const result = await design.getSystem(workingCopyId, revision, 'metadata');
 const light = result.system.tokens.light;
 if (!light) throw new Error('Expected light fixture');
 for (const file of [light, result.system.rules.principles.path, 'design.lock.json']) {
  const target = path.join(prefix, 'files', file), bytes = await readFile(target);
  try { await writeFile(target, 'corrupt saved system'); await expect(design.getSystem(workingCopyId, undefined, 'metadata')).rejects.toMatchObject({ code: 'snapshot_unavailable' }); }
  finally { await writeFile(target, bytes); }
 }
 const manifest = path.join(prefix, 'manifest.json'), bytes = await readFile(manifest);
 const repair = vi.spyOn(workspace, 'ensureSnapshot');
 try { await rm(manifest); await expect(design.getSystem(workingCopyId, undefined, 'metadata')).rejects.toMatchObject({ code: 'snapshot_unavailable' }); expect(repair).not.toHaveBeenCalled(); }
 finally { await writeFile(manifest, bytes); }
 const unrelated = path.join(prefix, 'files/src/perf-39.html'), original = await readFile(unrelated);
 try {
  await writeFile(unrelated, 'corrupt unrelated frame');
  expect((await design.getSystem(workingCopyId, revision, 'metadata')).contentRevision).toBe(revision);
  await expect(workspace.getSnapshot(workingCopyId, revision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
 } finally { await writeFile(unrelated, original); }
});

test('historical system reads retain full audit and never repair missing historical evidence', async () => {
 expect(historical).not.toBe(fixture.business.contentRevision);
 const audit = vi.spyOn(workspace, 'getSnapshot');
 const scan = vi.spyOn(workspace, 'revision').mockRejectedValue(new Error('Pinned history is not a live scan'));
 expect((await design.getSystem(workingCopyId, historical, 'metadata')).contentRevision).toBe(historical);
 expect(audit).toHaveBeenCalledWith(workingCopyId, historical); expect(scan).not.toHaveBeenCalled();
 const file = path.join(fixture.roots.business, historyPrefix(historical), 'files/src/perf-39.html'), bytes = await readFile(file);
 try { await writeFile(file, 'corrupt historical source'); await expect(design.getSystem(workingCopyId, historical, 'metadata')).rejects.toMatchObject({ code: 'snapshot_unavailable' }); }
 finally { await writeFile(file, bytes); }
});

test('createService binds the verified publication into both system and unpinned render handlers', async () => {
 const service = await createService(fixture);
 try {
  const scan = vi.spyOn(service.workspace, 'revision').mockRejectedValue(new Error('Published HTTP/MCP handlers must not scan local source'));
  const actor = { kind: 'human' as const, trustedLocal: false };
  expect(await service.operations.execute('design_get_system', { workingCopyId, detail: 'metadata' }, actor)).toMatchObject({ ok: true, data: { contentRevision: fixture.business.contentRevision, tokenSummary: { passed: true } } });
  expect(await service.operations.execute('design_render', { workingCopyId, artboardId: 'artboard-landing-desktop' }, actor)).toMatchObject({ ok: true, data: { status: 'ready', contentRevision: fixture.business.contentRevision } });
  expect(scan).not.toHaveBeenCalled();
 } finally { await service.close(); }
});

test('current metadata cannot bypass publication invalidation', async () => {
 const file = path.join(fixture.roots.business, 'src/perf-39.html'), bytes = await readFile(file);
 try { await writeFile(file, 'live source changed'); await vi.waitFor(async () => { await expect(design.getSystem(workingCopyId, undefined, 'metadata')).rejects.toMatchObject({ code: 'publication_invalid' }); }, { timeout: 3000 }); }
 finally { await writeFile(file, bytes); }
});
