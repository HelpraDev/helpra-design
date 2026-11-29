import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, strToU8, unzipSync } from 'fflate';
import { decodePDFRawStream, PDFArray, PDFDocument, PDFRawStream } from 'pdf-lib';
import type { Artboard, Manifest, SnapshotRecord, WorkspaceService } from '../../src/contracts/project.js';
import type { CaptureRef, ExportInput, RenderRecord, ResourceData, ScreenshotArtboardInput } from '../../src/contracts/render.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { hashBytes } from '../../src/project/paths.js';
import { exportProject, type ExportPorts } from '../../src/render/export.js';
import type { BuiltOutput } from '../../src/render/build.types.js';

const revision = hashBytes('frozen');
const changedRevision = hashBytes('edited during export');
const temporaryRoots: string[] = [];
afterEach(async () => { await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

// Real small PNGs make the PDF and archive assertions exercise image bytes, not mocks.
function png(width: number, height: number): Uint8Array {
 const chunk = (name: string, bytes: Uint8Array): Buffer => {
  const data = Buffer.concat([Buffer.from(name), bytes]);
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, data, checksum]);
 };
 const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
 const pixels = Buffer.alloc((width * 4 + 1) * height);
 for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const offset = y * (width * 4 + 1) + 1 + x * 4; pixels[offset] = 255; pixels[offset + 3] = 255; }
 return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', new Uint8Array())]);
}
const board = (id: string, pageId: string): Artboard => ({ schemaVersion: 1, id, pageId, name: id, order: 0, position: { x: 0, y: 0 }, viewport: { width: 40, height: 60 }, theme: 'light', entrypoint: { kind: 'html', path: 'src/index.html' }, scenario: { id: 'default' } });

