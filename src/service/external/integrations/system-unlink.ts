import type { ProjectWorkspace } from '../../../project/workspace.js';
import { gitSourceUrl } from '../git/remote-ref.js';
import { syncDirectory } from '../private-storage.js';
import type { ExternalStore } from '../store.js';
import { serializeGitImport } from './import-journal.js';
import { integrationConflict, type SystemGitUnlink } from './protocol.js';
import { liveSystemUiDependency } from './system-ui-dependency.js';

export async function completeSystemGitUnlink(store: ExternalStore, workspace: ProjectWorkspace, pending: SystemGitUnlink) {
  const { systemId, version, registration, baseOrigin, repositoryPath } = pending;
  const intent = { systemId, version, registration };
  const sameRoot = registration !== null && workspace.designSystemRegistration(systemId)?.identity === registration;
  const live = sameRoot ? await liveSystemUiDependency(workspace, systemId) : null;
  const stored = sameRoot && await store.integration({ action: 'readSystemUiDependency', systemId, registration });
  if (!sameRoot || stored !== false || live === true) {
    const required = live === true ? true : undefined;
    if (!await store.integration({ action: 'cancelSystemGitUnlink', ...intent, required })) throw integrationConflict();
    return false;
  }
  await workspace.updateDesignSystem({ systemId, remote: null, expectedRemote: gitSourceUrl(baseOrigin, repositoryPath).href });
  await syncDirectory(workspace.workspaceRoot);
  if (!await store.integration({ action: 'finishSystemGitUnlink', ...intent })) throw integrationConflict();
  return true;
}

export function recoverSystemGitUnlinks(store: ExternalStore, workspace: ProjectWorkspace) {
  return serializeGitImport(workspace.workspaceRoot, async () => {
    for (const pending of await store.integration({ action: 'pendingSystemGitUnlinks' })) {
      await completeSystemGitUnlink(store, workspace, pending);
    }
  });
}
