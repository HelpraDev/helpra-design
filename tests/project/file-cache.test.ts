import { mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { FileCache } from '../../src/project/file-cache.js';
import { readProjectFile } from '../../src/project/paths.js';

test('memoized ordinary-file reads recheck the inode, changes with retained mtime, and symlinks', async () => {
 const root = await mkdtemp(join(tmpdir(), 'helpra-file-cache-'));
 const file = join(root, 'entry.json'), alternate = join(root, 'alternate.json');
 const mtime = new Date('2025-07-01T00:00:00Z');
 const cache = new FileCache();
 const read = vi.fn((bytes: Buffer) => ({ text: bytes.toString() }));
 const memo = { cache, key: {} };
 try {
  await writeFile(file, 'before');
  await utimes(file, mtime, mtime);
  await setTimeout(240);
  const first = await readProjectFile(root, 'entry.json', { memo }, read);
  first.text = 'caller mutation';
  expect(await readProjectFile(root, 'entry.json', { memo }, read)).toEqual({ text: 'before' });
  expect(read).toHaveBeenCalledOnce();

  await writeFile(file, 'edited');
  await utimes(file, mtime, mtime);
  expect(await readProjectFile(root, 'entry.json', { memo }, read)).toEqual({ text: 'edited' });
  expect(read).toHaveBeenCalledTimes(2);

  await writeFile(alternate, await readFile(file));
  await unlink(file);
  await symlink(alternate, file);
  await expect(readProjectFile(root, 'entry.json', { memo }, read)).rejects.toMatchObject({ code: 'forbidden_path' });
  expect(read).toHaveBeenCalledTimes(2);
 } finally { cache.close(); await rm(root, { recursive: true, force: true }); }
});