function setup() {
 const manifest: Manifest = { schemaVersion: 1, projectId: 'project', name: 'Exports', designSystem: 'design-system/system.json', components: 'components', canvases: ['canvases/late.json', 'canvases/early.json'], sourceRoots: ['src'], assetRoots: ['assets'] };
 const descriptors = new Map<string, unknown>([
  ['design.manifest.json', manifest],
  ['canvases/late.json', { schemaVersion: 1, id: 'canvas_late', name: 'Late', order: 2, pagePaths: ['pages/late.json'] }],
  ['canvases/early.json', { schemaVersion: 1, id: 'canvas_early', name: 'Early', order: 0, pagePaths: ['pages/second.json', 'pages/first.json'] }],
  ['pages/late.json', { schemaVersion: 1, id: 'page_late', canvasId: 'canvas_late', name: 'Late', order: 0, artboardPaths: ['boards/late.json'] }],
  ['pages/second.json', { schemaVersion: 1, id: 'page_second', canvasId: 'canvas_early', name: 'Second', order: 2, artboardPaths: ['boards/second.json'] }],
  ['pages/first.json', { schemaVersion: 1, id: 'page_first', canvasId: 'canvas_early', name: 'First', order: 0, artboardPaths: ['boards/first.json'] }],
  ['boards/late.json', board('board_late', 'page_late')], ['boards/second.json', board('board_second', 'page_second')], ['boards/first.json', board('board_first', 'page_first')],
 ]);
 let current = revision;
 let captureHeight = 60;
 const stored = new Map<string, ResourceData>();
 const durable = new Map<string, Uint8Array>();
 const outputs = new Map<string, BuiltOutput>();
 const sourceFiles: { path: string; bytes: Uint8Array }[] = [];
 const unsupported = async (): Promise<never> => { throw new Error('Outside export fixture'); };
 const record = () => ({ contentRevision: current, files: [], coverage: { complete: true, known: 0, unknown: 0, warnings: [] }, createdAt: '2026-11-13T00:00:00Z' });
 const ensureSnapshot = vi.fn(async (_id: string, value: string): Promise<SnapshotRecord> => ({ ...record(), contentRevision: value, available: true }));
 const readFile = vi.fn(async (_id: string, filename: string, contentRevision?: string) => {
  if (contentRevision !== revision) throw new Error('Read was not pinned');
  return { path: filename, content: JSON.stringify(descriptors.get(filename)), hash: hashBytes(filename) };
 });
 const workspace: WorkspaceService = {
  listWorkingCopies: async () => [], openProject: unsupported, cloneProject: unsupported, getProject: unsupported, getProjectRevision: unsupported,
  revision: vi.fn(async () => record()), ensureSnapshot, getSnapshot: unsupported, openSnapshot: unsupported, readSnapshotBytes: unsupported, readFile, readBytes: unsupported, writeMetadata: unsupported,
  writeExport: async (_id, name, bytes) => { durable.set(name, bytes); }, exportFiles: async () => sourceFiles,
  applyFiles: unsupported, restore: unsupported, onChange: () => () => undefined, close: async () => undefined,
 };
 const render = vi.fn(async (input: { artboardId: string; contentRevision?: string }): Promise<RenderRecord> => ({ renderId: `render_${input.artboardId}`, projectId: 'project', workingCopyId: 'wc', artboardId: input.artboardId, contentRevision: input.contentRevision ?? current, theme: 'light', scenario: 'default', viewport: { width: 40, height: 60 }, rendererVersion: 'test', dependencyDigest: hashBytes('deps'), status: 'ready', channelId: 'channel', diagnostics: [], createdAt: '2026-11-13T00:00:00Z' }));
 const captureArtboard = vi.fn(async (input: ScreenshotArtboardInput): Promise<CaptureRef> => {
  const scale = input.scale ?? 1;
  const id = `capture_${input.artboardId}`;
  const bytes = png(40 * scale, captureHeight * scale);
  stored.set(id, { bytes, name: `${id}.png`, mimeType: 'image/png' }); current = changedRevision;
  return { id, mimeType: 'image/png', contentRevision: input.contentRevision ?? current, artboardId: input.artboardId, renderId: `render_${input.artboardId}`, theme: 'light', scenario: 'default', viewport: { width: 40, height: 60 }, scale, width: 40 * scale, height: captureHeight * scale, mode: 'scenario-replay', reproducible: true, warnings: [], resource: { id, url: `/resource/${id}` }, sha256: hashBytes(bytes) };
 });
 const ports: ExportPorts = {
  workspace, render, captureArtboard,
  readResource: async (id) => { const found = stored.get(id); if (!found) throw new Error('Missing resource'); return found; },
  getOutput: async (id) => { const found = outputs.get(id); if (!found) throw new Error('Missing built output'); return found; },
  persistResource: async (bytes, mimeType, name) => { stored.set('exported', { bytes, mimeType, name }); return { id: 'exported', url: '/resource/exported' }; },
 };
 const input = (format: ExportInput['format'], scope: ExportInput['scope'] = { kind: 'project' }): ExportInput => ({ workingCopyId: 'wc', format, scope });
 return { ports, workspace, ensureSnapshot, readFile, captureArtboard, render, stored, durable, outputs, sourceFiles, input, setCaptureHeight: (value: number) => { captureHeight = value; } };
}

async function built(files: Record<string, string>): Promise<BuiltOutput> {
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-export-')); temporaryRoots.push(root);
 for (const [file, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); }
 return { root, entryFile: Object.keys(files).find((file) => file.endsWith('.html')) ?? 'index.html', files: Object.keys(files), diagnostics: [], sources: {} };
}

