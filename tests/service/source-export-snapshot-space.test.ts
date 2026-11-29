import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { checkSnapshotSpace } from '../../src/source-export/snapshot-space.js';
import type { ExportSpaceConfig } from '../../src/source-export/space.js';

test('a missing source snapshot is admitted before writing and an existing snapshot needs no new space', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-snapshot-space-'));
 const projectRoot = path.join(root, 'project');
 await createDemoProject(projectRoot);
 const workspace = await createWorkspaceService({ stateDir: path.join(root, 'state'), watch: false });
 const config: ExportSpaceConfig = { directory: root, quotaBytes: 1, updaterReserveBytes: Number.MAX_SAFE_INTEGER - 1, safetyFloorBytes: 1, safetyInodes: 1 };
 try {
  const project = await workspace.openProject({ rootPath: projectRoot });
  await expect(checkSnapshotSpace(projectRoot, project.workingCopyId, project.contentRevision, workspace, config, () => {})).rejects.toMatchObject({ code: 'export_storage_busy' });
  await expect(workspace.getSnapshot(project.workingCopyId, project.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  await workspace.ensureSnapshot(project.workingCopyId, project.contentRevision);
  await expect(checkSnapshotSpace(projectRoot, project.workingCopyId, project.contentRevision, workspace, config, () => {})).resolves.toBeUndefined();
 } finally { await workspace.close(); await rm(root, { recursive: true, force: true }); }
}, 15000);
