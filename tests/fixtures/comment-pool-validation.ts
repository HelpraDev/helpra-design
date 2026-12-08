import type { WorkspaceService } from '../../src/contracts/project.js';

export function pausePoolValidation(workspace: WorkspaceService, workingCopyId: string) {
  const open = workspace.openSnapshot;
  let entered!: () => void;
  let resume!: () => void;
  const validation = new Promise<void>(resolve => { entered = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  workspace.openSnapshot = async (copy, revision, options) => {
    if (copy === workingCopyId && revision === undefined && options?.readOnly && options.requireSaved === undefined) {
      workspace.openSnapshot = open;
      entered();
      await paused;
    }
    return open.call(workspace, copy, revision, options);
  };
  return {
    entered: validation,
    resume() {
      workspace.openSnapshot = open;
      resume();
    },
  };
}
