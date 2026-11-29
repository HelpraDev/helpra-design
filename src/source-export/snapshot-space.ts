import { lstat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import { isMissing, resolveProjectPath } from '../project/paths.js';
import { historyPrefix } from '../project/revisions.js';
import { roundedAllocation } from './capacity.js';
import type { ExportSpaceConfig } from './space.js';

/** Reserve room on the project filesystem before creating a missing immutable snapshot. */
export async function checkSnapshotSpace(root: string, workingCopyId: string, contentRevision: string, workspace: WorkspaceService, config: ExportSpaceConfig, checkDeadline: () => void): Promise<void> {
 const manifest = await resolveProjectPath(root, `${historyPrefix(contentRevision)}/manifest.json`, { internal: true });
 try { await lstat(manifest); return; }
 catch (error) { if (!isMissing(error)) throw error; }
 checkDeadline();
 const revision = await workspace.revision(workingCopyId);
 checkDeadline();
 if (revision.contentRevision !== contentRevision) throw new DesignError('snapshot_unavailable', 'Requested source snapshot is unavailable');
 const volume = await statfs(root), directories = new Set<string>();
 let bytes = 0;
 for (const file of revision.files) {
  checkDeadline();
  bytes += roundedAllocation(file.size, volume.bsize);
  for (let parent = path.posix.dirname(file.path); parent !== '.'; parent = path.posix.dirname(parent)) directories.add(parent);
 }
 const metadata = Buffer.byteLength(JSON.stringify({ ...revision, available: true }, null, 2)) + 1;
 // Include pending/files directories, manifest, directory-entry growth and atomic-write metadata.
 bytes += roundedAllocation(metadata, volume.bsize) + (directories.size + 6) * volume.bsize + revision.files.length * 512;
 const inodes = revision.files.length + directories.size + 7 + config.safetyInodes;
 const demand = bytes + config.updaterReserveBytes + config.safetyFloorBytes;
 if (![bytes, inodes, demand, volume.bavail * volume.bsize].every(Number.isSafeInteger)
   || volume.ffree <= 0 || inodes > volume.ffree || demand > volume.bavail * volume.bsize) {
  throw new DesignError('export_storage_busy', 'Insufficient space to save the source checkpoint');
 }
}
