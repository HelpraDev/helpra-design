import { mkdtempSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { tryAcquireFileLease } from '../project/file-lease.js';
import { isMissing } from '../project/paths.js';
import { initializeRenderIndex, isCorruptRenderIndex, openRenderIndex, renderIndexPath } from './render-index-store.js';

export function openInitializedIndex(stateDir: string, verifyIntegrity: boolean): DatabaseSync {
 const db = openRenderIndex(stateDir, 5000);
 try {
  initializeRenderIndex(db);
  if (verifyIntegrity && db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') {
   throw Object.assign(new Error('Render index integrity check failed'), { errcode: 11 });
  }
  return db;
 } catch (error) {
  db.close();
  throw error;
 }
}

export async function recoverRenderIndex(stateDir: string): Promise<DatabaseSync> {
 const filename = renderIndexPath(stateDir);
 const deadline = Date.now() + 5000;
 for (;;) {
  const release = await tryAcquireFileLease(filename + '.recovery-lock');
  if (!release) {
   if (Date.now() >= deadline) throw new Error('Render index recovery is already in progress');
   await delay(50);
   continue;
  }
  try {
   // Another renderer may already have recovered the index before we acquired the lease.
   return openInitializedIndex(stateDir, true);
  } catch (error) {
   if (!isCorruptRenderIndex(error)) throw error;
   const quarantine = mkdtempSync(path.join(stateDir, 'render-index-corrupt-'));
   // Keep the source records and the damaged database available for diagnosis.
   for (const suffix of ['-wal', '-shm', '-journal', '']) {
    const member = filename + suffix;
    try { renameSync(member, path.join(quarantine, path.basename(member))); }
    catch (error) { if (!isMissing(error)) throw error; }
   }
   return openInitializedIndex(stateDir, false);
  } finally { release(); }
 }
}
