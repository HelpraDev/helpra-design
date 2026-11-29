import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { cleanupSourceExports } from '../../src/source-export/cleanup.js';
import { SourceExportJobStore, sourceExportId } from '../../src/source-export/job-store.js';

// The durable export spool requires POSIX directory fsync and inode accounting.
test.runIf(process.platform !== 'win32')('cleanup preserves active packages and request identity while removing only expired owned files', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-cleanup-'));
 const store = new SourceExportJobStore(root);
 try {
  const input = { requestId: 'expired', workingCopyId: 'wc-one', contentRevision: `sha256:${'a'.repeat(64)}` };
  const created = await store.create(input), directory = store.directory(created.exportId);
  await writeFile(path.join(directory, 'package.zip'), 'zip');
  const info = await stat(path.join(directory, 'package.zip'));
  const ready = { ...created, phase: 'ready' as const, size: 3, sha256: `sha256:${'b'.repeat(64)}`, reviewSnapshotDigest: `sha256:${'c'.repeat(64)}`, expiresAt: new Date(Date.now() - 1).toISOString(), file: { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs } };
  await store.save(ready);
  await mkdir(path.join(directory, 'review-stage')); await writeFile(path.join(directory, 'review-stage', 'owned'), 'review');
  await writeFile(path.join(directory, 'unrelated'), 'preserve');
  await cleanupSourceExports(root, new Set([created.exportId]));
  expect(await readFile(path.join(directory, 'package.zip'), 'utf8')).toBe('zip');
  await cleanupSourceExports(root, new Set());
  expect((await store.read(created.exportId))?.phase).toBe('expired');
  await expect(readFile(path.join(directory, 'package.zip'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(path.join(directory, 'unrelated'), 'utf8')).toBe('preserve');
  expect((await store.create(input)).phase).toBe('expired');
 } finally { await rm(root, { recursive: true, force: true }); }
});

test.runIf(process.platform !== 'win32')('only one safe intent temporary is isolated; unknown files, symlinks and hardlinks are preserved', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-cleanup-unsafe-'));
 const store = new SourceExportJobStore(root), id = sourceExportId('unpublished'), directory = store.directory(id);
 const filename = `.job.json.${randomUUID()}.tmp`, target = path.join(root, 'foreign');
 try {
  await mkdir(directory, { mode: 0o700 }); await writeFile(target, 'unchanged', { mode: 0o600 });
  await symlink(target, path.join(directory, filename));
  await expect(cleanupSourceExports(root, new Set())).rejects.toMatchObject({ code: 'service_unavailable' });
  await unlink(path.join(directory, filename)); await link(target, path.join(directory, filename));
  await expect(cleanupSourceExports(root, new Set())).rejects.toMatchObject({ code: 'service_unavailable' });
  await unlink(path.join(directory, filename)); await writeFile(path.join(directory, filename), 'partial', { mode: 0o600 });
  await writeFile(path.join(directory, 'unknown'), 'keep', { mode: 0o600 });
  await expect(cleanupSourceExports(root, new Set())).rejects.toMatchObject({ code: 'service_unavailable' });
  await cleanupSourceExports(root, new Set([id]));
  expect(await readFile(path.join(directory, 'unknown'), 'utf8')).toBe('keep');
  expect(await readFile(target, 'utf8')).toBe('unchanged');
 } finally { await rm(root, { recursive: true, force: true }); }
});

test.runIf(process.platform !== 'win32')('an empty interrupted job is preserved without blocking other cleanup, but corrupt evidence still fails closed', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-cleanup-empty-'));
 const store = new SourceExportJobStore(root);
 const empty = sourceExportId('interrupted-before-intent'), corrupt = sourceExportId('corrupt-intent');
 try {
  await mkdir(store.directory(empty), { mode: 0o700 });
  const ready = await store.create({ requestId: 'another-job', workingCopyId: 'wc-one', contentRevision: `sha256:${'a'.repeat(64)}` });
  await store.save({ ...ready, phase: 'expired' });
  await cleanupSourceExports(root, new Set());
  expect((await stat(store.directory(empty))).isDirectory()).toBe(true);
  await expect(store.read(empty)).rejects.toMatchObject({ code: 'service_unavailable' });
  await mkdir(store.directory(corrupt), { mode: 0o700 });
  await writeFile(path.join(store.directory(corrupt), 'job.json'), '{', { mode: 0o600 });
  await expect(cleanupSourceExports(root, new Set())).rejects.toMatchObject({ code: 'service_unavailable' });
  expect(await readFile(path.join(store.directory(corrupt), 'job.json'), 'utf8')).toBe('{');
 } finally { await rm(root, { recursive: true, force: true }); }
});
