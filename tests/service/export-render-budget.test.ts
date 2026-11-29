import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { serverFixture } from './server-harness.js';
import { createService } from '../../src/service/index.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { acquireExportLease } from '../../src/source-export/lease.js';
import { SourceExportJobStore } from '../../src/source-export/job-store.js';

// The durable export spool requires POSIX directory fsync and inode accounting.
test.runIf(process.platform !== 'win32')('coalesced renders wait behind the actual source export lease and service close drains both on one budget', async () => {
 const fixture = await serverFixture(), spool = path.join(fixture.directory, 'source-spool');
 await mkdir(spool, { mode: 0o700 });
 fixture.server.sourceExport = { directory: spool, quotaBytes: 200 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 };
 const service = await createService(fixture);
 let resumeExport = () => {};
 const checkpointGate = new Promise<void>(resolve => { resumeExport = resolve; });
 let checkpointEntered = false;
 try {
  const copy = (await service.workspace.listWorkingCopies()).find(entry => entry.projectId === fixture.business.projectId);
  if (!copy) throw new Error('Business fixture unavailable');
  const ensureSnapshot = service.workspace.ensureSnapshot.bind(service.workspace);
  vi.spyOn(service.workspace, 'ensureSnapshot').mockImplementation(async (...args) => {
   checkpointEntered = true;
   await checkpointGate;
   return ensureSnapshot(...args);
  });
  const openSnapshot = vi.spyOn(service.workspace, 'openSnapshot');
  const run = vi.spyOn(WorkBudget.prototype, 'run');
  const actor = { kind: 'human' as const, trustedLocal: false };
  const request = { workingCopyId: copy.workingCopyId, contentRevision: fixture.business.contentRevision, requestId: 'shared-render-export' };
  const prepared = await service.operations.execute('design_prepare_source_export', request, actor);
  if (!prepared.ok || prepared.data.state !== 'preparing') throw new Error('Export did not enter preparation');
  const exportId = prepared.data.exportId;
  await vi.waitFor(() => expect(checkpointEntered).toBe(true));
  const renders = Array.from({ length: 3 }, () => service.operations.execute('design_render', {
   workingCopyId: copy.workingCopyId, contentRevision: fixture.business.contentRevision, artboardId: 'artboard-landing-desktop',
  }, actor));
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(new Set(run.mock.contexts).size).toBe(1);
  expect(openSnapshot).not.toHaveBeenCalled();
  expect(await service.operations.execute('design_prepare_source_export', { ...request, requestId: 'another-export' }, actor)).toMatchObject({ ok: false, error: { code: 'export_busy' } });
  let unexpectedLease: (() => Promise<void>) | undefined, leaseFailure: unknown;
  try { unexpectedLease = await acquireExportLease(spool); } catch (error) { leaseFailure = error; }
  finally { await unexpectedLease?.(); }
  expect(leaseFailure).toMatchObject({ code: 'export_busy' });
  let closed = false;
  const closing = service.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(closed).toBe(false);
  resumeExport();
  const results = await Promise.all(renders);
  expect(results.every(result => result.ok && result.data.status === 'ready')).toBe(true);
  expect(openSnapshot).toHaveBeenCalledOnce();
  await closing;
  expect((await new SourceExportJobStore(spool).read(exportId))?.phase).toBe('ready');
  const release = await acquireExportLease(spool); await release();
 } finally {
  resumeExport(); await service.close(); vi.restoreAllMocks();
  await rm(fixture.directory, { recursive: true, force: true });
 }
}, 30000);
