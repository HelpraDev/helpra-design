import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { coverageSchema, diagnosticSchema, relativePathSchema, revisionSchema, type Diagnostic } from '../../src/contracts/common.js';
import { artboardSchema, canvasSchema, manifestSchema, pageSchema } from '../../src/contracts/project.js';
import { componentSchema } from '../../src/contracts/system.js';
import { createDemoProject } from '../../src/project/demo.js';
import * as projectPaths from '../../src/project/paths.js';
import * as revisions from '../../src/project/revisions.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { acquireSourceLock } from '../../src/project/locks.js';
import { createService } from '../../src/service/index.js';
import { DesignService } from '../../src/system/service.js';

// These tests assert request-owned reads. Source watch/revision detection is covered
// by project watch and browser tests; its debounce must not race request spies here.
vi.mock('../../src/project/watch.js', () => ({ watchProject: () => ({ markWritten() {}, async close() {} }) }));

const located = <T>(schema: z.ZodType<T>) => z.object({ path: relativePathSchema, value: schema });
const topologyResult = z.object({ ok: z.literal(true), data: z.object({
 contentRevision: revisionSchema, manifest: manifestSchema, coverage: coverageSchema, warnings: z.array(diagnosticSchema), total: z.number(), nextCursor: z.string().optional(),
 topology: z.object({ canvases: z.array(located(canvasSchema)), pages: z.array(located(pageSchema)), artboards: z.array(located(artboardSchema)) }),
}) });

