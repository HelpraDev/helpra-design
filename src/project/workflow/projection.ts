import { AsyncLocalStorage } from 'node:async_hooks';
import type { SnapshotReader, SnapshotReadOptions } from '../../contracts/project-read.types.js';
import type { WorkspaceService } from '../../contracts/project.js';
import { readApprovalState, type LegacyApprovalState } from '../approval-state.js';
import { workspaceFileCache } from '../file-cache.js';
import type { ProjectTopology } from '../../contracts/project.js';
import type { WorkflowArchiveMembers } from './portable.js';

export interface WorkflowView {
  snapshot(workingCopyId: string, reader: SnapshotReader, sourceChunk?: SnapshotReadOptions['sourceChunk']): Promise<SnapshotReader>;
  catalog(workingCopyId: string, root: string, topology: ProjectTopology): Promise<ProjectTopology>;
  legacy(workingCopyId: string): Promise<{ state: LegacyApprovalState; reviewRevision: string }>;
  archiveMembers(workingCopyId: string, root: string, contentRevision: string, topology: ProjectTopology): Promise<WorkflowArchiveMembers>;
  checkpointRevisions(workingCopyId: string): Promise<string[]>;
}

const canonicalSource = new AsyncLocalStorage<true>();
export function withCanonicalWorkflowSource<T>(run: () => Promise<T>): Promise<T> { return canonicalSource.run(true, run); }
export const usesCanonicalWorkflowSource = () => canonicalSource.getStore() === true;

export async function workspaceApprovals(workspace: WorkspaceService, workingCopyId: string, root: string) {
  const view = workspace.workflowView?.();
  return view ? view.legacy(workingCopyId) : { state: await readApprovalState(root, workspaceFileCache(workspace)), reviewRevision: undefined };
}
