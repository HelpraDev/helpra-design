import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serverFixture } from './server-harness.js';
import { createWorkspaceService } from '../../src/project/index.js';
import { PublicationStore } from '../../src/publication/store.js';
import { createDesignService } from '../../src/system/index.js';
import { createRendererService } from '../../src/render/index.js';
import { createReviewService } from '../../src/review/index.js';
import { createOperations } from '../../src/service/operations.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { remoteAgent } from './mcp-ergonomics.fixture.js';
import { GUIDE_FILES } from '../../src/guide/guide.constants.js';
import { getContext } from '../../src/service/context.js';
import type { ContextResult } from '../../src/contracts/operations.js';

describe('validated published guide views and deliberate saved historical context', () => {
 let f: Awaited<ReturnType<typeof serverFixture>>, workspace: Awaited<ReturnType<typeof createWorkspaceService>>, publication: PublicationStore;
 let renderer: ReturnType<typeof createRendererService>, operations: ReturnType<typeof createOperations>;
 let workingCopyId: string, oldRevision: string, historical: Buffer;
 let oldTopology: ContextResult;
 beforeAll(async () => {
  f = await serverFixture();
  workspace = await createWorkspaceService({ stateDir: f.stateDir, watch: false });
  const project = await workspace.openProject({ rootPath: f.roots.business }); workingCopyId = project.workingCopyId;
  const historicalRoot = path.join(f.directory, 'historical-project');
  await cp(f.roots.business, historicalRoot, { recursive: true });
  const source = path.join(historicalRoot, 'src/landing.html');
  historical = Buffer.concat([await readFile(source), Buffer.from('\n<!-- saved historical source -->')]);
  await writeFile(source, historical);
  const historicalWorkspace = await createWorkspaceService({ stateDir: path.join(f.directory, 'historical-state'), watch: false });
  try {
   const historicalProject = await historicalWorkspace.openRestoredProject(historicalRoot, workingCopyId);
   oldRevision = historicalProject.contentRevision;
   await historicalWorkspace.ensureSnapshot(workingCopyId, oldRevision);
   oldTopology = await getContext(historicalWorkspace, createDesignService(historicalWorkspace), { workingCopyId, detail: 'topology', limit: 1 });
  } finally { await historicalWorkspace.close(); }
  const prefix = historyPrefix(oldRevision);
  const savedHistory = path.join(f.roots.business, prefix);
  await mkdir(path.dirname(savedHistory), { recursive: true });
  await cp(path.join(historicalRoot, prefix), savedHistory, { recursive: true });
  publication = new PublicationStore(f.server, workspace); await publication.initialize();
  const design = createDesignService(workspace, { guide: () => publication.guide() });
  renderer = createRendererService({ workspace, stateDir: f.stateDir, mode: 'server' });
  const review = createReviewService(workspace, { evidence: {
   getRender: id => renderer.getRender(id), inspectDom: input => renderer.inspectDom(input), getCapture: id => renderer.getCapture(id),
   getValidation: (id, report) => design.getValidation(id, report), readResource: id => renderer.readResource(id), currentRender: input => renderer.render(input),
  } });
  operations = createOperations({ workspace, design, renderer, review, mode: 'server', publication });
 });
 afterAll(async () => { await publication?.close(); await renderer?.close(); await workspace?.close(); if (f) await rm(f.directory, { recursive: true, force: true }); });
 test('published compact/index/section/full all retain the actual validated Git/hash identity and all allowlisted members', async () => {
  const bundle = await publication.guide(); expect(bundle.identity.version).toBe(`git:${f.gitCommit}`);
  for (const kind of ['agent', 'human'] as const) {
   const full = await operations.execute('design_get_guide', { view: 'full' }, { kind, trustedLocal: false });
   expect(full).toMatchObject({ ok: true, data: { text: bundle.text, guide: f.paired.guide } });
   const compact = await operations.execute('design_get_guide', {}, { kind, trustedLocal: false });
   expect(compact).toMatchObject({ ok: true, data: { text: bundle.sections?.find(section => section.id === 'workflow')?.text, guide: f.paired.guide } });
  }
  for (const member of GUIDE_FILES) {
   const id = member === 'SKILL.md' ? 'workflow' : member.slice('references/'.length, -3);
   expect(bundle.text).toContain(`## ${member}\n\n${await readFile(path.join(f.storeRoot, 'design-catalog/skills/helpra-design', member), 'utf8')}`);
   expect(await operations.execute('design_get_guide', { view: 'section', section: id }, remoteAgent)).toMatchObject({ ok: true, data: { guide: f.paired.guide } });
  }
 });
 test('explicit old selected/files reads return old bytes with current publication; an unbound old current context is rejected', async () => {
  const input = { workingCopyId, contentRevision: oldRevision, artboardId: 'artboard-landing-desktop' };
  const selected = await operations.execute('design_get_context', { ...input, detail: 'implementation' }, remoteAgent);
  expect(selected).toMatchObject({ ok: true, data: { contentRevision: oldRevision, requestedRevision: oldRevision, publication: { contentRevision: f.business.contentRevision } } });
  const result = await operations.execute('design_get_context', { ...input, detail: 'files', read: 'chunk', paths: ['src/landing.html'] }, remoteAgent);
  expect(result).toMatchObject({ ok: true, data: { contentRevision: oldRevision, chunk: { content: historical.toString('utf8'), complete: true }, publication: { contentRevision: f.business.contentRevision } } });
  await expect(publication.decorate('design_get_context', { projectId: f.business.projectId, contentRevision: oldRevision }, {})).rejects.toMatchObject({ code: 'publication_invalid' });
  await expect(publication.decorate('design_get_context', { projectId: f.business.projectId, contentRevision: oldRevision }, { cursor: Buffer.from('context:1').toString('base64url') })).rejects.toMatchObject({ code: 'publication_invalid' });
  expect(await operations.execute('design_get_context', { workingCopyId }, remoteAgent)).toMatchObject({ ok: true, data: { contentRevision: f.business.contentRevision } });
 });
 test('project brief uses explicit saved history and defaults to the verified publication', async () => {
  for (const contentRevision of [oldRevision, undefined]) {
   const result = await operations.execute('design_get_project_brief', { workingCopyId, contentRevision, maxSamples: 1 }, remoteAgent);
   expect(result).toMatchObject({ ok: true, data: { project: { contentRevision: contentRevision ?? f.business.contentRevision } } });
  }
 });
 test('element search continues in its saved revision after publication advances', async () => {
  const input = { workingCopyId, selector: 'h1', scope: { pageId: 'page-landing' }, limit: 1 };
  const first = await operations.execute('design_find_elements', { ...input, contentRevision: oldRevision }, remoteAgent);
  if (!first.ok || !first.data.nextCursor) throw new Error('Expected a historical search continuation');
  const next = await operations.execute('design_find_elements', { ...input, cursor: first.data.nextCursor }, remoteAgent);
  expect(next).toMatchObject({ ok: true, data: { workingCopyId, contentRevision: oldRevision, matches: [{ artboardId: 'artboard-landing-mobile' }] } });
  expect(await operations.execute('design_find_elements', input, remoteAgent)).toMatchObject({ ok: true, data: { contentRevision: f.business.contentRevision } });
 });
 test('missing old snapshot or corrupt consumed member cannot fall back to current publication', async () => {
  const args = { workingCopyId, contentRevision: oldRevision, detail: 'files' as const, read: 'chunk' as const, paths: ['src/landing.html'] };
  const manifest = path.join(f.roots.business, historyPrefix(oldRevision), 'manifest.json'), saved = path.join(f.roots.business, historyPrefix(oldRevision), 'files/src/landing.html');
  const ensure = vi.spyOn(workspace, 'ensureSnapshot');
  await rename(manifest, manifest + '.preserved');
  try { expect(await operations.execute('design_get_context', args, remoteAgent)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } }); expect(ensure).not.toHaveBeenCalled(); }
  finally { await rename(manifest + '.preserved', manifest); }
  const bytes = await readFile(saved); await writeFile(saved, 'changed saved input');
  try { expect(await operations.execute('design_get_context', args, remoteAgent)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } }); }
  finally { await writeFile(saved, bytes); ensure.mockRestore(); }
 });
 test('only a validated saved topology continuation permits history; current legacy offsets remain guarded and compatible', async () => {
  const legacy = Buffer.from('context:1').toString('base64url');
  await expect(publication.decorate('design_get_context', oldTopology, { workingCopyId, detail: 'topology', cursor: legacy })).rejects.toMatchObject({ code: 'publication_invalid' });
  const current = await operations.execute('design_get_context', { workingCopyId, detail: 'topology', cursor: legacy, limit: 1 }, remoteAgent);
  expect(current).toMatchObject({ ok: true, data: { contentRevision: f.business.contentRevision, publication: { contentRevision: f.business.contentRevision } } });
  if (!oldTopology.nextCursor) throw new Error('Fixture needs a saved topology continuation');
  const historical = await operations.execute('design_get_context', { workingCopyId, detail: 'topology', cursor: oldTopology.nextCursor, limit: 1 }, remoteAgent);
  expect(historical).toMatchObject({ ok: true, data: { contentRevision: oldRevision, publication: { contentRevision: f.business.contentRevision } } });
  for (const request of [{ workingCopyId: 'wc-foreign', cursor: oldTopology.nextCursor }, { workingCopyId, cursor: oldTopology.nextCursor + '=' }]) {
   await expect(publication.decorate('design_get_context', oldTopology, { ...request, detail: 'topology' })).rejects.toMatchObject({ code: 'publication_invalid' });
  }
  await expect(publication.decorate('design_get_context', { ...oldTopology, contentRevision: `sha256:${'f'.repeat(64)}` }, { workingCopyId, detail: 'topology', cursor: oldTopology.nextCursor })).rejects.toMatchObject({ code: 'publication_invalid' });
 });
 test('published guide status drift/unavailability and invalidated provider fail every view without bundled fallback', async () => {
  const originalStatus = await readFile(f.server.publicationFile), changed = structuredClone(f.status);
  changed.guide.sha256 = `sha256:${'f'.repeat(64)}`;
  await writeFile(f.server.publicationFile, JSON.stringify(changed));
  try {
   for (const view of ['compact', 'index', 'section', 'full'] as const) expect(await operations.execute('design_get_guide', { view, ...(view === 'section' ? { section: 'workflow' as const } : {}) }, remoteAgent)).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
  } finally { await writeFile(f.server.publicationFile, originalStatus); }
  await rename(f.server.publicationFile, f.server.publicationFile + '.preserved');
  try { expect(await operations.execute('design_get_guide', {}, remoteAgent)).toMatchObject({ ok: false, error: { code: 'service_unavailable' } }); }
  finally { await rename(f.server.publicationFile + '.preserved', f.server.publicationFile); }
  publication.invalidate();
  expect(await operations.execute('design_get_guide', {}, remoteAgent)).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
 });
});
