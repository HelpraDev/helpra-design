import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ResourceStore } from '../../src/render/resources.js';
import { hashBytes } from '../../src/project/paths.js';

describe('stable native source resource partial persistence', () => {
 let directory: string;
 const bytes = Buffer.from('Exact native source 😀\n');
 const input = { workingCopyId: 'wc-source', contentRevision: hashBytes('saved'), path: 'src/frame.html', mimeType: 'text/html', bytes };
 beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), 'helpra-source-resource-')); });
 afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
 const file = (id: string, extension: string) => path.join(directory, 'resources', `${id}.${extension}`);
 test('completes only missing metadata across restarts while preserving matching orphan bytes/inode', async () => {
  const resource = await new ResourceStore(directory).source(input), binary = file(resource.id, 'bin');
  const before = await stat(binary); await rm(file(resource.id, 'json'));
  for (let restart = 0; restart < 2; restart++) {
   const store = new ResourceStore(directory);
   expect(await store.source(input)).toEqual(resource);
   expect(await store.read(resource.id)).toEqual({ bytes, mimeType: input.mimeType, name: input.path });
  }
  expect((await stat(binary)).ino).toBe(before.ino); expect(await readFile(binary)).toEqual(bytes);
  expect(JSON.parse(await readFile(file(resource.id, 'json'), 'utf8'))).toEqual({ id: resource.id, mimeType: input.mimeType, name: input.path, sha256: hashBytes(bytes) });
 });
 test('same-store in-flight calls coalesce and separate fresh stores can publish the identical pair concurrently', async () => {
  const store = new ResourceStore(directory), first = store.source(input), second = store.source(input);
  expect(second).toBe(first); const resource = await first;
  await rm(file(resource.id, 'json')); await rm(file(resource.id, 'bin'));
  const results = await Promise.all(Array.from({ length: 8 }, () => new ResourceStore(directory).source(input)));
  expect(results).toEqual(Array.from({ length: 8 }, () => resource));
  expect((await store.read(resource.id)).bytes).toEqual(bytes);
 });
 test('conflicting orphan bytes fail closed and are never replaced or issued with new metadata', async () => {
  const resource = await new ResourceStore(directory).source(input), corrupt = Buffer.from('Conflicting bytes');
  await rm(file(resource.id, 'json')); await writeFile(file(resource.id, 'bin'), corrupt);
  for (let restart = 0; restart < 2; restart++) await expect(new ResourceStore(directory).source(input)).rejects.toMatchObject({ code: 'resource_corrupt' });
  expect(await readFile(file(resource.id, 'bin'))).toEqual(corrupt);
  await expect(readFile(file(resource.id, 'json'))).rejects.toMatchObject({ code: 'ENOENT' });
 });
 test.each(['id', 'name', 'mimeType', 'sha256'])('conflicting %s metadata is preserved and rejected', async field => {
  const store = new ResourceStore(directory), resource = await store.source(input), metadata = file(resource.id, 'json');
  const value = JSON.parse(await readFile(metadata, 'utf8')) as Record<string, string>; value[field] = 'conflicting';
  const corrupt = JSON.stringify(value); await writeFile(metadata, corrupt);
  await expect(new ResourceStore(directory).source(input)).rejects.toMatchObject({ code: 'resource_corrupt' });
  expect(await readFile(metadata, 'utf8')).toBe(corrupt); expect(await readFile(file(resource.id, 'bin'))).toEqual(bytes);
 });
 test('issued metadata without bytes and malformed metadata remain failures without repair', async () => {
  const resource = await new ResourceStore(directory).source(input), metadata = file(resource.id, 'json'), original = await readFile(metadata);
  await rm(file(resource.id, 'bin'));
  await expect(new ResourceStore(directory).source(input)).rejects.toMatchObject({ code: 'resource_corrupt' });
  expect(await readFile(metadata)).toEqual(original); await expect(readFile(file(resource.id, 'bin'))).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(metadata, '{');
  await expect(new ResourceStore(directory).source(input)).rejects.toThrow(); expect(await readFile(metadata, 'utf8')).toBe('{');
 });
});
