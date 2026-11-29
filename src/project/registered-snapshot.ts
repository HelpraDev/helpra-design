import { realpath } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { ProjectReadBudget, SnapshotReader, SnapshotReadOptions } from '../contracts/project-read.types.js';

/** Resolve once, then restrict reads to integrity-checked members of this revision. */
export async function registeredSnapshot(workspace: WorkspaceService, id: string, pin: string | undefined, budget: ProjectReadBudget, options: Pick<SnapshotReadOptions, 'readOnly'> = {}) {
 const registered = (await workspace.listWorkingCopies()).find(entry => entry.workingCopyId === id);
 if (!registered) throw new DesignError('project_not_registered', 'Working copy is not registered');
 if (await realpath(registered.rootPath) !== registered.rootPath) throw new DesignError('symlink_escape', 'Registered project root changed');
 budget.check();
 const snapshot = await workspace.openSnapshot(id, pin, { ...options, requireSaved: pin !== undefined, budget });
 const reader: SnapshotReader = { ...snapshot, readFile(path) {
  if (!snapshot.members.has(path)) throw new DesignError('snapshot_unavailable', 'Required member is missing from the revision');
  return snapshot.readFile(path);
 } };
 return { reader, registered };
}
