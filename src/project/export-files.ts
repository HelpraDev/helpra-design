import { lstat, readdir } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { SnapshotRecord } from '../contracts/project.js';
import { inventoryHistory } from '../source-export/history.js';
import { readExportMember } from '../source-export/member-reader.js';
import { hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, resolveProjectPath } from './paths.js';
import { withCheckpointRetentionLock } from './snapshot-retention.js';

/** Enumerates and checks sizes before collecting any source export bytes. */
export function collectExportFiles(root: string, snapshot: SnapshotRecord, maximumBytes?: number): Promise<{ path: string; bytes: Uint8Array }[]> {
 return withCheckpointRetentionLock(root, () => collect(root, snapshot, maximumBytes), undefined, [snapshot.contentRevision]);
}

async function collect(root: string, snapshot: SnapshotRecord, maximumBytes?: number): Promise<{ path: string; bytes: Uint8Array }[]> {
 const history = await inventoryHistory(root, snapshot.contentRevision);
 const members: { path: string; source: string; size: number; sha256?: string }[] = history.members.map(file => ({
  path: file.path.slice('project/'.length), source: file.relative, size: file.size, sha256: file.sha256,
 }));
 let total = members.reduce((sum, file) => sum + file.size, 0);
 const check = (): void => { if (maximumBytes !== undefined && total > maximumBytes) throw new DesignError('resource_limit', 'Source export exceeds the byte budget', { retryable: true }); };
 check();
 const visit = async (relative: string): Promise<void> => {
  const filename = await resolveProjectPath(root, relative, { internal: true });
  let stat; try { stat = await lstat(filename); } catch (error) { if (isMissing(error)) return; throw error; }
  if (stat.isDirectory()) for (const name of await readdir(filename)) {
   if (!name.startsWith('.') && !['cache', 'local', 'exports'].includes(name)) await visit(`${relative}/${name}`);
  }
  else if (stat.isFile()) {
   if (isForbiddenSourcePath(relative.replace(/^\.system\/review\//, ''))) return;
   total += stat.size; check(); members.push({ path: relative, source: relative, size: stat.size });
  }
 };
 await visit('.system/review');
 const files = [];
 let actual = 0;
 for (const file of members) {
  const bytes = file.sha256 ? await readHistoryMember(root, file.source, file.size) : await readProjectBytes(root, file.source, true);
  if (file.sha256 && hashBytes(bytes) !== file.sha256) throw new DesignError('snapshot_unavailable', 'Saved export member changed after preflight');
  actual += bytes.length;
  if (bytes.length !== file.size) throw new DesignError('source_conflict', 'Export source changed after preflight');
  if (maximumBytes !== undefined && actual > maximumBytes) throw new DesignError('resource_limit', 'Source export exceeds the byte budget', { retryable: true });
  files.push({ path: file.path, bytes });
 }
 return files;
}

async function readHistoryMember(root: string, source: string, size: number): Promise<Buffer> {
 const bytes = Buffer.alloc(size);
 let offset = 0;
 for await (const chunk of readExportMember(root, source, size)) {
  bytes.set(chunk, offset);
  offset += chunk.byteLength;
 }
 return bytes;
}
