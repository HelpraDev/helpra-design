import { execFile } from 'node:child_process';
import { link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { readExportMember } from '../../src/source-export/member-reader.js';

test('reads only ordinary single-link project members', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-member-'));
 try {
  await writeFile(path.join(root, 'ordinary'), 'owned');
  const chunks: Uint8Array[] = [];
  for await (const chunk of readExportMember(root, 'ordinary', 5)) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString()).toBe('owned');
  await link(path.join(root, 'ordinary'), path.join(root, 'hardlink'));
  await expect(async () => { for await (const item of readExportMember(root, 'hardlink', 5)) expect(item).toBeDefined(); }).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  await symlink('ordinary', path.join(root, 'symlink'));
  await expect(async () => { for await (const item of readExportMember(root, 'symlink', 5)) expect(item).toBeDefined(); }).rejects.toMatchObject({ code: 'forbidden_path' });
 } finally { await rm(root, { recursive: true, force: true }); }
}, 5000);

test.runIf(process.platform !== 'win32')('promptly rejects a FIFO', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-fifo-'));
 try {
  await promisify(execFile)('mkfifo', [path.join(root, 'fifo')], { timeout: 2000 });
  const started = performance.now();
  await expect(async () => { for await (const item of readExportMember(root, 'fifo', 0)) expect(item).toBeDefined(); }).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  expect(performance.now() - started).toBeLessThan(1000);
 } finally { await rm(root, { recursive: true, force: true }); }
}, 5000);
