import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { serverFixture } from './server-harness.js';
import { largeCatalog } from '../performance/catalog-fixture.js';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { PublicationStore } from '../../src/publication/store.js';
import { queryGraph } from '../../src/graph/query.js';
import { graphSidecarSchema, graphQueryResultSchema } from '../../src/contracts/graph.schemas.js';
import type { GraphQueryInput } from '../../src/contracts/graph.types.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { createService } from '../../src/service/index.js';
import { hashBytes } from '../../src/project/paths.js';
import { validateStorePublication } from '../../src/publication/validate-store.js';

let fixture: Awaited<ReturnType<typeof serverFixture>>;
let workspace: Awaited<ReturnType<typeof createWorkspaceService>>;
let publication: PublicationStore;
let workingCopyId: string, otherId: string;
beforeAll(async () => {
 fixture = await serverFixture(async (root, catalog) => { if (catalog === 'business') await largeCatalog(root, 80, 0); });
 workspace = await createWorkspaceService({ stateDir: fixture.stateDir, watch: false });
 publication = new PublicationStore(fixture.server, workspace); await publication.initialize();
 const copies = await workspace.listWorkingCopies();
 const business = copies.find(copy => copy.projectId === fixture.business.projectId), works = copies.find(copy => copy.projectId === fixture.works.projectId);
 if (!business || !works) throw new Error('Missing fixture catalogs');
 workingCopyId = business.workingCopyId; otherId = works.workingCopyId;
}, 60000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await publication?.close(); await workspace?.close(); await rm(fixture.directory, { recursive: true, force: true }); });
const query = async (input: Omit<GraphQueryInput, 'workingCopyId'>, id = workingCopyId) => queryGraph(workspace, { workingCopyId: id, ...input }, (await publication.metadata(id))[0]?.contentRevision, (id, revision) => publication.graphQueryNodes(id, revision));
const savedFile = (file: string, revision = fixture.business.contentRevision) => path.join(fixture.roots.business, historyPrefix(revision), 'files', file);
const boardPath = (ordinal: number) => `canvases/landing/pages/perf-${Math.floor(ordinal / 40)}/artboards/frame-${ordinal % 40}/artboard.json`;
async function corrupt(file: string, check: () => Promise<void>) {
 const target = savedFile(file), bytes = await readFile(target);
 try { await writeFile(target, 'corrupt saved descriptor'); await check(); }
 finally { await writeFile(target, bytes); }
}

test('published name/description pages match the exhaustive reader without unrelated descriptors or live scans', async () => {
 const input = { workingCopyId, query: ' Frame 1 ', kind: 'artboard' as const, limit: 3 };
 const expected = await queryGraph(workspace, input, fixture.business.contentRevision);
 const revision = vi.spyOn(workspace, 'revision').mockRejectedValue(new Error('Live revision forbidden'));
 const ensure = vi.spyOn(workspace, 'ensureSnapshot').mockRejectedValue(new Error('History repair forbidden'));
 const original = workspace.openSnapshot.bind(workspace), files = new Set<string>();
 vi.spyOn(workspace, 'openSnapshot').mockImplementation(async (...args) => {
  const reader = await original(...args);
  const mark = (file: string) => { files.add(file); if (!file.endsWith('.json')) throw new Error('Source bytes forbidden'); };
  return { ...reader, async readFile(file) { mark(file); return reader.readFile(file); }, async readBytes(file) { mark(file); return reader.readBytes(file); } };
 });
 const actual = await query(input);
 expect(actual).toEqual(expected); expect(actual.total).toBe(11);
 expect([...files].filter(file => file.endsWith('/artboard.json'))).toHaveLength(11);
 expect(files.has(boardPath(79))).toBe(false); expect(files.has('design.graph.json')).toBe(true);
 expect(revision).not.toHaveBeenCalled(); expect(ensure).not.toHaveBeenCalled();
 const description = { workingCopyId, query: 'synthetic artboard frame 1', limit: 2 };
 expect(await query(description)).toEqual(await queryGraph(workspace, description, fixture.business.contentRevision));
 if (!actual.nextCursor) throw new Error('Expected next page');
 const continuation = { ...input, cursor: actual.nextCursor, limit: 5 };
 expect(await query(continuation)).toEqual(await queryGraph(workspace, continuation, fixture.business.contentRevision));
 expect((await query({ query: 'Frame 1', kind: 'artboard' }, otherId)).total).toBe(0);
});

