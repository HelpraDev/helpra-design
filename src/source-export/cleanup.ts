import { lstat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { SourceExportJobStore, type SourceExportJob } from './job-store.js';

const packageLifetime = 1800000;
function expired(job: SourceExportJob, now: number): boolean {
 return job.phase === 'expired' || (job.phase === 'ready' ? Date.parse(job.expiresAt) : Date.parse(job.createdAt) + packageLifetime) <= now;
}
async function safeTree(target: string): Promise<void> {
 const info = await lstat(target);
 if (info.uid !== process.getuid?.() || info.isSymbolicLink() || !info.isDirectory() && (!info.isFile() || info.nlink !== 1)) throw new DesignError('export_storage_busy', 'Expired export contains an unsafe member');
 if (info.isDirectory()) for (const name of await readdir(target)) await safeTree(path.join(target, name));
}
async function interruptedIntent(directory: string): Promise<boolean> {
 const names = await readdir(directory);
 if (!names.length) return true;
 if (names.length !== 1 || !/^\.job\.json\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/.test(names[0] ?? '')) return false;
 const info = await lstat(path.join(directory, names[0] ?? ''));
 return info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.uid === process.getuid?.() && (info.mode & 0o077) === 0 && info.size <= 16384;
}

/** Remove only known expired export artifacts; keep an ID tombstone to prevent reuse. */
export async function cleanupSourceExports(root: string, active: ReadonlySet<string>, now = Date.now()): Promise<void> {
 const store = new SourceExportJobStore(root);
 for (const name of await readdir(root)) {
  if (!/^export-[a-f0-9]{64}$/.test(name) || active.has(name)) continue;
  let job: SourceExportJob | undefined;
  try { job = await store.read(name); }
  catch (error) {
   // Preserve an unpublished intent and its ID; never interpret its bytes as a job.
   const directory = await store.validateDirectory(name);
   if (await interruptedIntent(directory)) continue;
   throw error;
  }
  if (!job || !expired(job, now)) continue;
  const directory = await store.validateDirectory(name);
  if (job.phase !== 'expired') await store.save({ schemaVersion: 1, requestId: job.requestId, exportId: job.exportId, workingCopyId: job.workingCopyId, contentRevision: job.contentRevision, createdAt: job.createdAt, phase: 'expired' });
  for (const child of await readdir(directory)) {
   if (!['package.part', 'package.zip', 'checkpoint.json', 'review-stage'].includes(child) && !/^\.(?:job|checkpoint)\.json\.[a-f0-9-]{36}\.tmp$/.test(child)) continue;
   const target = path.join(directory, child);
   await safeTree(target);
   await rm(target, { recursive: true, force: true });
  }
 }
}
