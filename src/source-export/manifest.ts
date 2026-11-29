import { DesignError } from '../contracts/common.js';
import type { SourceCheckpoint } from './checkpoint.js';

/** Public package metadata contains portable paths and hashes, never host paths. */
export function sourceManifest(checkpoint: SourceCheckpoint): Uint8Array {
 const value = {
  schemaVersion: 1, kind: 'helpra-portable-source', projectId: checkpoint.projectId,
  contentRevision: checkpoint.contentRevision, reviewSnapshotDigest: checkpoint.reviewSnapshotDigest,
  threadVersions: checkpoint.threadVersions, historyRevisions: checkpoint.historyRevisions,
  files: checkpoint.members.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
 };
 const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
 if (bytes.length > 64 * 1024 * 1024) throw new DesignError('export_too_large', 'Export manifest exceeds the file limit');
 return bytes;
}

/** fflate STORE uses a local header, descriptor and central header per entry. */
export function sourceArchiveSize(members: readonly { path: string; size: number }[], manifestSize: number): number {
 const entry = (filename: string, size: number): number => size + 92 + 2 * Buffer.byteLength(filename, 'utf8');
 const total = members.reduce((sum, file) => sum + entry(file.path, file.size), 22 + entry('export-manifest.json', manifestSize));
 if (!Number.isSafeInteger(total) || total > 384 * 1024 * 1024) throw new DesignError('export_too_large', 'Export archive exceeds the byte limit');
 return total;
}
