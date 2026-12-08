import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderHarness } from '../render/harness.js';
import type { SnapshotReader } from '../../src/contracts/project-read.types.js';
import { readStandaloneDesignSystemBrowserSource, readSystemBrowserSource } from '../../src/system/browser-source.js';
import { validateBrowserConfiguration } from '../../src/system/browser-config.js';
import { createDemoProject } from '../../src/project/demo.js';
import { validateDesignSystemRoot } from '../../src/project/design-systems.js';
import { ProjectWorkspace } from '../../src/project/workspace.js';
import { readSystemReader } from '../../src/system/reader-bootstrap.js';
import { MAX_DOCUMENT_BYTES } from '../../src/contracts/design-system-skill.js';
import { getDesignSystemDoc, readDesignSystemOverview } from '../../src/project/design-system-documents.js';
import { hashBytes } from '../../src/project/paths.js';
import { systemBrowserCatalogSchema } from '../../src/contracts/system-browser.schemas.js';

vi.mock(import('node:fs/promises'), async importOriginal => {
 const original = await importOriginal();
 return { ...original, open: vi.fn(original.open) };
});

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
  expect(readFile).not.toHaveBeenCalled();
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

test.each([
 ['file count', 2049, 0, 'asset'],
 ['individual size', 1, 16 * 1024 * 1024 + 1, 'asset'],
 ['total bytes', 5, 16 * 1024 * 1024, 'asset'],
 ['canonical tokens', 1, 2 * 1024 * 1024 + 1, 'canonical-tokens.json'],
] as const)('rejects standalone %s before opening inventory files', async (_name, count, bytes, name) => {
 const directory = await fs.mkdtemp(join(tmpdir(), 'system-browser-bounds-'));
 const root = join(directory, 'design-system');
 try {
  await createDemoProject(directory);
  const { system } = await validateDesignSystemRoot(root);
  system.extensions = { ...system.extensions, canonical: { tokens: 'design-system/canonical-tokens.json' } };
  for (let index = 0; index < count; index++) {
   const file = join(root, name === 'asset' ? `asset-${index}.txt` : name);
   await fs.writeFile(file, '');
   if (bytes) await fs.truncate(file, bytes);
  }
  const open = vi.mocked(fs.open).mockClear();
  await expect(validateBrowserConfiguration(root, system, { mode: 'local' })).rejects.toMatchObject({ code: 'resource_limit' });
  await expect(readStandaloneDesignSystemBrowserSource(root, system)).rejects.toMatchObject({ code: 'resource_limit' });
  expect(open).not.toHaveBeenCalled();
 } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test.each(['fallback', 'declared', 'oversized source', 'tokens.css', 'README.md'] as const)('checks the external reader budget for %s', async selected => {
 const directory = await fs.mkdtemp(join(tmpdir(), 'system-reader-bounds-'));
 const root = join(directory, 'project', 'design-system');
 const workspace = new ProjectWorkspace({ stateDir: join(directory, 'registry') });
 try {
  await createDemoProject(join(directory, 'project'));
  await workspace.initialize();
  const { systemId } = await workspace.registerDesignSystem({ rootPath: root });
  if (selected === 'declared') {
   const descriptor = join(root, 'system.json');
   const { system } = await validateDesignSystemRoot(root);
   system.tokens.foundation = 'design-system/tokens/custom.json';
   await fs.writeFile(descriptor, JSON.stringify(system));
   await fs.writeFile(join(root, 'tokens', 'custom.json'), '{"selected":"declared"}');
  }
  if (selected === 'README.md') {
   await fs.writeFile(join(root, selected), '');
   await fs.truncate(join(root, selected), 256 * 1024 + 1);
  } else if (selected === 'oversized source' || selected === 'tokens.css') {
   const member = join(root, selected === 'tokens.css' ? selected : 'large.bin');
   await fs.writeFile(member, '');
   await fs.truncate(member, (selected === 'tokens.css' ? 2 : 16) * 1024 * 1024 + 1);
  } else {
   await fs.truncate(join(root, 'tokens', 'foundation.tokens.json'), 2 * 1024 * 1024 + 1);
  }
  const open = vi.mocked(fs.open).mockClear();
  if (selected === 'declared') {
   await expect(readSystemReader(workspace, systemId)).resolves.toMatchObject({
    supplemental: { foundation: { selected: 'declared' } },
   });
  } else if (selected === 'README.md') {
   await expect(readSystemReader(workspace, systemId)).resolves.toMatchObject({ documents: expect.arrayContaining([
    expect.objectContaining({ docPath: selected, unavailable: 'too_large' }),
    expect.objectContaining({ docPath: 'rules/accessibility.md', markdown: expect.stringContaining('# accessibility') }),
   ]) });
   const { system } = await validateDesignSystemRoot(root);
   open.mockClear();
   await expect(validateBrowserConfiguration(root, system, { mode: 'external' })).resolves.toBeUndefined();
   expect(open.mock.calls.map(([file]) => String(file))).not.toContain(join(root, selected));
  } else {
   await expect(readSystemReader(workspace, systemId)).rejects.toMatchObject({ code: 'resource_limit' });
   const opened = open.mock.calls.map(([file]) => String(file)).filter(file => file.startsWith(root));
   expect(opened).toEqual(selected === 'fallback' ? [join(root, 'system.json')] : []);
   const { system } = await validateDesignSystemRoot(root);
   open.mockClear();
   await expect(validateBrowserConfiguration(root, system, { mode: 'external' })).rejects.toMatchObject({ code: 'resource_limit' });
   expect(open).not.toHaveBeenCalled();
  }
 } finally {
  await workspace.close();
  await fs.rm(directory, { recursive: true, force: true });
 }
});


test('rejects an oversized document before opening it for a document read', async () => {
 const directory = await fs.mkdtemp(join(tmpdir(), 'system-reader-skill-bounds-'));
 const project = join(directory, 'project');
 const root = join(project, 'design-system');
 const workspace = new ProjectWorkspace({ stateDir: join(directory, 'registry') });
 try {
  await createDemoProject(project);
  await workspace.initialize();
  const { systemId } = await workspace.registerDesignSystem({ rootPath: root });
  const filename = join(root, 'SKILL.md');
  await fs.writeFile(join(root, 'README.md'), '# Available overview');
  const source = '# Skill'.padEnd(MAX_DOCUMENT_BYTES, ' ');
  await fs.writeFile(filename, source);
  const local = await readDesignSystemOverview(workspace, systemId);
  const external = await readSystemReader(workspace, systemId);
  expect(local.docs.find(doc => doc.docPath === 'SKILL.md')).toHaveProperty('markdown', source);
  await expect(getDesignSystemDoc(workspace, { systemId, docPath: 'SKILL.md' }, external.catalog.contentRevision))
   .resolves.toHaveProperty('markdown', source);

  await fs.writeFile(filename, source + ' ');
  const open = vi.mocked(fs.open).mockClear();
  const bounded = await readDesignSystemOverview(workspace, systemId);
  expect(bounded.docs.find(doc => doc.docPath === 'README.md')).toHaveProperty('markdown', '# Available overview');
  expect(bounded.docs.find(doc => doc.docPath === 'SKILL.md')).toHaveProperty('unavailable', 'too_large');
  expect(open.mock.calls.filter(([file]) => String(file) === filename)).toHaveLength(1);
  open.mockClear();
  await expect(getDesignSystemDoc(workspace, { systemId, docPath: 'SKILL.md' }, external.catalog.contentRevision))
   .rejects.toMatchObject({ code: 'resource_limit', details: {
    docPath: 'SKILL.md', actualBytes: MAX_DOCUMENT_BYTES + 1, limitBytes: MAX_DOCUMENT_BYTES,
   } });
  expect(open.mock.calls.map(([file]) => String(file))).not.toContain(filename);
  const bootstrap = await readSystemReader(workspace, systemId);
  expect(bootstrap.documents.find(doc => doc.docPath === 'SKILL.md')).toHaveProperty('unavailable', 'too_large');
  expect(bootstrap.documents.find(doc => doc.docPath === 'README.md')).toHaveProperty('markdown', '# Available overview');
 } finally {
  await workspace.close();
  await fs.rm(directory, { recursive: true, force: true });
 }
});
