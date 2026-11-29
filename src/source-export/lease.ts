import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { isMissing } from '../project/paths.js';
import { acquireKernelExportLease } from './kernel-lease.js';

const fields = { pid: z.number().int().positive(), token: z.string().uuid() };
const ownerSchema = z.union([z.strictObject(fields), z.strictObject({ ...fields, schemaVersion: z.literal(2) })]);
function privateOwner(uid: number, mode: number): boolean {
 const current = process.getuid?.();
 return current === undefined || (uid === current && (mode & 0o077) === 0);
}

async function readOwner(directory: string): Promise<z.infer<typeof ownerSchema>> {
 const info = await lstat(directory);
 if (!info.isDirectory() || info.isSymbolicLink() || !privateOwner(info.uid, info.mode)) throw new DesignError('export_busy', 'Export preparation lease needs inspection');
 const file = await open(path.join(directory, 'owner.json'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
 try {
  const stat = await file.stat();
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 || !privateOwner(stat.uid, stat.mode)) throw new DesignError('export_busy', 'Export preparation lease needs inspection');
  return ownerSchema.parse(JSON.parse(await file.readFile('utf8')) as unknown);
 } finally { await file.close(); }
}

/** The kernel lease protects live owners even across PID namespaces and PID reuse. */
export async function acquireExportLease(root: string): Promise<() => Promise<void>> {
 const releaseKernel = await acquireKernelExportLease(root);
 const lock = path.join(root, '.prepare.lock'), owner = { schemaVersion: 2 as const, pid: process.pid, token: randomUUID() };
 try {
 for (let attempt = 0; attempt < 2; attempt++) {
  const temporary = path.join(root, `.prepare-${owner.token}`);
  await mkdir(temporary, { mode: 0o700 });
  try {
   const file = await open(path.join(temporary, 'owner.json'), 'wx', 0o600);
   try { await file.writeFile(JSON.stringify(owner)); await file.sync(); } finally { await file.close(); }
   try {
    await rename(temporary, lock);
    let released = false;
    return async () => {
     if (released) return;
     released = true;
     try {
      const current = await readOwner(lock);
      if (current.token === owner.token) await rm(lock, { recursive: true, force: true });
     } finally { await releaseKernel(); }
    };
   } catch (error) {
    if (!(typeof error === 'object' && error !== null && 'code' in error && ['EEXIST', 'ENOTEMPTY', ...(process.platform === 'win32' ? ['EPERM'] : [])].includes(String(error.code)))) throw error;
   }
  } finally { await rm(temporary, { recursive: true, force: true }); }
  let previous: z.infer<typeof ownerSchema>;
  try { previous = await readOwner(lock); }
  catch { throw new DesignError('export_busy', 'Export preparation lease needs inspection'); }
  // A legacy marker has no kernel-lock proof; even a live-looking PID is ambiguous.
  if (!('schemaVersion' in previous)) throw new DesignError('export_busy', 'Legacy export lease needs inspection');
  try {
   const current = await readOwner(lock);
   if (!('schemaVersion' in current) || current.token !== previous.token) throw new DesignError('export_busy', 'Export preparation lease changed');
   // Keep a nonempty retired directory so a competing reaper cannot rename a new lease over it.
   await rename(lock, path.join(root, `.prepare-retired-${previous.token}`));
  } catch (error) {
   if (isMissing(error)) continue;
   if (typeof error === 'object' && error !== null && 'code' in error && ['EEXIST', 'ENOTEMPTY', ...(process.platform === 'win32' ? ['EPERM'] : [])].includes(String(error.code))) continue;
   throw error;
  }
 }
 throw new DesignError('export_busy', 'Another source export is preparing');
 } catch (error) { await releaseKernel(); throw error; }
}
