import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serverFixture } from './server-harness.js';
import { createService } from '../../src/service/index.js';
import { queryGraph } from '../../src/graph/query.js';
import { graphQueryResultSchema } from '../../src/contracts/graph.schemas.js';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { ReplayBrowser } from '../../src/render/replay.js';
import { DesignService } from '../../src/system/service.js';
import { validateStorePublication } from '../../src/publication/validate-store.js';
import { hashBytes } from '../../src/project/paths.js';

describe('saved semantic graph of one published store', () => {
 let f: Awaited<ReturnType<typeof serverFixture>>, service: Awaited<ReturnType<typeof createService>>, workingCopyId: string, otherWorkingCopyId: string;
 beforeAll(async () => {
  f = await serverFixture(); service = await createService(f);
  const entry = (await service.workspace.listWorkingCopies()).find(entry => entry.projectId === f.business.projectId); if (!entry) throw new Error('Missing fixture catalog'); workingCopyId = entry.workingCopyId;
  const other = (await service.workspace.listWorkingCopies()).find(entry => entry.projectId === f.works.projectId); if (!other) throw new Error('Missing second catalog'); otherWorkingCopyId = other.workingCopyId;
 });
 afterAll(async () => { await service?.close(); if (f) await rm(f.directory, { recursive: true, force: true }); });
 const call = (input: Record<string, unknown>) => service.operations.execute('design_query_graph', { workingCopyId, ...input }, { kind: 'agent', trustedLocal: false });
 test('current graph is saved-only, without live scans, HTML/build/browser or usage analysis', async () => {
  const revision = vi.spyOn(service.workspace, 'revision').mockRejectedValue(new Error('Live scan forbidden'));
  const project = vi.spyOn(service.workspace, 'getProject').mockRejectedValue(new Error('Live project read forbidden'));
  const browser = vi.spyOn(ReplayBrowser.prototype, 'withReplay').mockRejectedValue(new Error('Browser forbidden'));
  const usage = vi.spyOn(DesignService.prototype, 'findUsages').mockRejectedValue(new Error('Usage index forbidden'));
  const original = service.workspace.openSnapshot.bind(service.workspace), paths: string[] = [];
  const snapshot = vi.spyOn(service.workspace, 'openSnapshot').mockImplementation(async (...args) => {
   const reader = await original(...args);
   const allowed = (path: string): void => { paths.push(path); if (!path.endsWith('.json')) throw new Error('Artboard source read forbidden'); };
   return { ...reader, readBytes: async path => { allowed(path); return reader.readBytes(path); }, readFile: async path => { allowed(path); return reader.readFile(path); } };
  });
  try {
   const result = await call({}); if (!result.ok) throw new Error(result.error.code);
   const data = graphQueryResultSchema.parse(result.data);
   expect(data.items.every(row => row.type === 'node' && row.node.kind === 'canvas')).toBe(true);
   expect(data.publication).toMatchObject({ source: { gitCommit: f.gitCommit }, guide: f.paired.guide, storeTreeDigest: f.paired.sourceTreeDigest });
   expect(paths).toContain('design.graph.json'); expect(revision).not.toHaveBeenCalled(); expect(project).not.toHaveBeenCalled(); expect(browser).not.toHaveBeenCalled(); expect(usage).not.toHaveBeenCalled();
  } finally { revision.mockRestore(); project.mockRestore(); browser.mockRestore(); usage.mockRestore(); snapshot.mockRestore(); }
 });
 test('ambiguous-only receipt and every page share full coverage without creating an edge', async () => {
  expect(f.business.graph).toMatchObject({ metadata: 'complete', unresolvedReferences: 1, verifiedRelations: 0 });
  let cursor: string | undefined;
  const rows = [];
  do {
   const result = await call({ nodeId: 'artboard-landing-desktop', limit: 1, ...(cursor ? { cursor } : {}) }); if (!result.ok) throw new Error(result.error.code);
   const page = graphQueryResultSchema.parse(result.data); rows.push(...page.items);
   expect(page.coverage).toMatchObject({ unresolvedReferences: 1, verifiedRelations: 0, runtimeVerified: false });
   cursor = page.nextCursor;
  } while (cursor);
  expect(rows[0]).toMatchObject({ type: 'node', node: { id: 'artboard-landing-desktop' } });
  expect(rows.some(row => row.type === 'reference' && row.reference.status === 'ambiguous')).toBe(true);
  expect(rows.some(row => row.type === 'relation')).toBe(false);
 });
 test('search and continuation bind normalized selector, kind, revision and working copy', async () => {
  const first = await call({ query: '  SYNTHETIC   ', kind: 'artboard', limit: 1 }); if (!first.ok) throw new Error(first.error.code);
  const data = graphQueryResultSchema.parse(first.data); expect(data.items).toHaveLength(1); expect(data.nextCursor).toBeDefined();
  expect(await call({ query: 'synthetic', kind: 'artboard', cursor: data.nextCursor, limit: 2 })).toMatchObject({ ok: true });
  for (const changed of [{ query: 'other', kind: 'artboard' }, { query: 'synthetic', kind: 'page' }, { query: 'synthetic', kind: 'artboard', contentRevision: `sha256:${'b'.repeat(64)}` }, { query: 'synthetic', kind: 'artboard', workingCopyId: otherWorkingCopyId }]) expect(await call({ ...changed, cursor: data.nextCursor })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  expect(await call({ query: 'synthetic', nodeId: 'artboard-landing-desktop' })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
 });
 test('a listed corrupt saved graph fails closed without reading live metadata', async () => {
  const filename = path.join(f.roots.business, '.system/history', f.business.contentRevision.slice(7), 'files/design.graph.json');
  const saved = await readFile(filename); await writeFile(filename, '{}');
  try { expect(await call({})).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } }); }
  finally { await writeFile(filename, saved); }
 });
 test('mixed commit, guide mismatch, missing guide or graph rejects complete store', async () => {
  const status = structuredClone(f.status); status.catalogs[1]!.source.gitCommit = 'c'.repeat(40); await writeFile(f.server.publicationFile, JSON.stringify(status));
  try { expect(await call({})).toMatchObject({ ok: false }); } finally { await writeFile(f.server.publicationFile, JSON.stringify(f.status)); }
  await expect(validateStorePublication(f.storeRoot, 'b'.repeat(40))).rejects.toMatchObject({ code: 'publication_invalid' });
 });
});