test('publication projection is copied deeply and selectors without a name retain exhaustive reads', async () => {
 const nodes = await publication.graphQueryNodes(workingCopyId, fixture.business.contentRevision);
 const board = nodes?.find(node => node.id === 'artboard-perf-1');
 if (!board?.artboard) throw new Error('Missing indexed artboard');
 board.name = 'Poisoned'; board.artboard.viewport.width = 1;
 expect((await query({ query: 'Frame 1', kind: 'artboard' })).items).toContainEqual(expect.objectContaining({ node: expect.objectContaining({ id: board.id, name: 'Frame 1', artboard: expect.objectContaining({ viewport: expect.objectContaining({ width: 640 }) }) }) }));
 const lookup = vi.spyOn(publication, 'graphQueryNodes');
 for (const input of [{}, { kind: 'artboard' as const }, { nodeId: board.id }]) {
  expect(await query(input)).toEqual(await queryGraph(workspace, { workingCopyId, ...input }, fixture.business.contentRevision));
 }
 expect(lookup).not.toHaveBeenCalled();
});

test('matching later pages, ancestors, graph and headers fail closed on saved corruption', async () => {
 for (const file of [boardPath(19), 'canvases/landing/pages/perf-0/page.json', 'canvases/landing/canvas.json', 'design.graph.json', 'design.manifest.json', 'design.lock.json']) {
  await corrupt(file, async () => { await expect(query({ query: 'Frame 1', kind: 'artboard', limit: 1 })).rejects.toMatchObject({ code: 'snapshot_unavailable' }); });
 }
 const manifest = path.join(fixture.roots.business, historyPrefix(fixture.business.contentRevision), 'manifest.json'), bytes = await readFile(manifest);
 const repair = vi.spyOn(workspace, 'ensureSnapshot');
 try { await rm(manifest); await expect(query({ query: 'Frame 1' })).rejects.toMatchObject({ code: 'snapshot_unavailable' }); expect(repair).not.toHaveBeenCalled(); }
 finally { await writeFile(manifest, bytes); }
});

