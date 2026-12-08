import { lstat, statfs } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import { isMissing, resolveProjectPath } from '../project/paths.js';
import { historyPrefix } from '../project/revisions.js';
import { assertSnapshotVolume } from '../project/snapshot-capacity.js';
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
 const { updaterReserveBytes, safetyFloorBytes, safetyInodes } = config;
 assertSnapshotVolume(revision, await statfs(root), { updaterReserveBytes, safetyFloorBytes, safetyInodes }, checkDeadline);
}
