import { lstat, readdir } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { SnapshotRecord } from '../contracts/project.js';
import { isForbiddenSourcePath, isMissing, readProjectBytes, resolveProjectPath } from './paths.js';
import { historyPrefix } from './revisions.js';

/** Enumerates and checks sizes before collecting any source export bytes. */
export async function collectExportFiles(root: string, snapshot: SnapshotRecord, maximumBytes?: number): Promise<{ path: string; bytes: Uint8Array }[]> {
 const members = snapshot.files.map(file => ({ path: file.path, source: `${historyPrefix(snapshot.contentRevision)}/files/${file.path}`, size: file.size }));
 let total = members.reduce((sum, file) => sum + file.size, 0);
 const check = (): void => { if (maximumBytes !== undefined && total > maximumBytes) throw new DesignError('resource_limit', 'Source export exceeds the byte budget', { retryable: true }); };
 check();
 const visit = async (relative: string): Promise<void> => {
  const filename = await resolveProjectPath(root, relative, { internal: true });
  let stat; try { stat = await lstat(filename); } catch (error) { if (isMissing(error)) return; throw error; }
  if (stat.isDirectory()) for (const name of await readdir(filename)) { if (!name.startsWith('.') && !['cache', 'local', 'exports'].includes(name)) await visit(`${relative}/${name}`); }
  else if (stat.isFile()) {
   if (relative.startsWith('.system/history/') && !relative.endsWith('/manifest.json') && !relative.includes('/files/')) return;
   if (isForbiddenSourcePath(relative.replace(/^\.system\/(review|history)\//, ''))) return;
   total += stat.size; check(); members.push({ path: relative, source: relative, size: stat.size });
  }
 };
 await visit('.system/review'); await visit('.system/history');
 const files = [];
 let actual = 0;
 for (const file of members) {
  const bytes = await readProjectBytes(root, file.source, true);
  actual += bytes.length;
  if (bytes.length !== file.size) throw new DesignError('source_conflict', 'Export source changed after preflight');
  if (maximumBytes !== undefined && actual > maximumBytes) throw new DesignError('resource_limit', 'Source export exceeds the byte budget', { retryable: true });
  files.push({ path: file.path, bytes });
 }
 return files;
}
