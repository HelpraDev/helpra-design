import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sourceReferenceSchema } from '../../src/contracts/context-read.schemas.js';
import { hashBytes } from '../../src/project/paths.js';
import { createControlHandler } from '../../src/service/http.js';
import { ergonomicsFixture } from './mcp-ergonomics.fixture.js';
import { inject } from './http-inject.js';
import { capture, render } from '../review/fixture.js';

describe('legacy HTTP compatibility, protected native resources and unchanged inline image', () => {
 let f: Awaited<ReturnType<typeof ergonomicsFixture>>, handler: ReturnType<typeof createControlHandler>;
 const human = 'h'.repeat(43), agent = 'a'.repeat(43);
 beforeAll(async () => {
  f = await ergonomicsFixture();
  handler = createControlHandler({ mode: 'server', readGuide: () => f.design.getGuide(), origin: () => 'http://127.0.0.1:4310', previewOrigin: () => 'http://127.0.0.1:4311', token: human, agentToken: agent, operations: f.operations, workspace: f.workspace, uiDir: f.root, readResource: id => f.renderer.readResource(id) });
 });
 afterEach(() => vi.restoreAllMocks());
 afterAll(async () => { handler?.close(); await f?.close(); });
 test('project discovery adds the actual name without a source/revision/usage scan', async () => {
  const project = vi.spyOn(f.workspace, 'getProjectRevision'), revision = vi.spyOn(f.workspace, 'revision'), full = vi.spyOn(f.design, 'getContext');
  for (const token of [human, agent]) {
   const response = await inject(handler.handle, '/api/operations/design_list_projects', { method: 'POST', body: {}, token });
   expect(response.status).toBe(200);
   expect(JSON.parse(response.text)).toMatchObject({ ok: true, data: { projects: [{ name: 'Helpra Studio', projectId: f.project.projectId, workingCopyId: f.project.workingCopyId }] } });
   expect(response.text).not.toContain('rootPath');
  }
  for (const spy of [project, revision, full]) expect(spy).not.toHaveBeenCalled();
 });
 test('native resource bytes/hash/MIME are stable, authenticated and available to either actor', async () => {
  const input = { workingCopyId: f.project.workingCopyId, contentRevision: f.project.contentRevision, detail: 'files', read: 'refs', paths: ['src/landing.html'] };
  const result = await f.call('design_get_context', input);
  const data = z.object({ data: z.object({ sources: z.array(sourceReferenceSchema) }) }).parse(JSON.parse(result.content[0]?.text ?? '{}')).data;
  const source = data.sources[0]; if (!source) throw new Error('Missing source reference');
  const expected = await readFile(path.join(f.root, 'src/landing.html'));
  expect((await inject(handler.handle, source.resource.url)).status).toBe(401);
  for (const token of [human, agent]) {
   const response = await inject(handler.handle, source.resource.url, { token });
   expect(response.status).toBe(200); expect(response.bytes).toEqual(expected); expect(hashBytes(response.bytes)).toBe(source.hash);
   expect(response.headers['content-type']).toBe('text/html'); expect(response.headers['content-disposition']).toContain('attachment;');
  }
  expect((await inject(handler.handle, '/api/resources/resource-foreign', { token: agent })).status).toBe(404);
 });
 test('legacy REST file read keeps the complete text while an explicit chunk remains bounded', async () => {
  const body = { workingCopyId: f.project.workingCopyId, detail: 'files', paths: ['src/escaped.txt'] };
  const response = await inject(handler.handle, '/api/operations/design_get_context', { method: 'POST', body, token: agent });
  expect(response.status).toBe(200); expect(JSON.parse(response.text)).toMatchObject({ ok: true, data: { files: [{ content: f.unicode }] } });
  const bounded = await inject(handler.handle, '/api/operations/design_get_context', { method: 'POST', body: { ...body, contentRevision: f.project.contentRevision, read: 'chunk' }, token: agent });
  expect(bounded.status).toBe(200); expect(z.object({ data: z.object({ chunk: z.object({ complete: z.literal(false) }) }) }).safeParse(JSON.parse(bounded.text)).success).toBe(true);
 });
 test('one existing screenshot result still produces the same inline PNG and protected resource link', async () => {
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ9kAAAAASUVORK5CYII=', 'base64');
  const record = { ...render('render-image', f.project.contentRevision), workingCopyId: f.project.workingCopyId, artboardId: 'artboard-landing-desktop' };
  const image = { ...capture(record, 'capture-image'), width: 1, height: 1, sha256: hashBytes(bytes) };
  vi.spyOn(f.renderer, 'captureArtboard').mockResolvedValue(image);
  vi.spyOn(f.renderer, 'readResource').mockResolvedValue({ bytes, mimeType: 'image/png', name: 'capture-image.png' });
  const response = await f.call('design_screenshot_artboard', { workingCopyId: record.workingCopyId, artboardId: record.artboardId, contentRevision: record.contentRevision });
  expect(response.content).toHaveLength(3);
  expect(response.content[1]).toEqual({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' });
  expect(response.content[2]).toEqual({ type: 'resource_link', uri: `helpra-design://resources/${image.resource.id}`, name: `${image.id}.png`, mimeType: 'image/png' });
  expect(JSON.parse(response.content[0]?.text ?? '{}')).toEqual({ ok: true, data: image });
  expect(response.structuredContent).toEqual({ ok: true, data: image });
  expect(JSON.stringify(response.structuredContent)).not.toContain(bytes.toString('base64'));
 });
});
