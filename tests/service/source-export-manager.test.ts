import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { ReviewStore } from '../../src/review/storage.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { SourceExportManager } from '../../src/source-export/manager.js';
import { SourceExportJobStore, sourceExportId } from '../../src/source-export/job-store.js';
import { createSourceCheckpoint } from '../../src/source-export/checkpoint.js';
import { acquireSourceLock } from '../../src/project/locks.js';
import { acquireExportLease } from '../../src/source-export/lease.js';
import { validateSpool, type ExportSpaceConfig } from '../../src/source-export/space.js';
import { unlimitedExportBudget } from './source-export-fixture.js';

// The durable export spool requires POSIX directory fsync and inode accounting.
test.runIf(process.platform !== 'win32')('prepares a durable source job, replays it and resumes only an existing checkpoint', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-manager-'));
 const projectRoot = path.join(root, 'project'), spool = path.join(root, 'spool'), stateDir = path.join(root, 'state');
 await createDemoProject(projectRoot); await mkdir(spool, { mode: 0o700 });
 const workspace = await createWorkspaceService({ stateDir, watch: false });
 const config: ExportSpaceConfig = { directory: spool, quotaBytes: 200 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 };
 const review = new ReviewStore(workspace), lease = { acquireMutationLease: (id: string) => review.acquire(id, 'review-mutations') };
 const manager = new SourceExportManager(config, workspace, lease, new WorkBudget());
 const wait = async (id: string, workingCopyId: string) => {
  for (let attempt = 0; attempt < 300; attempt++) {
   const job = await manager.get(workingCopyId, id);
   if (job.phase === 'ready' || job.phase === 'failed') return job;
   await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Owned export fixture timed out');
 };
 try {
  await validateSpool(config, [projectRoot, stateDir]);
  const project = await workspace.openProject({ rootPath: projectRoot });
  const input = { requestId: 'owned-first', workingCopyId: project.workingCopyId, contentRevision: project.contentRevision };
  const queued = await manager.prepare(input);
  expect(queued.phase).toBe('intent');
  const result = await wait(queued.exportId, input.workingCopyId);
  if (result.phase !== 'ready') throw new Error(`Fixture failed: ${result.phase}${result.phase === 'failed' ? `/${result.errorCode}` : ''}`);
  expect((await stat(path.join(spool, result.exportId, 'package.zip'))).size).toBe(result.size);
  expect(await manager.prepare(input)).toEqual(result);
  const savedSpool = path.join(root, 'saved-spool');
  await rename(spool, savedSpool); await symlink(savedSpool, spool);
  try {
   await expect(manager.get(input.workingCopyId, result.exportId)).rejects.toMatchObject({ code: 'export_storage_busy' });
   await expect(manager.readForDownload(result.exportId)).rejects.toMatchObject({ code: 'export_storage_busy' });
  } finally { await unlink(spool); await rename(savedSpool, spool); }
  await expect(manager.prepare({ ...input, contentRevision: `sha256:${'d'.repeat(64)}` })).rejects.toMatchObject({ code: 'operation_conflict' });
  const store = new SourceExportJobStore(spool);
  const interrupted = await store.create({ ...input, requestId: 'owned-interrupted' });
  expect((await manager.get(input.workingCopyId, interrupted.exportId)).phase).toBe('failed');
  const resumed = await store.create({ ...input, requestId: 'owned-checkpoint' });
  const stage = path.join(spool, resumed.exportId, 'review-stage'); await mkdir(stage);
  await createSourceCheckpoint(workspace, lease, input, stage, async () => {}, unlimitedExportBudget, async checkpoint => { await store.saveCheckpoint(resumed, checkpoint); });
  expect((await manager.get(input.workingCopyId, resumed.exportId)).phase).toBe('checkpoint');
  expect((await wait(resumed.exportId, input.workingCopyId)).phase).toBe('ready');
 } finally { await manager.drain(); await workspace.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);

test.runIf(process.platform !== 'win32')('a process killed after its durable checkpoint resumes the same export', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-manager-crash-'));
 const projectRoot = path.join(root, 'project'), spool = path.join(root, 'spool'), stateDir = path.join(root, 'state');
 await createDemoProject(projectRoot); await mkdir(spool, { mode: 0o700 });
 const initial = await createWorkspaceService({ stateDir, watch: false });
 const project = await initial.openProject({ rootPath: projectRoot }); await initial.close();
 let workspace: Awaited<ReturnType<typeof createWorkspaceService>> | undefined;
 let manager: SourceExportManager | undefined;
 try {
  const child = spawn(process.execPath, ['--import', 'tsx', 'tests/service/source-export-crash-child.ts', stateDir, spool, project.workingCopyId, project.contentRevision], { stdio: 'ignore' });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 20000);
  const termination = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
   child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal }));
  }).finally(() => clearTimeout(timer));
  expect(timedOut).toBe(false); expect(termination.signal).toBe('SIGKILL');
  const input = { requestId: 'crash-owned', workingCopyId: project.workingCopyId, contentRevision: project.contentRevision };
  const store = new SourceExportJobStore(spool), saved = await store.create(input);
  expect(saved.phase).toBe('checkpoint');
  workspace = await createWorkspaceService({ stateDir, watch: false });
  const review = new ReviewStore(workspace);
  manager = new SourceExportManager({ directory: spool, quotaBytes: 200 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 }, workspace, { acquireMutationLease: id => review.acquire(id, 'review-mutations') }, new WorkBudget());
  let job = await manager.get(input.workingCopyId, saved.exportId);
  for (let attempt = 0; attempt < 500 && job.phase === 'checkpoint'; attempt++) {
   await new Promise(resolve => setTimeout(resolve, 20));
   job = await manager.get(input.workingCopyId, saved.exportId);
  }
  expect(job.phase).toBe('ready');
  expect(await manager.prepare(input)).toEqual(job);
  const release = await acquireSourceLock(projectRoot); await release();
 } finally { await manager?.drain(); await workspace?.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);

