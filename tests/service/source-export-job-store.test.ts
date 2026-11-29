import * as fs from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { SourceExportJobStore, sourceExportId } from '../../src/source-export/job-store.js';
import type { SourceCheckpoint } from '../../src/source-export/checkpoint.js';

vi.mock('node:fs/promises', { spy: true });

// The durable export spool requires POSIX directory fsync and inode accounting.
test.runIf(process.platform !== 'win32')('request identity and checkpoint survive a store restart and refuse conflicting or corrupt records', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-job-'));
 const request = { requestId: 'job-one', workingCopyId: 'wc-one', contentRevision: `sha256:${'a'.repeat(64)}` };
 const checkpoint: SourceCheckpoint = { schemaVersion: 1, workingCopyId: request.workingCopyId, projectId: 'project-one', contentRevision: request.contentRevision, reviewSnapshotDigest: `sha256:${'b'.repeat(64)}`, threadVersions: [], historyRevisions: [request.contentRevision], members: [{ path: 'project/a.txt', source: 'project', relative: `.system/history/${'a'.repeat(64)}/files/a.txt`, size: 1, sha256: `sha256:${'c'.repeat(64)}` }] };
 try {
  const store = new SourceExportJobStore(root), initial = await store.create(request);
  expect(initial.phase).toBe('intent');
  const saved = await store.saveCheckpoint(initial, checkpoint);
  const restarted = new SourceExportJobStore(root);
  expect(await restarted.create(request)).toEqual(saved);
  expect(await restarted.readCheckpoint(saved)).toEqual(checkpoint);
  await expect(restarted.create({ ...request, contentRevision: `sha256:${'d'.repeat(64)}` })).rejects.toMatchObject({ code: 'operation_conflict' });
  const filename = path.join(root, saved.exportId, 'checkpoint.json'), original = await readFile(filename);
  await writeFile(filename, Buffer.from(original.toString().replace('project-one', 'project-two')));
  await expect(restarted.readCheckpoint(saved)).rejects.toMatchObject({ code: 'service_unavailable' });
  expect((await restarted.read(saved.exportId))?.phase).toBe('checkpoint');
  const missingId = sourceExportId('incomplete');
  await mkdir(path.join(root, missingId), { mode: 0o700 });
  await expect(restarted.create({ ...request, requestId: 'incomplete' })).rejects.toMatchObject({ code: 'service_unavailable' });
  const linkId = sourceExportId('symlink');
  await symlink(saved.exportId, path.join(root, linkId));
  await expect(restarted.read(linkId)).rejects.toMatchObject({ code: 'service_unavailable' });
 } finally { await rm(root, { recursive: true, force: true }); }
});

test.runIf(process.platform !== 'win32')('can read job state while a writer atomically replaces it', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-job-race-'));
 const store = new SourceExportJobStore(root);
 const { open } = await vi.importActual<typeof fs>('node:fs/promises');
 try {
  const initial = await store.create({ requestId: 'job-race', workingCopyId: 'wc-one', contentRevision: `sha256:${'a'.repeat(64)}` });
  const next = { ...initial, phase: 'failed', errorCode: 'checkpoint_interrupted' } as const;
  const filename = path.join(root, initial.exportId, 'job.json');
  const mock = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
   const handle = await open(...args);
   if (args[0] === filename) {
    mock.mockRestore();
    try { await store.save(next); } catch (error) { await handle.close(); throw error; }
   }
   return handle;
  });
  try { expect(await store.read(initial.exportId)).toEqual(next); }
  finally { mock.mockRestore(); }
 } finally { await rm(root, { recursive: true, force: true }); }
});