describe('descriptor-only paginated topology context', () => {
 let directory: string;
 let root: string;
 let service: Awaited<ReturnType<typeof createService>>;
 let workingCopyId: string;
 beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-context-'));
  root = path.join(directory, 'project');
  await createDemoProject(root);
  const componentPath = path.join(root, 'components/button/component.json');
  const component = componentSchema.parse(JSON.parse(await readFile(componentPath, 'utf8')));
  component.examples.push({ id: 'example-context-missing', name: 'Missing context fixture target', artboardId: 'artboard-context-missing' });
  await writeFile(componentPath, JSON.stringify(component));
  await writeFile(path.join(root, 'src/unrelated-large.html'), '<main data-design-id="other"><style>:root{--large:0}</style><p>Unrelated</p></main>'.repeat(8192));
  const uiDir = path.join(directory, 'ui');
  await mkdir(uiDir);
  await writeFile(path.join(uiDir, 'index.html'), '<!doctype html><title>Owned context test</title>');
  service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0, uiDir });
  const project = await service.workspace.openProject({ rootPath: root });
  workingCopyId = project.workingCopyId;
  await service.workspace.ensureSnapshot(workingCopyId, project.contentRevision);
 });
 afterEach(() => { vi.restoreAllMocks(); });
 afterAll(async () => { await service?.close(); await rm(directory, { recursive: true, force: true }); });
 const context = (body: Record<string, unknown>) => fetch(`${service.controlOrigin}/api/operations/design_get_context`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${service.agentToken}` }, body: JSON.stringify({ workingCopyId, ...body }),
 });

 it('paginates exact saved descriptors without running the usage index or reading unrelated saved HTML', async () => {
  const fullContext = vi.spyOn(DesignService.prototype, 'getContext').mockRejectedValue(new Error('The full usage index must not run for topology'));
  const read = vi.spyOn(projectPaths, 'readProjectBytes');
  const manifests = vi.spyOn(projectPaths, 'readProjectFile');
  const projectReads = vi.spyOn(service.workspace, 'getProjectRevision');
  const revisionReads = vi.spyOn(service.workspace, 'revision');
  const scans = vi.spyOn(revisions, 'scanRevision');
  const ids: string[] = [];
  let cursor: string | undefined;
  let revision: string | undefined;
  let initialWarnings: Diagnostic[] = [];
  let requests = 0;
  do {
   const response = await context({ detail: 'topology', limit: 5, ...(cursor ? { cursor } : {}) });
   expect(response.status).toBe(200);
   const { data } = topologyResult.parse(await response.json());
   revision ??= data.contentRevision;
   expect(data.contentRevision).toBe(revision);
   expect(data.coverage.complete).toBe(false);
   expect(data.coverage.warnings.some((warning) => warning.code === 'static_dependency_coverage')).toBe(true);
   if (requests === 0) {
    initialWarnings = data.warnings;
    expect(data.warnings).toContainEqual(expect.objectContaining({ code: 'missing_example_target', targetId: 'artboard-context-missing' }));
   } else expect(data.warnings).toEqual(data.coverage.warnings);
   ids.push(...[...data.topology.canvases, ...data.topology.pages, ...data.topology.artboards].map(({ value }) => value.id));
   cursor = data.nextCursor;
   requests++;
   if (requests > 10) throw new Error('Context pagination did not terminate');
   if (!cursor) expect(ids).toHaveLength(data.total);
  } while (cursor);
  expect(requests).toBeGreaterThan(1);
  expect(new Set(ids).size).toBe(ids.length);
  expect(fullContext).not.toHaveBeenCalled();
  expect(projectReads).toHaveBeenCalledOnce();
  expect(revisionReads).not.toHaveBeenCalled();
  expect(scans).toHaveBeenCalledOnce();
  expect(read.mock.calls.some(([, file]) => file.endsWith('/files/src/unrelated-large.html'))).toBe(false);
  expect(manifests.mock.calls.filter(([, file]) => file.endsWith('/manifest.json') && file.startsWith('.system/history/'))).toHaveLength(requests);
  const summary = z.object({ data: z.object({ warnings: z.array(diagnosticSchema) }) }).parse(await (await context({ detail: 'summary' })).json());
  expect(initialWarnings).toEqual(summary.data.warnings);
  expect((await context({ detail: 'system' })).status).toBe(503);
  expect(fullContext).toHaveBeenCalledOnce();
 });

 it('continues the original saved topology across live edits without rescanning live project state', async () => {
  const { data: first } = topologyResult.parse(await (await context({ detail: 'topology', limit: 1 })).json());
  if (!first.nextCursor) throw new Error('Missing continuation');
  const manifestPath = path.join(root, 'design.manifest.json');
  const boardPath = path.join(root, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const originalManifest = await readFile(manifestPath);
  const originalBoard = await readFile(boardPath);
  const release = await acquireSourceLock(root);
  try {
   await writeFile(manifestPath, JSON.stringify({ ...manifestSchema.parse(JSON.parse(originalManifest.toString())), name: 'Changed live project' }));
   await writeFile(boardPath, JSON.stringify({ ...artboardSchema.parse(JSON.parse(originalBoard.toString())), name: 'Changed live frame' }));
   const projectReads = vi.spyOn(service.workspace, 'getProjectRevision').mockRejectedValue(new Error('Continuation must not read the live project'));
   const revisionReads = vi.spyOn(service.workspace, 'revision').mockRejectedValue(new Error('Continuation must not rescan live sources'));
   const response = await context({ detail: 'topology', limit: 200, cursor: first.nextCursor });
   expect(response.status).toBe(200);
   const { data: next } = topologyResult.parse(await response.json());
   expect(next.contentRevision).toBe(first.contentRevision);
   expect(next.manifest).toEqual(first.manifest);
   expect(next.coverage).toEqual(first.coverage);
   expect(next.warnings).toEqual(first.coverage.warnings);
   expect(next.topology.artboards.find(({ value }) => value.id === 'artboard-landing-desktop')?.value.name).not.toBe('Changed live frame');
   expect(next.topology.artboards.some(({ value }) => value.id === 'artboard-landing-desktop')).toBe(true);
   expect(projectReads).not.toHaveBeenCalled();
   expect(revisionReads).not.toHaveBeenCalled();
  } finally {
   await writeFile(manifestPath, originalManifest);
   await writeFile(boardPath, originalBoard);
   await release();
  }
 });

 it('rejects malformed, cross-detail and cross-working-copy topology cursors before live reads', async () => {
  const { data } = topologyResult.parse(await (await context({ detail: 'topology', limit: 1 })).json());
  if (!data.nextCursor) throw new Error('Missing continuation');
  const cursor = data.nextCursor;
  const payload = z.record(z.string(), z.unknown()).parse(JSON.parse(Buffer.from(cursor, 'base64url').toString().slice('topology:'.length)));
  const encode = (value: Record<string, unknown>) => Buffer.from('topology:' + JSON.stringify(value)).toString('base64url');
  const projectReads = vi.spyOn(service.workspace, 'getProjectRevision').mockRejectedValue(new Error('Invalid cursor must not read live state'));
  const revisionReads = vi.spyOn(service.workspace, 'revision').mockRejectedValue(new Error('Invalid cursor must not scan live state'));
  for (const invalid of [
   cursor + '=', cursor + '!', Buffer.from('topology:{broken').toString('base64url'), 'not-a-cursor',
   encode({ ...payload, offset: -1 }), encode({ ...payload, offset: 1.5 }), encode({ ...payload, offset: Number.MAX_SAFE_INTEGER + 1 }),
   encode({ ...payload, offset: 999999 }), encode({ ...payload, contentRevision: '../../outside' }),
   encode({ ...payload, operation: 'design_list_projects' }), encode({ ...payload, detail: 'files' }),
   encode({ ...payload, workingCopyId: 'wc-other' }), encode({ ...payload, manifest: {} }),
  ]) {
   const response = await context({ detail: 'topology', cursor: invalid });
   expect(response.status, invalid).toBe(400);
   expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
  for (const detail of ['summary', 'system', 'files']) expect((await context({ detail, cursor })).status).toBe(400);
  expect((await context({ detail: 'topology', cursor, workingCopyId: 'wc-other' })).status).toBe(400);
  expect(projectReads).not.toHaveBeenCalled();
  expect(revisionReads).not.toHaveBeenCalled();
 });

 it('fails missing or corrupt cursor history without live fallback or recreation', async () => {
  const { data } = topologyResult.parse(await (await context({ detail: 'topology', limit: 1 })).json());
  if (!data.nextCursor) throw new Error('Missing continuation');
  const manifestPath = path.join(root, historyPrefix(data.contentRevision), 'manifest.json');
  const original = await readFile(manifestPath);
  const projectReads = vi.spyOn(service.workspace, 'getProjectRevision').mockRejectedValue(new Error('Missing history must not read live state'));
  const revisionReads = vi.spyOn(service.workspace, 'revision').mockRejectedValue(new Error('Missing history must not rescan live state'));
  try {
   await rm(manifestPath);
   const missing = await context({ detail: 'topology', cursor: data.nextCursor });
   expect(missing.status).toBe(503);
   expect(await missing.json()).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
   await expect(readFile(manifestPath)).rejects.toMatchObject({ code: 'ENOENT' });
   await writeFile(manifestPath, '{corrupt');
   const corrupt = await context({ detail: 'topology', cursor: data.nextCursor });
   expect(corrupt.status).toBe(503);
   expect(await corrupt.json()).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
   expect(await readFile(manifestPath, 'utf8')).toBe('{corrupt');
   expect(projectReads).not.toHaveBeenCalled();
   expect(revisionReads).not.toHaveBeenCalled();
  } finally { await writeFile(manifestPath, original); }
 });

 it('accepts legacy context offsets and retains files-detail pagination', async () => {
  const cursor = Buffer.from('context:1').toString('base64url');
  const first = topologyResult.parse(await (await context({ detail: 'topology', limit: 1 })).json()).data;
  const legacy = topologyResult.parse(await (await context({ detail: 'topology', limit: 1, cursor })).json()).data;
  expect(legacy.contentRevision).toBe(first.contentRevision);
  expect(legacy.topology.canvases[0]?.value.id).not.toBe(first.topology.canvases[0]?.value.id);
  const response = await context({ detail: 'files', limit: 1, cursor });
  expect(response.status).toBe(200);
  const files = z.object({ ok: z.literal(true), data: z.object({ files: z.array(z.object({ path: relativePathSchema })), nextCursor: z.string() }) }).parse(await response.json()).data;
  expect(files.files).toHaveLength(1);
  expect(Buffer.from(files.nextCursor, 'base64url').toString()).toBe('context:2');
 });

 it('returns a source conflict when the manifest changes during the single current scan', async () => {
  const manifestPath = path.join(root, 'design.manifest.json');
  const original = await readFile(manifestPath);
  const scan = revisions.scanRevision;
  const release = await acquireSourceLock(root);
  vi.spyOn(revisions, 'scanRevision').mockImplementationOnce(async (...args) => {
   await writeFile(manifestPath, JSON.stringify({ ...manifestSchema.parse(JSON.parse(original.toString())), name: 'Changed during scan' }));
   return scan(...args);
  });
  const open = vi.spyOn(service.workspace, 'openSnapshot');
  try {
   const response = await context({ detail: 'topology' });
   expect(response.status).toBe(409);
   expect(await response.json()).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
   expect(open).not.toHaveBeenCalled();
  } finally { await writeFile(manifestPath, original); await release(); }
 });
});
