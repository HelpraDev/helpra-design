import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { ExportReservation, validateSpool, type ExportSpaceConfig } from '../../src/source-export/space.js';

test('spool admission checks ownership, isolation, quota and fresh filesystem capacity', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-space-'));
 const directory = path.join(root, 'spool'), state = path.join(root, 'service');
 await mkdir(directory, { mode: 0o700 }); await mkdir(state);
 const config: ExportSpaceConfig = { directory, quotaBytes: 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 };
 try {
  expect(await validateSpool(config, [state])).toBe(directory);
  await expect(validateSpool(config, [root])).rejects.toMatchObject({ code: 'export_storage_busy' });
  await symlink(directory, path.join(root, 'link'));
  await expect(validateSpool({ ...config, directory: path.join(root, 'link') }, [state])).rejects.toMatchObject({ code: 'export_storage_busy' });
  if (process.platform === "win32") {
   // Windows statfs supplies no free-inode count. Spool admission fails closed.
   await expect(ExportReservation.begin(config, 8192, 2)).rejects.toMatchObject({ code: "export_storage_busy" });
   return;
  }
  const reservation = await ExportReservation.begin(config, 8192, 2);
  await writeFile(path.join(directory, 'owned'), 'example');
  reservation.consume(reservation.blockSize, 1);
  await expect(reservation.check()).resolves.toBeUndefined();
  expect(() => reservation.consume(8192, 0)).toThrowError(expect.objectContaining({ code: 'export_storage_busy' }));
  await expect(ExportReservation.begin({ ...config, quotaBytes: 1 }, 4096, 1)).rejects.toMatchObject({ code: 'export_storage_busy' });
 } finally { await rm(root, { recursive: true, force: true }); }
});


test('spool admission works on a platform that provides no POSIX user ID', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-spool-no-uid-'));
 const original = Object.getOwnPropertyDescriptor(process, 'getuid');
 const directory = path.join(root, 'spool');
 try {
  await mkdir(directory, { mode: 0o755 });
  const config: ExportSpaceConfig = { directory, quotaBytes: 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 };
  Object.defineProperty(process, 'getuid', { configurable: true, value: undefined });
  await expect(validateSpool(config, [])).resolves.toBe(directory);
  await expect(validateSpool(config, [root])).rejects.toMatchObject({ code: 'export_storage_busy' });
 } finally {
  if (original) Object.defineProperty(process, 'getuid', original);
  else Reflect.deleteProperty(process, 'getuid');
  await rm(root, { recursive: true, force: true });
 }
});
