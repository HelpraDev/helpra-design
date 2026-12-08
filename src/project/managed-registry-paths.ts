import path from 'node:path';
import { DesignError, relativePathSchema } from '../contracts/common.js';

export type RegistryRoot = 'projects' | 'systems';

/** Rebase a saved managed entry when its entire external workspace has been restored elsewhere. */
export function rebaseManagedRegistryEntry<T extends { rootPath: string; gitRoot?: string }>(
  entry: T, workspace: string, collection: RegistryRoot,
): T {
  function rebase(saved: string): string {
    const format = path.posix.isAbsolute(saved) ? path.posix : path.win32;
    const parts = saved.split(format.sep);
    const workspaceIndex = parts.lastIndexOf(path.basename(workspace), parts.length - 3);
    const relative = parts.slice(workspaceIndex + 1).join('/');
    if (!format.isAbsolute(saved) || workspaceIndex < 0 || parts[workspaceIndex + 1] !== collection ||
        !relativePathSchema.safeParse(relative).success) {
      throw new DesignError('invalid_input', 'A managed registry entry is outside its workspace collection');
    }
    return path.join(workspace, relative);
  }

  return { ...entry, rootPath: rebase(entry.rootPath), ...(entry.gitRoot ? { gitRoot: rebase(entry.gitRoot) } : {}) };
}
