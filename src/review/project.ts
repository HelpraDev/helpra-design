import { DesignError } from '../contracts/common.js';
import { isMissing } from '../project/paths.js';
import type { ProjectContext, WorkspaceService } from '../contracts/project.js';

export type ReviewProject = Pick<ProjectContext, 'projectId' | 'workingCopyId' | 'rootPath'>;

/** Thread CAS and attachment ownership depend on project identity, not the hash of every source file. */
export async function reviewProject(workspace: WorkspaceService, workingCopyId: string): Promise<ReviewProject> {
  if (!workspace.readManifest) return workspace.getProject(workingCopyId);
  const entry = workspace.findWorkingCopy ? workspace.findWorkingCopy(workingCopyId)
    : (await workspace.listWorkingCopies()).find(copy => copy.workingCopyId === workingCopyId);
  if (!entry) throw new DesignError('project_not_registered', 'Open this working copy before reading review data');
  const manifest = await workspace.readManifest(workingCopyId, undefined, { canonical: true }).catch((error: unknown) => {
    if (isMissing(error)) throw new DesignError('missing_reference', 'Registered review working copy is unavailable');
    throw error;
  });
  if (manifest.projectId !== entry.projectId) throw new DesignError('source_conflict', 'Review manifest differs from registered project');
  return entry;
}
