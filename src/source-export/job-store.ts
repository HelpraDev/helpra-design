import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError, hashSchema, idSchema, relativePathSchema, revisionSchema } from '../contracts/common.js';
import { prepareSourceExportSchema, sourceExportIdSchema } from '../contracts/source-export.schemas.js';
import type { PrepareSourceExportInput } from '../contracts/source-export.types.js';
import { isMissing } from '../project/paths.js';
import { historyPrefix } from '../project/revisions.js';
import type { SourceCheckpoint } from './checkpoint.js';

const identity = { schemaVersion: z.literal(1), requestId: prepareSourceExportSchema.shape.requestId, exportId: sourceExportIdSchema, workingCopyId: idSchema, contentRevision: revisionSchema, createdAt: z.iso.datetime() };
const failureCode = z.enum(['checkpoint_interrupted', 'snapshot_unavailable', 'export_too_large', 'export_storage_busy', 'export_corrupt', 'service_unavailable']);
const jobSchema = z.discriminatedUnion('phase', [
 z.strictObject({ ...identity, phase: z.literal('intent') }),
 z.strictObject({ ...identity, phase: z.literal('checkpoint'), checkpointSha256: hashSchema }),
 z.strictObject({ ...identity, phase: z.literal('ready'), size: z.number().int().min(0).max(384 * 1024 * 1024), sha256: hashSchema, reviewSnapshotDigest: hashSchema, expiresAt: z.iso.datetime(), file: z.strictObject({ dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative(), mtimeMs: z.number().nonnegative(), ctimeMs: z.number().nonnegative() }) }),
 z.strictObject({ ...identity, phase: z.literal('failed'), errorCode: failureCode }),
 z.strictObject({ ...identity, phase: z.literal('expired') }),
]);
export type SourceExportJob = z.infer<typeof jobSchema>;
export type SourceExportFailure = z.infer<typeof failureCode>;

const checkpointSchema = z.strictObject({
 schemaVersion: z.literal(1), workingCopyId: idSchema, projectId: idSchema, contentRevision: revisionSchema,
 reviewSnapshotDigest: hashSchema, threadVersions: z.array(z.strictObject({ id: idSchema, version: z.number().int().positive() })).max(60000),
 historyRevisions: z.array(revisionSchema).max(60000),
 members: z.array(z.strictObject({ path: z.string().min(1).max(1032), source: z.enum(['project', 'review-checkpoint']), relative: relativePathSchema, size: z.number().int().min(0).max(64 * 1024 * 1024), sha256: hashSchema })).max(59999),
});

export function sourceExportId(requestId: string): string { return `export-${createHash('sha256').update(requestId, 'utf8').digest('hex')}`; }
function unavailable(): DesignError { return new DesignError('service_unavailable', 'Export job state is unavailable'); }

