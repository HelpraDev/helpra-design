import { afterEach, describe, expect, test, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { treeMembers, membersDigest } from '../../src/publication/digests.js';
import { hashBytes } from '../../src/project/paths.js';

const mutation = vi.hoisted(() => {
 const value: { afterListing?: () => Promise<void> } = {};
 return value;
});
vi.mock('node:fs/promises', async importOriginal => {
 const actual = await importOriginal<typeof import('node:fs/promises')>();
 const { observeDirectoryListing } = await import('../fixtures/directory-listing.js');
 return { ...actual, opendir: observeDirectoryListing(actual.opendir, async (_directory, entry) => {
  if (entry.name !== 'member.txt' || !entry.isFile()) return;
  const change = mutation.afterListing;
  mutation.afterListing = undefined;
  await change?.();
 }) };
});

describe('full publication file audit', () => {
 const directories: string[] = [];
 async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-digest-'));
  directories.push(directory);
  const root = path.join(directory, 'store'); await mkdir(root);
  return { directory, root };
 }
 afterEach(async () => {
  mutation.afterListing = undefined;
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
 });

 test('hashes every ordinary member with stable paths, sizes and skip boundaries', async () => {
  const { root } = await fixture();
  await mkdir(path.join(root, 'nested')); await mkdir(path.join(root, 'excluded'));
  await writeFile(path.join(root, 'a.txt'), 'root');
  await writeFile(path.join(root, 'nested/юникод.txt'), 'nested');
  await symlink(path.join(root, 'absent'), path.join(root, 'excluded/link'));
  const expected = [{ path: 'a.txt', hash: hashBytes('root'), size: 4 }, { path: 'nested/юникод.txt', hash: hashBytes('nested'), size: 6 }];
  const actual = await treeMembers(root, '', new Set(['excluded']));
  expect(actual).toEqual(expected);
  expect(membersDigest(actual)).toBe(membersDigest([...expected].reverse()));
  expect(await treeMembers(root, 'a.txt')).toEqual([expected[0]]);
 });

 test.each(['file', 'directory'] as const)('rejects a listed ordinary file replaced by an outside %s symlink', async kind => {
  const { directory, root } = await fixture();
  const outside = path.join(directory, 'outside');
  if (kind === 'directory') await mkdir(outside); else await writeFile(outside, 'owned outside bytes');
  const filename = path.join(root, 'member.txt'); await writeFile(filename, 'before');
  mutation.afterListing = async () => { await rm(filename); await symlink(outside, filename); };
  await expect(treeMembers(root)).rejects.toMatchObject({ code: 'symlink_escape' });
 });

 test('rejects a listed ordinary file replaced by a directory before reading', async () => {
  const { root } = await fixture();
  const filename = path.join(root, 'member.txt'); await writeFile(filename, 'before');
  mutation.afterListing = async () => { await rm(filename); await mkdir(filename); };
  await expect(treeMembers(root)).rejects.toMatchObject({ code: 'forbidden_path' });
 });

 test('hashes actual opened bytes when a listed file changes size', async () => {
  const { root } = await fixture();
  const filename = path.join(root, 'member.txt'); await writeFile(filename, 'before');
  mutation.afterListing = async () => { await writeFile(filename, 'changed bytes'); };
  expect(await treeMembers(root)).toEqual([{ path: 'member.txt', hash: hashBytes('changed bytes'), size: 13 }]);
 });

 test.runIf(process.platform !== 'win32')('rejects a listed file replaced by a FIFO without waiting for a writer', async () => {
  const { root } = await fixture();
  await writeFile(path.join(root, 'member.txt'), 'before');
  // A blocking open occupies a worker indefinitely. Kill the owned child on
  // timeout so even the regressed implementation cannot hang this suite.
  const child = fileURLToPath(new URL('./publication-fifo-child.ts', import.meta.url));
  const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', child, root], { timeout: 8000, killSignal: 'SIGKILL' });
  const events: unknown[] = result.stdout.trim().split('\n').map(line => JSON.parse(line) as unknown);
  expect(events).toEqual([{ event: 'listed-file-replaced-with-fifo' }, { code: 'forbidden_path' }]);
 }, 12_000);
});