test('old immutable graph absence remains missing after current metadata/provenance is added', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-old-graph-')); const root = path.join(directory, 'project'); await createDemoProject(root);
 const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
 try {
  const project = await workspace.openProject({ rootPath: root }), old = await workspace.revision(project.workingCopyId); await workspace.ensureSnapshot(project.workingCopyId, old.contentRevision);
  await mkdir(path.join(root, 'catalog-provenance')); await writeFile(path.join(root, 'catalog-provenance/facts.json'), JSON.stringify({ sourceId: 'artboard-landing-desktop', targetId: 'artboard-landing-mobile' }));
  const canvas = 'canvases/landing/canvas.json', bytes = await readFile(path.join(root, canvas));
  await writeFile(path.join(root, 'design.graph.json'), JSON.stringify({ schemaVersion: 1, projectId: project.projectId, nodes: { 'canvas-landing': { kind: 'canvas', description: 'New saved metadata', evidence: [{ path: canvas, hash: hashBytes(bytes), jsonPointer: '/name' }] } }, relations: [{ id: 'relation-explicit', sourceId: 'artboard-landing-desktop', targetId: 'artboard-landing-mobile', kind: 'related', label: 'Explicit fixture relation', verification: 'source', evidence: [{ path: 'catalog-provenance/facts.json', hash: hashBytes(await readFile(path.join(root, 'catalog-provenance/facts.json'))), jsonPointer: '' }] }], references: [] }));
  const current = await workspace.revision(project.workingCopyId); expect(current.contentRevision).not.toBe(old.contentRevision);
  expect(current.files.map(file => file.path)).toContain('catalog-provenance/facts.json'); expect(current.files.map(file => file.path)).toContain('design.graph.json');
  const history = await queryGraph(workspace, { workingCopyId: project.workingCopyId, contentRevision: old.contentRevision, limit: 1 }); expect(history.coverage.metadata).toBe('missing');
  const latest = await queryGraph(workspace, { workingCopyId: project.workingCopyId }); expect(latest.coverage.metadata).toBe('partial');
  const outgoing = await queryGraph(workspace, { workingCopyId: project.workingCopyId, nodeId: 'artboard-landing-desktop', direction: 'outgoing' });
  expect(outgoing.items.some(row => row.type === 'relation' && row.relation.id === 'relation-explicit')).toBe(true);
  expect(outgoing.items.some(row => row.type === 'node' && row.node.id === 'artboard-landing-mobile')).toBe(true);
  const incoming = await queryGraph(workspace, { workingCopyId: project.workingCopyId, nodeId: 'artboard-landing-desktop', direction: 'incoming' });
  expect(incoming.items.some(row => row.type === 'relation')).toBe(false);
  expect((await workspace.exportFiles(project.workingCopyId, current.contentRevision)).map(file => file.path)).toContain('design.graph.json');
  if (!history.nextCursor) throw new Error('Fixture needs continuation');
  const continuation = await queryGraph(workspace, { workingCopyId: project.workingCopyId, cursor: history.nextCursor, limit: 1 }); expect(continuation.contentRevision).toBe(old.contentRevision); expect(continuation.coverage.metadata).toBe('missing');
 } finally { await workspace.close(); await rm(directory, { recursive: true, force: true }); }
});
