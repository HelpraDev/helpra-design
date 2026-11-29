import { mkdir, open, rename, rm, lstat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { prepareSourceExportSchema } from '../contracts/source-export.schemas.js';
import type { PrepareSourceExportInput } from '../contracts/source-export.types.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { ReviewService } from '../contracts/review.js';
import { isMissing } from '../project/paths.js';
import { InFlightTasks } from '../service/lifecycle.js';
import { WorkBudget } from '../service/work-budget.js';
import { writeSourceArchive } from './archive.js';
import type { ExportWriteBudget } from './capacity.js';
import { createSourceCheckpoint, type SourceCheckpoint } from './checkpoint.js';
import { SourceExportJobStore, sourceExportId, type SourceExportFailure, type SourceExportJob } from './job-store.js';
import { sourceArchiveSize, sourceManifest } from './manifest.js';
import { readExportMember } from './member-reader.js';
import { ExportReservation, validateSpool, type ExportSpaceConfig } from './space.js';
import { cleanupSourceExports } from './cleanup.js';
import { acquireExportLease } from './lease.js';
import { checkSnapshotSpace } from './snapshot-space.js';

const prepareDurationMs = 600000, packageDurationMs = 1800000;
const identity = (job: SourceExportJob) => ({ schemaVersion: 1 as const, requestId: job.requestId, exportId: job.exportId, workingCopyId: job.workingCopyId, contentRevision: job.contentRevision, createdAt: job.createdAt });
function failure(error: unknown): SourceExportFailure {
 if (error instanceof DesignError) {
  switch (error.code) {
   case 'snapshot_unavailable': case 'export_too_large': case 'export_storage_busy': case 'export_corrupt': return error.code;
  }
 }
 if (typeof error === 'object' && error !== null && 'code' in error && ['ENOSPC', 'EDQUOT'].includes(String(error.code))) return 'export_storage_busy';
 return 'service_unavailable';
}

/** Durable one-at-a-time source preparation; background work remains in the service drain. */
export class SourceExportManager {
 private readonly store: SourceExportJobStore;
 private readonly tasks = new InFlightTasks();
 private active?: string;
 private starting = false;
 private closing = false;
 constructor(private readonly config: ExportSpaceConfig, private readonly workspace: WorkspaceService, private readonly review: Pick<ReviewService, 'acquireMutationLease'>, private readonly workBudget: WorkBudget, private readonly excludedRoots: readonly string[] = [], private readonly activeDownloads: () => ReadonlySet<string> = () => new Set()) {
  this.store = new SourceExportJobStore(config.directory);
 }
 async prepare(raw: PrepareSourceExportInput): Promise<SourceExportJob> {
  if (this.closing) throw new DesignError('service_unavailable', 'Export service is stopping');
  if (this.starting) throw new DesignError('export_busy', 'Another export request is starting');
  this.starting = true;
  try {
   const input = prepareSourceExportSchema.parse(raw), id = sourceExportId(input.requestId);
   const projects = await this.workspace.listWorkingCopies();
   if (!projects.some(project => project.workingCopyId === input.workingCopyId)) throw new DesignError('project_not_registered', 'Working copy is unavailable');
   await validateSpool(this.config, [...this.excludedRoots, ...projects.map(project => project.rootPath)]);
   const old = await this.store.read(id);
   if (old && (old.requestId !== input.requestId || old.workingCopyId !== input.workingCopyId || old.contentRevision !== input.contentRevision)) throw new DesignError('operation_conflict', 'Export requestId was already used with different input');
   if (old?.phase === 'expired' || old?.phase === 'ready' && Date.now() >= Date.parse(old.expiresAt)) throw new DesignError('export_expired', 'Export has expired');
   if (old?.phase === 'ready') { await this.assertReady(old); return old; }
   if (old && (old.phase === 'failed' || this.active === id)) return old;
   if (this.active) { if (old) return old; throw new DesignError('export_busy', 'Another source export is preparing'); }
   let release: (() => Promise<void>) | undefined;
   try { release = await acquireExportLease(this.config.directory); }
   catch (error) { if (old && error instanceof DesignError && error.code === 'export_busy') return old; throw error; }
   try {
    if (!old) {
     const held = this.activeDownloads();
     await cleanupSourceExports(this.config.directory, held);
     // Account for the job directory, initial metadata and checkpoint staging directory.
     await ExportReservation.begin(this.config, 16384, 4);
    }
    const job = await this.store.create(input);
    if (job.phase === 'intent' && old) return await this.interrupted(job);
    if (job.phase === 'intent' || job.phase === 'checkpoint') { this.start(job, release); release = undefined; }
    return job;
   } finally { await release?.(); }
  } finally { this.starting = false; }
 }
 async get(workingCopyId: string, exportId: string): Promise<SourceExportJob> {
  await this.validateCurrentSpool();
  const job = await this.store.read(exportId);
  if (!job || job.workingCopyId !== workingCopyId) throw new DesignError('export_not_found', 'Export was not found');
  if (job.phase === 'expired' || job.phase === 'ready' && Date.now() >= Date.parse(job.expiresAt)) throw new DesignError('export_expired', 'Export has expired');
  if (job.phase === 'ready') await this.assertReady(job);
  if ((job.phase === 'intent' || job.phase === 'checkpoint') && !this.active && !this.starting && !this.closing) {
   let release: (() => Promise<void>) | undefined;
   try { release = await acquireExportLease(this.config.directory); }
   catch (error) { if (error instanceof DesignError && error.code === 'export_busy') return job; throw error; }
   try {
    const current = await this.store.read(exportId);
    if (!current || current.workingCopyId !== workingCopyId) throw new DesignError('service_unavailable', 'Export job state is unavailable');
    if (current.phase === 'ready') await this.assertReady(current);
    if (current.phase === 'intent') return await this.interrupted(current);
    if (current.phase === 'checkpoint') { this.start(current, release); release = undefined; }
    return current;
   } finally { await release?.(); }
  }
  return job;
 }
 private async assertReady(job: Extract<SourceExportJob, { phase: 'ready' }>): Promise<void> {
  try {
   const info = await lstat(path.join(await this.store.validateDirectory(job.exportId), 'package.zip'));
   if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size !== job.size || info.dev !== job.file.dev || info.ino !== job.file.ino || info.mtimeMs !== job.file.mtimeMs || info.ctimeMs !== job.file.ctimeMs) throw new Error('changed');
  } catch { throw new DesignError('export_corrupt', 'Export bytes are unavailable'); }
 }
 async readForDownload(exportId: string): Promise<{ kind: 'source'; filename: string; size: number; sha256: string; expiresAt: string; name: string; mimeType: string; file: { dev: number; ino: number; mtimeMs: number; ctimeMs: number } }> {
  await this.validateCurrentSpool();
  const job = await this.store.read(exportId);
  if (!job || job.phase !== 'ready' || Date.now() >= Date.parse(job.expiresAt)) throw new DesignError('export_not_found', 'Export is unavailable');
  return { kind: 'source', filename: path.join(this.store.directory(exportId), 'package.zip'), size: job.size, sha256: job.sha256, expiresAt: job.expiresAt, name: 'project-source.zip', mimeType: 'application/zip', file: job.file };
 }
 private async validateCurrentSpool(): Promise<void> {
  const projects = await this.workspace.listWorkingCopies();
  await validateSpool(this.config, [...this.excludedRoots, ...projects.map(project => project.rootPath)]);
 }
 private async interrupted(job: SourceExportJob): Promise<SourceExportJob> {
  const failed: SourceExportJob = { ...identity(job), phase: 'failed', errorCode: 'checkpoint_interrupted' };
  await this.store.save(failed); return failed;
 }
 private start(job: SourceExportJob, release: () => Promise<void>): void {
  this.active = job.exportId;
  const work = this.tasks.track(async () => {
   try { await this.workBudget.run(() => this.run(job), Date.parse(job.createdAt) + prepareDurationMs); }
   catch (error) { await this.store.save({ ...identity(job), phase: 'failed', errorCode: failure(error) }); }
   finally { await release(); }
  });
  void work.finally(() => { if (this.active === job.exportId) this.active = undefined; }).catch(() => {});
 }
 private async run(initial: SourceExportJob): Promise<void> {
  let job = initial, checkpoint: SourceCheckpoint, reservation: ExportReservation | undefined;
  const deadline = Date.parse(job.createdAt) + prepareDurationMs;
  const checkDeadline = (): void => { if (Date.now() >= deadline) throw new DesignError('service_unavailable', 'Export preparation timed out'); };
  checkDeadline();
  const selected = (): ExportReservation => { if (!reservation) throw new DesignError('export_storage_busy', 'Export has no storage reservation'); return reservation; };
  const budget: ExportWriteBudget = {
   beforeWrite: async bytes => { checkDeadline(); await selected().beforeWrite(bytes); },
   wrote: bytes => selected().wrote(bytes),
   createInode: async kind => { checkDeadline(); await selected().createInode(kind); },
   finishFile: size => selected().finishFile(size),
  };
  const directory = await this.store.validateDirectory(job.exportId), stage = path.join(directory, 'review-stage');
  for (const name of ['package.part', 'package.zip']) {
   const target = path.join(directory, name);
   try { const info = await lstat(target); if (!info.isFile() || info.nlink !== 1) throw new DesignError('export_corrupt', 'Uncommitted archive is unsafe'); await rm(target); }
   catch (error) { if (!isMissing(error)) throw error; }
  }
  if (job.phase === 'intent') {
   await mkdir(stage, { mode: 0o700 });
   checkpoint = await createSourceCheckpoint(this.workspace, this.review, job, stage, async (history, reviewFiles) => {
    checkDeadline();
    const count = history.length + reviewFiles.length;
    const contentBytes = history.reduce((sum, file) => sum + file.size, 0) + reviewFiles.reduce((sum, file) => sum + file.size, 0);
    const nameBytes = history.reduce((sum, file) => sum + Buffer.byteLength(file.path), 0) + reviewFiles.reduce((sum, file) => sum + Buffer.byteLength(`project/${file.relative}`), 0);
    // Account for ZIP headers, JSON escaping, checkpoint metadata and review staging.
    const metadataBound = 65536 + count * 512 + nameBytes * 6;
    const reviewBytes = reviewFiles.reduce((sum, file) => sum + file.size, 0);
    const directories = new Set(reviewFiles.flatMap(file => { const result: string[] = []; let current = path.posix.dirname(file.relative); while (current !== '.') { result.push(current); current = path.posix.dirname(current); } return result; }));
    const blockSize = (await statfs(this.config.directory)).bsize;
    reservation = await ExportReservation.begin(this.config, contentBytes + reviewBytes + metadataBound + (reviewFiles.length + directories.size + 8) * blockSize, reviewFiles.length + directories.size + 8);
   }, budget, async value => {
    checkDeadline();
    const size = Buffer.byteLength(`${JSON.stringify(value)}\n`);
    await budget.createInode('file'); await budget.beforeWrite(size);
    job = await this.store.saveCheckpoint(job, value);
    budget.wrote(size); budget.finishFile(size);
   }, checkDeadline, root => checkSnapshotSpace(root, job.workingCopyId, job.contentRevision, this.workspace, this.config, checkDeadline));
  } else if (job.phase === 'checkpoint') {
   checkpoint = await this.store.readCheckpoint(job);
   const archive = sourceArchiveSize(checkpoint.members, sourceManifest(checkpoint).length);
   reservation = await ExportReservation.begin(this.config, archive + 65536, 4);
  } else throw new DesignError('service_unavailable', 'Export job cannot be resumed');
  checkDeadline();
  const manifest = sourceManifest(checkpoint), expectedSize = sourceArchiveSize(checkpoint.members, manifest.length);
  const registered = (await this.workspace.listWorkingCopies()).find(item => item.workingCopyId === job.workingCopyId && item.projectId === checkpoint.projectId);
  if (!registered) throw new DesignError('snapshot_unavailable', 'Pinned project is unavailable');
  await budget.createInode('file');
  const part = path.join(directory, 'package.part'), output = await open(part, 'wx', 0o600);
  let receipt;
  try {
   receipt = await writeSourceArchive(output, checkpoint.members.map(member => ({ ...member, read: () => readExportMember(member.source === 'project' ? registered.rootPath : stage, member.relative, member.size) })), manifest, budget);
   if (process.platform !== 'win32') await output.chmod(0o400);
   await output.sync();
  } finally { await output.close(); }
  if (receipt.size !== expectedSize) throw new DesignError('export_corrupt', 'Archive size differs from checkpoint');
  checkDeadline();
  const final = path.join(directory, 'package.zip'); await rename(part, final);
  const folder = await open(directory, 'r'); try { await folder.sync(); } finally { await folder.close(); }
  const info = await lstat(final);
  await this.store.save({ ...identity(job), phase: 'ready', ...receipt, reviewSnapshotDigest: checkpoint.reviewSnapshotDigest, expiresAt: new Date(Date.now() + packageDurationMs).toISOString(), file: { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs } });
 }
 async drain(): Promise<void> { this.closing = true; await this.tasks.drain(); }
}
