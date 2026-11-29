import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { renderHarness } from '../render/harness.js';
import type { SnapshotReader } from '../../src/contracts/project-read.types.js';
import { readSystemBrowserSource } from '../../src/system/browser-source.js';
import { hashBytes } from '../../src/project/paths.js';
import { systemBrowserCatalogSchema } from '../../src/contracts/system-browser.schemas.js';

describe('saved browser input bounds before artifact materialization', () => {
 let h: Awaited<ReturnType<typeof renderHarness>>, reader: SnapshotReader;
 beforeAll(async () => {
  h = await renderHarness();
  await h.workspace.ensureSnapshot(h.project.workingCopyId, h.project.contentRevision);
  reader = await h.workspace.openSnapshot(h.project.workingCopyId, h.project.contentRevision);
 });
 afterEach(() => vi.restoreAllMocks());
 afterAll(async () => h?.close());
 const read = () => readSystemBrowserSource(h.workspace, h.project.workingCopyId, h.project.contentRevision);
 const member = (name: string, size: number) => ({ path: `design-system/${name}`, hash: hashBytes(name), size });
 function withMembers(files: SnapshotReader['record']['files']): void {
  vi.spyOn(h.workspace, 'openSnapshot').mockResolvedValue({ ...reader, record: { ...reader.record, files } });
 }
 test('inherited lookup keys remain unknown MIME extensions in the saved catalog', async () => {
  withMembers([member('assets/sample.constructor', 1), member('assets/sample.__proto__', 1)]);
  expect(systemBrowserCatalogSchema.parse((await read()).catalog).files.map(file => file.mimeType)).toEqual(['application/octet-stream', 'application/octet-stream']);
 });
 test.each([
  ['member count', () => Array.from({ length: 2049 }, (_, i) => member(`${i}.txt`, 1))],
  ['single member', () => [member('large.txt', 16 * 1024 * 1024 + 1)]],
  ['package bytes', () => Array.from({ length: 5 }, (_, i) => member(`${i}.txt`, 16 * 1024 * 1024))],
  ['original JSON', () => [member('tokens.json', 2 * 1024 * 1024 + 1)]],
  ['preview metadata member', () => [member('components/Test/preview.html', 1024 * 1024 + 1)]],
 ])('rejects excessive %s', async (_name, files) => {
  withMembers(files());
  await expect(read()).rejects.toMatchObject({ code: 'resource_limit' });
 });
 test('rejects aggregate preview metadata and serialized catalog sizes', async () => {
  const files = Array.from({ length: 9 }, (_, i) => member(`components/Fixture${i}/preview.html`, 1024 * 1024));
  const originalRead = reader.readFile.bind(reader);
  const readFile = vi.fn(async (file: string) => file.endsWith('/preview.html') ? { path: file, content: '<div>Fixture</div>', hash: hashBytes('Fixture') } : originalRead(file));
  const snapshot = vi.spyOn(h.workspace, 'openSnapshot').mockResolvedValue({ ...reader, record: { ...reader.record, files }, readFile });
  await expect(read()).rejects.toMatchObject({ code: 'resource_limit' });
  expect(readFile.mock.calls.filter(([file]) => file.endsWith('/preview.html'))).toHaveLength(8);
  const content = JSON.stringify({ value: 'x'.repeat(2 * 1024 * 1024 - 12) });
  snapshot.mockResolvedValue({ ...reader, record: { ...reader.record, files: [member('manifest.json', content.length), member('tokens.json', content.length)] }, readFile: async file => file.endsWith('/manifest.json') || file.endsWith('/tokens.json') ? { path: file, content, hash: hashBytes(content) } : originalRead(file) });
  await expect(read()).rejects.toMatchObject({ code: 'resource_limit' });
 });
 test('canonical paths cannot leave the system subtree or name private members', async () => {
  const originalRead = reader.readFile.bind(reader), system = JSON.parse((await originalRead('design-system/system.json')).content) as Record<string, unknown>;
  const snapshot = vi.spyOn(h.workspace, 'openSnapshot');
  for (const manifest of ['src/landing.html', 'design-system/.env']) {
   snapshot.mockResolvedValue({ ...reader, readFile: async file => file === 'design-system/system.json' ? { path: file, content: JSON.stringify({ ...system, extensions: { canonical: { manifest } } }), hash: hashBytes(manifest) } : originalRead(file) });
   await expect(read()).rejects.toMatchObject({ code: 'forbidden_path' });
  }
 });
});
