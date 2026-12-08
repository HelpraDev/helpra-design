import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sourceReferenceSchema } from '../../src/contracts/context-read.schemas.js';
import { historyPrefix } from '../../src/project/revisions.js';
import * as paths from '../../src/project/paths.js';
import * as snapshot from '../../src/system/snapshot.js';
import * as build from '../../src/render/build.js';
import { ergonomicsFixture } from './mcp-ergonomics.fixture.js';

const dataSchema = z.object({
 contentRevision: z.string(), requestedRevision: z.string(), sources: z.array(sourceReferenceSchema), nextCursor: z.string().optional(), total: z.number().optional(),
 selection: z.object({ artboard: z.object({ id: z.string(), entrypoint: z.object({ path: z.string() }) }), render: z.object({ theme: z.string(), scenario: z.string() }) }).optional(),
 verification: z.object({ scope: z.string(), fullProjectAudit: z.literal(false), usedTokens: z.literal('unknown'), reactMappings: z.literal('unknown') }),
 chunk: z.object({ path: z.string(), hash: z.string(), size: z.number(), mimeType: z.string(), offset: z.number(), nextOffset: z.number(), encoding: z.enum(['utf8', 'base64']), content: z.string(), complete: z.boolean() }).optional(),
});
const success = z.object({ ok: z.literal(true), data: dataSchema });
describe('pinned selected implementation and exact bounded source bytes', () => {
 let f: Awaited<ReturnType<typeof ergonomicsFixture>>;
 beforeAll(async () => { f = await ergonomicsFixture(); });
 afterEach(() => vi.restoreAllMocks());
 afterAll(async () => f?.close());
 const input = () => ({ workingCopyId: f.project.workingCopyId, contentRevision: f.project.contentRevision });
 const body = (result: Awaited<ReturnType<typeof f.call>>) => success.parse(JSON.parse(result.content[0]?.text ?? '{}')).data;
 test('selected closure pages omit unrelated source and hidden builds/indexes; full audit still rejects its corruption', async () => {
  const unrelated = path.join(f.root, historyPrefix(f.project.contentRevision), 'files/src/unrelated-large.html'), original = await readFile(unrelated);
  const live = vi.spyOn(f.workspace, 'getProjectRevision'), scan = vi.spyOn(f.workspace, 'revision'), ensure = vi.spyOn(f.workspace, 'ensureSnapshot');
  const audit = vi.spyOn(f.workspace, 'getSnapshot'), index = vi.spyOn(snapshot, 'indexSnapshot'), preview = vi.spyOn(build, 'buildPreview'), render = vi.spyOn(f.renderer, 'render');
  const read = vi.spyOn(paths, 'readProjectBytes');
  await writeFile(unrelated, 'corrupt unrelated saved source');
  try {
   const all: z.infer<typeof sourceReferenceSchema>[] = [];
   let cursor: string | undefined;
   do {
    const response = await f.call('design_get_context', { ...input(), detail: 'implementation', artboardId: 'artboard-landing-desktop', limit: 200, ...(cursor ? { cursor } : {}) });
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(12 * 1024);
    const data = body(response); all.push(...data.sources); cursor = data.nextCursor;
    expect(data.selection?.artboard.id).toBe('artboard-landing-desktop');
    expect(data.selection?.render).toMatchObject({ theme: 'light', scenario: 'default' });
    expect(data.contentRevision).toBe(f.project.contentRevision);
    expect(data.verification).toMatchObject({ fullProjectAudit: false, usedTokens: 'unknown', reactMappings: 'unknown' });
   } while (cursor);
   expect(new Set(all.map(ref => ref.path)).size).toBe(all.length);
   expect(all.map(ref => ref.path)).toEqual(expect.arrayContaining(['src/landing.html', 'src/layout.css', 'components/button/button.js', 'assets/helpra-mark.svg', 'fixtures/default.json', 'design-system/system.json']));
   expect(all.map(ref => ref.path)).not.toContain('src/admin.html');
   expect(all.some(ref => ref.mimeType === 'font/woff2')).toBe(true);
   expect(read.mock.calls.some(([, name]) => name.endsWith('/files/src/unrelated-large.html'))).toBe(false);
   for (const spy of [live, scan, ensure, audit, index, preview, render]) expect(spy).not.toHaveBeenCalled();
   const reference = all.find(ref => ref.path === 'src/landing.html'); if (!reference) throw new Error('Missing entrypoint');
   const resource = z.object({ contents: z.array(z.object({ mimeType: z.string(), blob: z.string() })) }).parse(await f.client.readResource({ uri: reference.uri })).contents[0];
   const bytes = await readFile(path.join(f.root, 'src/landing.html'));
   expect(Buffer.from(resource?.blob ?? '', 'base64')).toEqual(bytes); expect(reference.hash).toBe(paths.hashBytes(bytes)); expect(reference.size).toBe(bytes.length);
   expect(resource?.mimeType).toBe('text/html'); expect(reference.resource.url).toBe(`/api/resources/${reference.resource.id}`);
   const repeated = body(await f.call('design_get_context', { ...input(), detail: 'implementation', artboardId: 'artboard-landing-desktop', limit: 1 }));
   expect(repeated.sources[0]?.resource.id).toBe(reference.resource.id);
   await expect(f.workspace.getSnapshot(f.project.workingCopyId, f.project.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  } finally { await writeFile(unrelated, original); }
 });
 test.each(['src/escaped.txt', 'assets/binary.bin'])('reconstructs %s exactly across bounded chunks, escaping and Unicode boundaries', async file => {
  const expected = await readFile(path.join(f.root, file)), reconstructed: Buffer[] = [];
  let cursor: string | undefined, offset = 0, calls = 0;
  do {
   const response = await f.call('design_get_context', { ...input(), detail: 'files', read: 'chunk', paths: [file], ...(cursor ? { cursor } : {}) });
   expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(16 * 1024);
   const data = body(response), chunk = data.chunk; if (!chunk) throw new Error('Missing chunk');
   expect(chunk.offset).toBe(offset); expect(chunk.hash).toBe(paths.hashBytes(expected)); expect(chunk.size).toBe(expected.length);
   const bytes = Buffer.from(chunk.content, chunk.encoding === 'utf8' ? 'utf8' : 'base64');
   expect(bytes.length).toBe(chunk.nextOffset - chunk.offset); expect(bytes.length).toBeGreaterThan(0);
   reconstructed.push(bytes); offset = chunk.nextOffset; cursor = data.nextCursor;
   expect(chunk.complete).toBe(!cursor); if (++calls > 100) throw new Error('Unbounded chunk pagination');
  } while (cursor);
  expect(calls).toBeGreaterThan(1); expect(Buffer.concat(reconstructed)).toEqual(expected); expect(offset).toBe(expected.length);
  const full = body(await f.call('design_get_context', { ...input(), detail: 'files', read: 'full', paths: [file] }));
  expect(full.chunk?.complete).toBe(true); expect(full.nextCursor).toBeUndefined();
  expect(Buffer.from(full.chunk?.content ?? '', full.chunk?.encoding === 'utf8' ? 'utf8' : 'base64')).toEqual(expected);
 });
 test('both artboard-scoped pages verify a real 4 MiB + 1 entrypoint without buffering it', async () => {
  const file = 'src/landing.html', size = 4 * 1024 * 1024 + 1;
  const original = await readFile(path.join(f.root, file), 'utf8');
  const html = original + 'a'.repeat(size - Buffer.byteLength(original));
  const expected = Buffer.from(html), hash = paths.hashBytes(expected);
  const request = { workingCopyId: f.project.workingCopyId, detail: 'files', read: 'chunk',
   artboardId: 'artboard-landing-desktop', paths: [file] };
  await writeFile(path.join(f.root, file), html);
  try {
   const { contentRevision } = await f.workspace.revision(request.workingCopyId);
   await f.workspace.ensureSnapshot(request.workingCopyId, contentRevision);
   const read = vi.spyOn(paths, 'readProjectBytes'), verify = vi.spyOn(paths, 'verifyProjectFileDigest'), alloc = vi.spyOn(Buffer, 'alloc');
   const page = async (offset: number, cursor?: string) => {
    read.mockClear(); verify.mockClear(); alloc.mockClear();
    const result = await f.call('design_get_context', { ...request, contentRevision, ...(cursor ? { cursor } : {}) });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16 * 1024);
    const { chunk, nextCursor } = body(result);
    expect(chunk).toMatchObject({ path: file, offset, size, hash, complete: false });
    expect(chunk?.content).toBe(expected.subarray(offset, chunk?.nextOffset).toString('utf8'));
    expect(read.mock.calls.some(([, relative]) => relative.endsWith('/' + file))).toBe(false);
    expect(verify.mock.calls.filter(([, relative]) => relative.endsWith('/' + file))).toHaveLength(1);
    expect(alloc.mock.calls.every(([length]) => length <= 64 * 1024)).toBe(true);
    if (!chunk || !nextCursor) throw new Error('Expected a bounded page and cursor');
    return { nextOffset: chunk.nextOffset, nextCursor };
   };
   const first = await page(0);
   await page(first.nextOffset, first.nextCursor);
  } finally { await writeFile(path.join(f.root, file), original); }
 });
 test('a scoped chunk admits a transitive dependency and rejects unrelated project sources', async () => {
  const args = { ...input(), artboardId: 'artboard-landing-desktop', detail: 'files', read: 'chunk' };
  const dependency = await f.call('design_get_context', { ...args, paths: ['assets/helpra-mark.svg'] });
  expect(body(dependency).chunk).toMatchObject({ path: 'assets/helpra-mark.svg', offset: 0 });
  const unrelated = await f.call('design_get_context', { ...args, paths: ['src/admin.html'] });
  expect(JSON.parse(unrelated.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'missing_reference' } });
 });
 test('MCP files default is bounded while direct common operations keep legacy whole-text behavior', async () => {
  const response = await f.call('design_get_context', { ...input(), detail: 'files', paths: ['src/escaped.txt'] });
  expect(body(response).chunk?.nextOffset).toBeLessThan(Buffer.byteLength(f.unicode));
  const legacy = await f.operations.execute('design_get_context', { workingCopyId: f.project.workingCopyId, detail: 'files', paths: ['src/escaped.txt'] }, { kind: 'agent', trustedLocal: false });
  expect(legacy).toMatchObject({ ok: true, data: { files: [{ content: f.unicode }] } });
 });
 test('cursors reject revision/copy/artboard/path/mode changes and legacy unbound offsets', async () => {
  const args = { ...input(), detail: 'files', read: 'chunk', paths: ['src/escaped.txt'] };
  const first = body(await f.call('design_get_context', args)); if (!first.nextCursor) throw new Error('Missing cursor');
  for (const change of [{ workingCopyId: 'wc-foreign' }, { contentRevision: `sha256:${'f'.repeat(64)}` }, { artboardId: 'artboard-app-desktop' }, { paths: ['src/admin.html'] }, { read: 'full' }, { detail: 'implementation', artboardId: 'artboard-landing-desktop', read: 'refs' }, { cursor: Buffer.from('context:1').toString('base64url') }]) {
   const response = await f.call('design_get_context', { ...args, cursor: first.nextCursor, ...change });
   expect(JSON.parse(response.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
 });
 test('nonmembers, selected foreign paths, missing current history and changed consumed bytes fail closed', async () => {
  for (const args of [{ paths: ['src/not-member.txt'] }, { paths: ['src/admin.html'], artboardId: 'artboard-landing-desktop' }, { contentRevision: `sha256:${'f'.repeat(64)}`, paths: ['src/landing.html'] }]) {
   expect((await f.call('design_get_context', { ...input(), detail: 'files', read: 'chunk', ...args })).isError).toBe(true);
  }
  const manifest = path.join(f.root, historyPrefix(f.project.contentRevision), 'manifest.json');
  const scan = vi.spyOn(f.workspace, 'revision'), ensure = vi.spyOn(f.workspace, 'ensureSnapshot');
  await rename(manifest, manifest + '.preserved');
  try {
   const result = await f.call('design_get_context', { ...input(), detail: 'files', read: 'chunk', paths: ['src/landing.html'] });
   expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
   expect(scan).not.toHaveBeenCalled(); expect(ensure).not.toHaveBeenCalled();
  } finally { await rename(manifest + '.preserved', manifest); }
  const saved = path.join(f.root, historyPrefix(f.project.contentRevision), 'files/src/landing.html'), original = await readFile(saved);
  await writeFile(saved, 'tampered source');
  try { expect((await f.call('design_get_context', { ...input(), detail: 'implementation', artboardId: 'artboard-landing-desktop' })).isError).toBe(true); }
  finally { await writeFile(saved, original); }
 });
});