async function syncDirectory(directory: string): Promise<void> { const handle = await open(directory, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
async function safeRead(filename: string, limit: number): Promise<Buffer> {
 for (let attempt = 0; attempt < 3; attempt++) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
   const info = await handle.stat();
   if (!info.isFile() || info.size > limit || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw unavailable();
   // An atomic replacement can unlink the file between open and stat.
   if (info.nlink === 0) continue;
   if (info.nlink !== 1) throw unavailable();
   const bytes = await handle.readFile();
   if (bytes.length !== info.size) throw unavailable();
   return bytes;
  } finally { await handle.close(); }
 }
 throw unavailable();
}

export class SourceExportJobStore {
 constructor(private readonly root: string) {}
 directory(exportId: string): string {
  if (!sourceExportIdSchema.safeParse(exportId).success) throw unavailable();
  return path.join(this.root, exportId);
 }
 async validateDirectory(exportId: string): Promise<string> {
  const directory = this.directory(exportId), info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw unavailable();
  return directory;
 }
 async read(exportId: string): Promise<SourceExportJob | undefined> {
  let directory: string;
  try { directory = await this.validateDirectory(exportId); }
  catch (error) { if (isMissing(error)) return undefined; throw unavailable(); }
  try {
   const job = jobSchema.parse(JSON.parse((await safeRead(path.join(directory, 'job.json'), 16384)).toString('utf8')) as unknown);
   if (job.exportId !== exportId || sourceExportId(job.requestId) !== exportId) throw unavailable();
   return job;
  } catch { throw unavailable(); }
 }
 async create(input: PrepareSourceExportInput): Promise<SourceExportJob> {
  const value = prepareSourceExportSchema.parse(input), exportId = sourceExportId(value.requestId), directory = this.directory(exportId);
  try { await mkdir(directory, { mode: 0o700 }); }
  catch (error) {
   if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) throw error;
   const old = await this.read(exportId);
   if (!old) throw unavailable();
   if (old.requestId !== value.requestId || old.workingCopyId !== value.workingCopyId || old.contentRevision !== value.contentRevision) throw new DesignError('operation_conflict', 'Export requestId was already used with different input');
   return old;
  }
  await syncDirectory(this.root);
  const job: SourceExportJob = { schemaVersion: 1, ...value, exportId, createdAt: new Date().toISOString(), phase: 'intent' };
  await this.save(job);
  return job;
 }
 async save(job: SourceExportJob): Promise<void> {
  const parsed = jobSchema.parse(job), directory = await this.validateDirectory(parsed.exportId);
  if (sourceExportId(parsed.requestId) !== parsed.exportId) throw unavailable();
  await this.atomicWrite(directory, 'job.json', Buffer.from(`${JSON.stringify(parsed)}\n`));
 }
 async saveCheckpoint(job: SourceExportJob, checkpoint: SourceCheckpoint): Promise<SourceExportJob> {
  if (job.phase !== 'intent') throw unavailable();
  const value = checkpointSchema.parse(checkpoint);
  if (value.workingCopyId !== job.workingCopyId || value.contentRevision !== job.contentRevision) throw unavailable();
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`), digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const directory = await this.validateDirectory(job.exportId);
  await this.atomicWrite(directory, 'checkpoint.json', bytes);
  const next: SourceExportJob = { schemaVersion: 1, requestId: job.requestId, exportId: job.exportId, workingCopyId: job.workingCopyId, contentRevision: job.contentRevision, createdAt: job.createdAt, phase: 'checkpoint', checkpointSha256: digest };
  await this.save(next); return next;
 }
 async readCheckpoint(job: SourceExportJob): Promise<SourceCheckpoint> {
  if (job.phase !== 'checkpoint') throw unavailable();
  try {
   const directory = await this.validateDirectory(job.exportId);
   const bytes = await safeRead(path.join(directory, 'checkpoint.json'), 128 * 1024 * 1024);
   if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== job.checkpointSha256) throw unavailable();
   const value = checkpointSchema.parse(JSON.parse(bytes.toString('utf8')) as unknown);
   if (value.workingCopyId !== job.workingCopyId || value.contentRevision !== job.contentRevision || !value.historyRevisions.includes(job.contentRevision)) throw unavailable();
   const seen = new Set<string>();
   for (const member of value.members) {
    if (!member.path.startsWith('project/') || !relativePathSchema.safeParse(member.path.slice(8)).success || seen.has(member.path)) throw unavailable();
    seen.add(member.path);
    const portable = member.path.slice(8);
    const expected = portable.startsWith('.system/review/') || portable.startsWith('.system/history/') ? portable : `${historyPrefix(job.contentRevision)}/files/${portable}`;
    if (member.relative !== expected || (portable.startsWith('.system/review/') ? member.source !== 'review-checkpoint' : member.source !== 'project')) throw unavailable();
   }
   return value;
  } catch { throw unavailable(); }
 }
 private async atomicWrite(directory: string, name: string, bytes: Buffer): Promise<void> {
  const temporary = path.join(directory, `.${name}.${randomUUID()}.tmp`), target = path.join(directory, name);
  try {
   const handle = await open(temporary, 'wx', 0o600);
   try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
   await rename(temporary, target); await syncDirectory(directory);
  } finally { await rm(temporary, { force: true }); }
 }
}
