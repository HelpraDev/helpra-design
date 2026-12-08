import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseVersionSchema } from '../contracts/application-update.js';
import { sameFilesystemPath } from '../project/paths.js';
import { applicationPackage } from './application-update.js';
import { unverifiedSlot, UpdateStorage, updatesDirectory } from './application-update-storage.js';

async function holdManagedSlot(): Promise<string | undefined> {
  const entry = await realpath(fileURLToPath(import.meta.url));
  const packageRoot = path.resolve(path.dirname(entry), '../..');
  const slot = path.resolve(packageRoot, '../../..');
  if (!sameFilesystemPath(packageRoot, path.join(slot, 'node_modules', applicationPackage))) return;
  const updates = path.dirname(slot);
  const state = path.dirname(updates);
  if (!sameFilesystemPath(updates, updatesDirectory(state))) return;
  const version = releaseVersionSchema.safeParse(path.basename(slot));
  if (!version.success) return;

  const storage = await UpdateStorage.open(state);
  let release: (() => void) | undefined;
  try {
    release = await storage.versionLease(version.data, 'shared');
    if (!release || !await storage.hasSlot(version.data)) throw unverifiedSlot();
    if (!await storage.readInstall(version.data)) return;
    process.once('exit', release);
    release = undefined;
    return state;
  } finally {
    try { release?.(); } finally { await storage.close(); }
  }
}

export const managedApplicationState = await holdManagedSlot();
