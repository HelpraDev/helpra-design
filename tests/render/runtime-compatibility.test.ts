import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { FileCache } from '../../src/project/file-cache.js';
import { previewHandler } from '../../src/render/preview.js';
import { render } from '../review/fixture.js';
import { inject } from '../service/http-inject.js';

test('a persisted old SDK is replaced by the fresh own-text hook without changing saved output or render identity', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-runtime-hook-'));
 const record = render(`render-${randomUUID()}`), html = '<html><head><script data-helpra-sdk>window.oldSdk=true;</script></head><body><main>Parent<span>Child</span></main></body></html>';
 await writeFile(path.join(directory, 'index.html'), html);
 const before = structuredClone(record);
 const cache = new FileCache();
 const handler = previewHandler({ cache, origin: () => 'http://127.0.0.1:4310', controlOrigin: () => 'http://127.0.0.1:4311', getRender: async () => record, getOutput: async () => ({ root: directory, files: ['index.html'], entryFile: 'index.html', sources: {}, diagnostics: [] }) });
 try {
  const response = await inject(handler, `/renders/${record.renderId}/index.html`);
  expect(response.status).toBe(200); expect(response.text).not.toContain('window.oldSdk');
  expect(response.text).toContain('ownTextTruncated'); expect(response.text).toContain('Node.TEXT_NODE');
  expect(response.text).toContain(record.renderId); expect(response.text).toContain(record.channelId);
  expect(await readFile(path.join(directory, 'index.html'), 'utf8')).toBe(html); expect(record).toEqual(before);
 } finally { cache.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a cached preview never follows a replaced build root', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-preview-root-'));
 const root = path.join(directory, 'output'), alternate = path.join(directory, 'alternate');
 const record = render(`render-${randomUUID()}`);
 const cache = new FileCache();
 const handler = previewHandler({ cache, origin: () => 'http://127.0.0.1:4310', controlOrigin: () => 'http://127.0.0.1:4311',
  getRender: async () => record, getOutput: async () => ({ root, files: ['index.html'], entryFile: 'index.html', sources: {}, diagnostics: [] }) });
 try {
  await mkdir(root);
  await writeFile(path.join(root, 'index.html'), '<p>Preview</p>');
  const url = `/renders/${record.renderId}/index.html`;
  expect((await inject(handler, url)).status).toBe(200);
  await rename(root, alternate);
  await symlink(alternate, root);
  expect((await inject(handler, url)).status).toBe(404);
 } finally { cache.close(); await rm(directory, { recursive: true, force: true }); }
});
