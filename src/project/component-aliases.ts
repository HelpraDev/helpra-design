import { DesignError, relativePathSchema } from '../contracts/common.js';
import { hashBytes, isForbiddenSourcePath } from './paths.js';

const prefix = '@project-components/';
export const componentDirectoryId = (directory: string) => `cdir-${hashBytes(directory).slice(7, 23)}`;
export const componentImportPrefix = (directory: string) => prefix + componentDirectoryId(directory);

export function resolveComponentAlias(specifier: string, directories?: readonly string[]): string | undefined {
  if (!specifier.startsWith(prefix)) return undefined;
  const directory = directories?.find(candidate => specifier.startsWith(componentImportPrefix(candidate) + '/'));
  const name = directory ? specifier.slice(componentImportPrefix(directory).length + 1) : '';
  if (!directory || !relativePathSchema.safeParse(name).success || isForbiddenSourcePath(name) || name.includes('%')) {
    throw new DesignError('unresolved_dependency', 'Unknown or invalid project component import');
  }
  return `${directory}/${name}`;
}
