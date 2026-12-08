import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { externalStateFiles } from '../project/design-workspace.js';
import { tryAcquireFileLease } from '../project/file-lease.js';
import { entryStat } from '../project/paths.js';
import type { VerifiedDirectory } from '../render/preview-cache-fs.js';
import { unverifiedSlot, type InstallIdentity, type UpdateStorage } from './application-update-storage.js';
import { ensurePrivateFile } from './external/private-storage.js';
import type { ApplicationLaunch } from './installed-application.js';

const ownerRecord = z.object({ pid: z.number().int().positive() });

/** Called with install.lease held, after confirming the caller's trial has exited. */
export async function retireFailedInstall(storage: UpdateStorage, expected: InstallIdentity): Promise<void> {
  const release = await storage.versionLease(expected.version, 'exclusive');
  if (!release) throw unverifiedSlot();
  try { await storage.retire(expected); }
  finally { release(); }
}

export async function tryAcquireTrialStartup(state: VerifiedDirectory): Promise<(() => void) | undefined> {
  await state.verify();
  const filename = path.join(state.address, '.update-startup.lease');
  await ensurePrivateFile(filename);
  return tryAcquireFileLease(filename);
}

export async function serviceIsVacant(state: VerifiedDirectory, launch: ApplicationLaunch): Promise<boolean> {
  const releaseStartup = await tryAcquireTrialStartup(state);
  if (!releaseStartup) return false;
  let release: (() => void) | undefined;
  try {
    const external = launch.entry === 'cli' && launch.args.some(arg => arg === '--external' || arg.startsWith('--external='));
    const lease = path.join(state.address, external ? externalStateFiles.lease : 'daemon.lock.lease');
    if (external) await ensurePrivateFile(lease);
    release = await tryAcquireFileLease(lease);
    if (!release) return false;
    if (external) return true;
    const filename = path.join(state.address, 'daemon.lock');
    const stat = await entryStat(filename);
    if (!stat) return true;
    if (!stat.isFile() || stat.size === 0 || stat.size > 4096) return false;
    const raw = await readFile(filename, 'utf8');
    const { pid } = ownerRecord.parse(JSON.parse(raw) as unknown);
    try { process.kill(pid, 0); return false; }
    catch (error) { return error instanceof Error && 'code' in error && error.code === 'ESRCH'; }
  } finally {
    try { release?.(); } finally { releaseStartup(); }
  }
}