test.runIf(process.platform !== 'win32').each(['before-intent', 'during-intent'])('a crash at %s preserves its ID and does not block another request', async crashPoint => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-manager-empty-'));
 const projectRoot = path.join(root, 'project'), spool = path.join(root, 'spool'), stateDir = path.join(root, 'state');
 await createDemoProject(projectRoot); await mkdir(spool, { mode: 0o700 });
 const initial = await createWorkspaceService({ stateDir, watch: false });
 const project = await initial.openProject({ rootPath: projectRoot }); await initial.close();
 let workspace: Awaited<ReturnType<typeof createWorkspaceService>> | undefined;
 let manager: SourceExportManager | undefined;
 try {
  const child = spawn(process.execPath, ['--import', 'tsx', 'tests/service/source-export-crash-child.ts', stateDir, spool, project.workingCopyId, project.contentRevision, crashPoint], { stdio: 'ignore' });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 20000);
  const termination = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
   child.once('error', reject); child.once('exit', (_code, signal) => resolve(signal));
  }).finally(() => clearTimeout(timer));
  expect(timedOut).toBe(false); expect(termination).toBe('SIGKILL');
  const store = new SourceExportJobStore(spool), interrupted = sourceExportId('crash-owned');
  const evidence = await readdir(store.directory(interrupted));
  if (crashPoint === 'before-intent') expect(evidence).toEqual([]);
  else expect(evidence).toEqual([expect.stringMatching(/^\.job\.json\..*\.tmp$/)]);
  const temporary = evidence[0];
  const bytes = temporary ? await readFile(path.join(store.directory(interrupted), temporary)) : undefined;
  if (bytes) expect(JSON.parse(bytes.toString('utf8'))).toMatchObject({ phase: 'intent', requestId: 'crash-owned' });
  await expect(store.read(interrupted)).rejects.toMatchObject({ code: 'service_unavailable' });
  workspace = await createWorkspaceService({ stateDir, watch: false });
  const review = new ReviewStore(workspace);
  manager = new SourceExportManager({ directory: spool, quotaBytes: 200 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 }, workspace, { acquireMutationLease: id => review.acquire(id, 'review-mutations') }, new WorkBudget());
  await expect(manager.prepare({ requestId: 'crash-owned', workingCopyId: project.workingCopyId, contentRevision: project.contentRevision })).rejects.toMatchObject({ code: 'service_unavailable' });
  const input = { requestId: 'after-empty', workingCopyId: project.workingCopyId, contentRevision: project.contentRevision };
  const release = await acquireExportLease(spool);
  try { await expect(manager.prepare(input)).rejects.toMatchObject({ code: 'export_busy' }); } finally { await release(); }
  let job = await manager.prepare(input);
  for (let attempt = 0; attempt < 500 && (job.phase === 'intent' || job.phase === 'checkpoint'); attempt++) {
   await new Promise(resolve => setTimeout(resolve, 20));
   job = await manager.get(input.workingCopyId, job.exportId);
  }
  expect(job.phase).toBe('ready');
  expect(await readdir(store.directory(interrupted))).toEqual(evidence);
  if (temporary) expect(await readFile(path.join(store.directory(interrupted), temporary))).toEqual(bytes);
 } finally { await manager?.drain(); await workspace?.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);