describe('frozen PNG and PDF exports', () => {
 it.each([1, 2, 3] as const)('exports a real single PNG at %ix with one scale application', async (scale) => {
  const f = setup(); const result = await exportProject({ ...f.input('png', { kind: 'artboards', ids: ['board_first'] }), scale, annotations: true }, f.ports);
  const bytes = f.stored.get('exported')?.bytes;
  expect(bytes).toBeDefined();
  expect(Buffer.from(bytes ?? []).readUInt32BE(16)).toBe(40 * scale);
  expect(result.files[0]).toMatchObject({ mimeType: 'image/png', artboardId: 'board_first', sha256: hashBytes(bytes ?? new Uint8Array()) });
  expect(f.captureArtboard).toHaveBeenCalledWith(expect.objectContaining({ scale, annotations: true, fullPage: true, contentRevision: revision }));
  expect(f.ensureSnapshot).toHaveBeenCalledExactlyOnceWith('wc', revision);
  expect(f.durable.get(`${result.id}/${result.files[0]?.name}`)).toEqual(bytes);
 });
 it('pins one batch despite concurrent edits and maps ZIP files in topology order', async () => {
  const f = setup(); const result = await exportProject(f.input('png'), f.ports);
  const archive = unzipSync(f.stored.get('exported')?.bytes ?? new Uint8Array());
  expect(result.mapping.map((entry) => entry.artboardId)).toEqual(['board_first', 'board_second', 'board_late']);
  for (const item of result.mapping) expect([...archive[item.file]?.slice(0, 8) ?? []]).toEqual([...png(40, 60).slice(0, 8)]);
  expect(JSON.parse(strFromU8(archive['mapping.json'] ?? new Uint8Array()))).toEqual({ contentRevision: revision, mapping: result.mapping });
  expect(f.workspace.revision).toHaveBeenCalledTimes(1);
  expect(f.ensureSnapshot).toHaveBeenCalledTimes(1);
  expect(f.captureArtboard.mock.calls.every(([input]) => input.contentRevision === revision)).toBe(true);
  expect(f.readFile.mock.calls.every(([, , value]) => value === revision)).toBe(true);
 });
 it.each([
  [{ kind: 'page', ids: ['page_second'] }, ['board_second']],
  [{ kind: 'canvas', ids: ['canvas_early'] }, ['board_first', 'board_second']],
 ] as const)('selects %j without changing source order', async (scope, expected) => {
  const f = setup(); const result = await exportProject(f.input('png', { kind: scope.kind, ids: [...scope.ids] }), f.ports);
  expect(result.mapping.map((entry) => entry.artboardId)).toEqual(expected);
 });
 it('uses an explicitly supplied historical revision without resolving current again', async () => {
  const f = setup(); await exportProject({ ...f.input('png'), contentRevision: revision }, f.ports);
  expect(f.workspace.revision).not.toHaveBeenCalled();
 });
 it('rejects unknown scope IDs and mixed capture revisions before publishing', async () => {
  const f = setup(); await expect(exportProject(f.input('png', { kind: 'page', ids: ['missing'] }), f.ports)).rejects.toMatchObject({ code: 'invalid_input' });
  f.captureArtboard.mockImplementationOnce(async (input) => ({ ...await setup().ports.captureArtboard(input), contentRevision: changedRevision }));
  await expect(exportProject(f.input('png'), f.ports)).rejects.toMatchObject({ code: 'capture_unavailable' });
  expect(f.stored.has('exported')).toBe(false);
 });
 it('keeps a long artboard on one PDF page at its original proportions', async () => {
  const f = setup(); f.setCaptureHeight(2400);
  const result = await exportProject({ ...f.input('pdf', { kind: 'artboards', ids: ['board_first'] }), scale: 2 }, f.ports);
  const pdf = await PDFDocument.load(f.stored.get('exported')?.bytes ?? new Uint8Array());
  expect(pdf.getPages().map((page) => page.getSize())).toEqual([{ width: 30, height: 1800 }]);
  for (const page of pdf.getPages()) {
   const contents = page.node.Contents();
   if (!(contents instanceof PDFArray)) throw new Error('Expected a PDF page content stream');
   const operations = strFromU8(decodePDFRawStream(contents.lookup(0, PDFRawStream)).decode());
   expect(operations).toContain('30 0 0 1800 0 0 cm');
  }
  expect(result.mapping).toEqual([{ file: 'design.pdf#page=1', artboardId: 'board_first', renderId: 'render_board_first' }]);
  expect(result.warnings.map((entry) => entry.code)).toContain('export_raster_pdf');
  expect(result.warnings.map((entry) => entry.code)).not.toContain('export_pdf_paginated');
  expect(pdf.getSubject()).toContain('Text is not selectable');
 });
 it('preserves ordered artboard-to-page mapping without slicing long pages', async () => {
  const f = setup(); f.setCaptureHeight(1600);
  const result = await exportProject(f.input('pdf'), f.ports);
  const pdf = await PDFDocument.load(f.stored.get('exported')?.bytes ?? new Uint8Array());
  expect(pdf.getPages().map((page) => page.getSize())).toEqual(Array.from({ length: 3 }, () => ({ width: 30, height: 1200 })));
  expect(result.mapping).toEqual(['board_first', 'board_second', 'board_late'].map((artboardId, index) => ({ file: `design.pdf#page=${index + 1}`, artboardId, renderId: `render_${artboardId}` })));
 });
 it('accepts the PDF size limit and explicitly refuses larger artboards before publication', async () => {
  const f = setup(); f.setCaptureHeight(19200);
  const result = await exportProject(f.input('pdf', { kind: 'artboards', ids: ['board_first'] }), f.ports);
  const pdf = await PDFDocument.load(f.stored.get('exported')?.bytes ?? new Uint8Array());
  expect(pdf.getPages().map((page) => page.getSize())).toEqual([{ width: 30, height: 14400 }]);
  expect(result.mapping).toHaveLength(1);
  const tooLarge = setup(); tooLarge.setCaptureHeight(19201);
  await expect(exportProject(tooLarge.input('pdf', { kind: 'artboards', ids: ['board_first'] }), tooLarge.ports)).rejects.toMatchObject({ code: 'export_unavailable', message: expect.stringContaining('14400'), details: { artboardId: 'board_first', maximumPagePoints: 14400 } });
  expect(tooLarge.stored.has('exported')).toBe(false); expect(tooLarge.durable.size).toBe(0);
 });
});

