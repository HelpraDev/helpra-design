import { DesignError } from '../../../contracts/design-error.js';
import { requiresSameRepoUi, systemGitUnlinkErrors } from '../../../contracts/system-ui-library.js';
import { readDesignSystem } from '../../../project/design-system-transaction.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import type { ExternalStore } from '../store.js';

export function recordSystemUiDependency(store: ExternalStore, workspace: ProjectWorkspace, systemId: string, required: boolean | null) {
  const registration = workspace.designSystemRegistration(systemId)?.identity;
  return store.integration({ action: 'recordSystemUiDependency', systemId, required, registration });
}

export async function liveSystemUiDependency(workspace: ProjectWorkspace, systemId: string) {
  try {
    const { system } = await readDesignSystem(workspace, systemId);
    return requiresSameRepoUi(system.uiLibrary);
  } catch (error) {
    if (error instanceof DesignError && ['missing_reference', 'missing_design_system', 'invalid_input', 'symlink_escape', 'forbidden_path'].includes(error.code)) return null;
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) return null;
    throw error;
  }
}

export async function requireIndependentSystemUi(store: ExternalStore, workspace: ProjectWorkspace, systemId: string) {
  if (await store.integration({ action: 'readUiEdit', systemId }) ||
    await store.integration({ action: 'readSystemIncoming', systemId })) {
    throw new DesignError('git_binding_conflict', 'Complete the pending design system or UI library synchronization before unlinking Git.');
  }
  const registration = workspace.designSystemRegistration(systemId)?.identity;
  if (!registration) {
    const { code, message } = systemGitUnlinkErrors.unverified;
    throw new DesignError(code, message);
  }
  const live = await liveSystemUiDependency(workspace, systemId);
  const required = live ?? await store.integration({ action: 'readSystemUiDependency', systemId, registration });
  if (live !== null) await store.integration({ action: 'recordSystemUiDependency', systemId, required: live, registration });
  if (required !== false) {
    const error = required ? systemGitUnlinkErrors.required : systemGitUnlinkErrors.unverified;
    throw new DesignError(error.code, error.message);
  }
  return registration;
}