test('unrelated saved damage retains exhaustive graph/node and explicit full history audits', async () => {
 await corrupt(boardPath(79), async () => {
  expect((await query({ query: 'Frame 1', kind: 'artboard' })).total).toBe(11);
  for (const input of [{}, { nodeId: 'artboard-perf-1' }]) await expect(query(input)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  await expect(workspace.getSnapshot(workingCopyId, fixture.business.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
 });
});

test('service handler uses current published projection after validating request boundaries', async () => {
 const service = await createService(fixture);
 try {
  const lookup = vi.spyOn(PublicationStore.prototype, 'graphQueryNodes');
  const scan = vi.spyOn(service.workspace, 'revision').mockRejectedValue(new Error('Live scan forbidden'));
  const result = await service.operations.execute('design_query_graph', { workingCopyId, query: 'Frame 1', kind: 'artboard' }, { kind: 'agent', trustedLocal: false });
  if (!result.ok) throw new Error(result.error.code);
  expect(graphQueryResultSchema.parse(result.data)).toMatchObject({ total: 11, publication: { contentRevision: fixture.business.contentRevision } });
  expect(lookup).toHaveBeenCalledWith(workingCopyId, fixture.business.contentRevision); expect(scan).not.toHaveBeenCalled();
  lookup.mockClear();
  expect(await service.operations.execute('design_query_graph', { workingCopyId, query: 'Frame', nodeId: 'artboard-perf-1' }, { kind: 'agent', trustedLocal: false })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  expect(lookup).not.toHaveBeenCalled();
 } finally { await service.close(); }
});

test('source invalidation, verified cutover and historical continuation cannot reuse the wrong generation', async () => {
 const first = await query({ query: 'Frame 1', kind: 'artboard', limit: 1 });
 if (!first.nextCursor) throw new Error('Expected old revision cursor');
 const file = boardPath(1), target = path.join(fixture.roots.business, file);
 const board = JSON.parse(await readFile(target, 'utf8')) as Record<string, unknown>;
 await writeFile(target, JSON.stringify({ ...board, name: 'Replacement name' }));
 await vi.waitFor(async () => { await expect(query({ query: 'Frame 1' })).rejects.toMatchObject({ code: 'publication_invalid' }); }, { timeout: 3000 });
 await publication.close();
 const graphFile = path.join(fixture.roots.business, 'design.graph.json');
 const graph = graphSidecarSchema.parse(JSON.parse(await readFile(graphFile, 'utf8')));
 for (const node of Object.values(graph.nodes)) for (const evidence of node.evidence) if (evidence.path === file) evidence.hash = hashBytes(await readFile(target));
 for (const edge of [...graph.relations, ...graph.references]) for (const evidence of edge.evidence) if (evidence.path === file) evidence.hash = hashBytes(await readFile(target));
 await writeFile(graphFile, JSON.stringify(graph));
 await fixture.git('add', '.'); await fixture.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture cutover');
 const gitCommit = await fixture.git('rev-parse', 'HEAD'), paired = await validateStorePublication(fixture.storeRoot, gitCommit), time = new Date().toISOString();
 const status = { ...fixture.status, checkedAt: time, guide: paired.guide, storeTreeDigest: paired.sourceTreeDigest, catalogs: fixture.status.catalogs.map(catalog => ({ ...catalog, source: { ...catalog.source, gitCommit }, observedRevision: gitCommit, servedAt: time, contentRevision: paired.catalogs[catalog.catalogId].contentRevision, sourceTreeDigest: paired.catalogs[catalog.catalogId].sourceTreeDigest })) };
 await writeFile(fixture.server.publicationFile, JSON.stringify(status));
 publication = new PublicationStore(fixture.server, workspace); await publication.initialize();
 expect((await query({ query: 'Replacement name' })).items).toContainEqual(expect.objectContaining({ node: expect.objectContaining({ name: 'Replacement name' }) }));
 const lookup = vi.spyOn(publication, 'graphQueryNodes');
 const historical = await query({ query: 'Frame 1', kind: 'artboard', limit: 1, cursor: first.nextCursor });
 expect(historical).toEqual(await queryGraph(workspace, { workingCopyId, query: 'Frame 1', kind: 'artboard', limit: 1, cursor: first.nextCursor }, paired.catalogs.business.contentRevision));
 expect(historical.contentRevision).toBe(fixture.business.contentRevision);
 expect(await lookup.mock.results[0]?.value).toBeUndefined();
 await corrupt(boardPath(79), async () => { await expect(query({ query: 'Frame 1', kind: 'artboard', limit: 1, cursor: first.nextCursor })).rejects.toMatchObject({ code: 'snapshot_unavailable' }); });
}, 60000);


test('local named queries detect direct edits and keep explicit historical names', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-local-graph-query-')), root = path.join(directory, 'project');
 const local = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
 try {
  await createDemoProject(root); const context = await local.openProject({ rootPath: root });
  const input = { workingCopyId: context.workingCopyId, query: 'Local renamed artboard' };
  const lookup = vi.fn().mockRejectedValue(new Error('Local queries must not consume publication data'));
  const original = await queryGraph(local, { workingCopyId: context.workingCopyId, kind: 'artboard' });
  const row = original.items.find(row => row.type === 'node' && row.node.kind === 'artboard');
  if (row?.type !== 'node') throw new Error('Missing local artboard');
  const filename = path.join(root, row.node.descriptorPath), board = JSON.parse(await readFile(filename, 'utf8')) as Record<string, unknown>;
  await writeFile(filename, JSON.stringify({ ...board, name: input.query }));
  const changed = await queryGraph(local, input, undefined, lookup);
  expect(changed.total).toBe(1); expect(changed.contentRevision).not.toBe(original.contentRevision);
  expect((await queryGraph(local, { ...input, contentRevision: original.contentRevision }, undefined, lookup)).total).toBe(0);
  expect(lookup).not.toHaveBeenCalled();
 } finally { await local.close(); await rm(directory, { recursive: true, force: true }); }
});