describe('portable built HTML and full source packages', () => {
 it('copies built assets, removes only the marked SDK, and supplies multi-artboard navigation', async () => {
  const f = setup(); const output = await built({ 'index.html': '<html><head><script data-helpra-sdk>CONTROL_BRIDGE_SECRET</script><script>window.fixture=true</script><script type="module" src="./assets/app.js"></script><link rel="stylesheet" href="./assets/app.css"></head><body><button id="action">Ready</button></body></html>', 'assets/app.js': 'document.querySelector("button").onclick=()=>document.querySelector("button").textContent="Clicked";', 'assets/app.css': 'button{color:blue}' });
  for (const id of ['board_first', 'board_second', 'board_late']) f.outputs.set(`render_${id}`, output);
  const result = await exportProject(f.input('html'), f.ports);
  const archive = unzipSync(f.stored.get('exported')?.bytes ?? new Uint8Array());
  const html = strFromU8(archive['artboards/board_first/index.html'] ?? new Uint8Array());
  expect(html).not.toContain('CONTROL_BRIDGE_SECRET'); expect(html).not.toContain('data-helpra-sdk');
  expect(html).toContain('window.fixture=true'); expect(html).toContain('./assets/app.js');
  expect(strFromU8(archive['artboards/board_first/assets/app.js'] ?? new Uint8Array())).toContain('Clicked');
  expect(strFromU8(archive['index.html'] ?? new Uint8Array())).toContain('artboards/board_late/index.html');
  expect(strFromU8(archive['README.txt'] ?? new Uint8Array())).toContain('static HTTP server');
  expect(result.mapping).toHaveLength(3);
 });
 it('refuses a mandatory CDN and discloses links and backend actions without URL credentials', async () => {
  const f = setup(); f.outputs.set('render_board_first', await built({ 'index.html': '<script src="https://cdn.example/app.js"></script>' }));
  await expect(exportProject(f.input('html', { kind: 'artboards', ids: ['board_first'] }), f.ports)).rejects.toMatchObject({ code: 'export_external_dependency' });
  f.outputs.set('render_board_first', await built({ 'index.html': '<link rel="StyleSheet" href="  //cdn.example/app.css">' }));
  await expect(exportProject(f.input('html', { kind: 'artboards', ids: ['board_first'] }), f.ports)).rejects.toMatchObject({ code: 'export_external_dependency' });
  f.outputs.set('render_board_first', await built({ 'index.html': '<a href="https://user:secret@example.com/help?token=private">Help</a><form action="/api/submit"></form><script>fetch("/api/data")</script>' }));
  const result = await exportProject(f.input('html', { kind: 'artboards', ids: ['board_first'] }), f.ports);
  expect(result.warnings.map((warning) => warning.code)).toEqual(expect.arrayContaining(['export_backend_action', 'export_external_dependency']));
  expect(JSON.stringify(result.warnings)).not.toMatch(/secret|private/);
 });
 it('preserves a nested built HTML entry and copies only allowlisted output files', async () => {
  const f = setup(); const output = await built({ 'src/landing.html': '<script type="module" src="../assets/app.js"></script><script data-helpra-sdk>bridge()</script>', 'assets/app.js': 'document.body.dataset.ready="yes"' });
  await writeFile(path.join(output.root, 'unlisted-control.json'), 'do not export');
  f.outputs.set('render_board_first', output);
  const result = await exportProject(f.input('html', { kind: 'artboards', ids: ['board_first'] }), f.ports);
  const archive = unzipSync(f.stored.get('exported')?.bytes ?? new Uint8Array());
  expect(result.mapping[0]?.file).toBe('artboards/board_first/src/landing.html');
  expect(strFromU8(archive['artboards/board_first/src/landing.html'] ?? new Uint8Array())).toContain('../assets/app.js');
  expect(Object.keys(archive).some((file) => file.includes('unlisted-control'))).toBe(false);
 });
 it('keeps system, provenance, discussions, attachments and history but excludes private/temp paths', async () => {
  const f = setup();
  const included = ['design.manifest.json', 'design-system/system.json', 'components/button/index.ts', 'canvases/main/canvas.json', 'imports/original/source.html', '.system/review/threads/thread.json', '.system/review/attachments/image.png', `${historyPrefix(revision)}/manifest.json`, `${historyPrefix(revision)}/files/src/index.html`];
  const excluded = ['.git/config', '.env', 'src/.env.production', '.system/cache/render.js', '.system/local/state.json', '.system/review/secret.json', '.system/review/key.pem', 'node_modules/package/index.js', 'exports/old/source.zip'];
  for (const filename of [...included, ...excluded]) f.sourceFiles.push({ path: filename, bytes: strToU8(filename) });
  const result = await exportProject(f.input('source'), f.ports);
  const archive = unzipSync(f.stored.get('exported')?.bytes ?? new Uint8Array());
  expect(Object.keys(archive).sort()).toEqual(included.sort());
  expect(f.captureArtboard).not.toHaveBeenCalled(); expect(f.render).not.toHaveBeenCalled();
  expect(f.durable.has(`${result.id}/project-source.zip`)).toBe(true);
 });
 it('rejects unsafe archive paths rather than writing traversal entries', async () => {
  const f = setup(); f.sourceFiles.push({ path: '.system/review/%2e%2e/local/secret', bytes: strToU8('private') });
  await expect(exportProject(f.input('source'), f.ports)).rejects.toMatchObject({ code: 'path_outside_root' });
 });
});
