import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { directoryPickerInputSchema } from '../contracts/local-directory-picker.js';
import { componentDirectoryPathSchema } from '../contracts/project-component-dirs.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import { pickNativeDirectory } from './native-directory-picker.js';

export async function pickLocalDirectory(workspace: ProjectWorkspace, raw: unknown, signal: AbortSignal) {
  const input = directoryPickerInputSchema.safeParse(raw);
  if (!input.success) throw new DesignError('invalid_input', 'Invalid folder chooser request.');
  const { workingCopyId } = input.data;
  const project = workingCopyId && (await workspace.listWorkingCopies()).find(copy => copy.workingCopyId === workingCopyId);
  if (workingCopyId && !project) throw new DesignError('project_not_registered', 'Open the project before choosing a component folder.');
  const base = project ? project.rootPath : undefined;
  const selected = await pickNativeDirectory(base, signal);
  if (!selected) return { canceled: true } as const;
  const directory = path.isAbsolute(selected) && await realpath(selected).catch(() => undefined);
  if (!directory || directory.length > 4096 || !(await stat(directory).catch(() => undefined))?.isDirectory()) {
    throw new DesignError('invalid_input', 'The selected folder is unavailable.');
  }
  if (!base) return { canceled: false, path: directory } as const;
  const relative = path.relative(base, directory).split(path.sep).join('/');
  const componentFolder = componentDirectoryPathSchema.safeParse(relative);
  if (!componentFolder.success || path.isAbsolute(relative)) {
    throw new DesignError('invalid_input', 'Choose a component folder inside this project.');
  }
  return { canceled: false, path: componentFolder.data } as const;
}
