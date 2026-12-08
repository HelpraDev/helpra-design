import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { assertRelativePath, hashBytes, isDesignSystemPath, isForbiddenSourcePath, isMissing } from './paths.js';

export interface ScreenFileVersion {
  identity: string;
  hash: string;
  mode: number;
}

export function screenConflict(message: string, file: string): DesignError {
  return new DesignError('source_conflict', message, { path: file });
}

export function statVersion(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export function inspectScreenPath(root: string, file: string, { internal = false, designSystemRoot }: {
  internal?: boolean;
  designSystemRoot?: string;
} = {}) {
  assertRelativePath(file, internal);
  if (!internal && isForbiddenSourcePath(file)) throw screenConflict('Expected a public project path', file);
  const external = !internal && designSystemRoot && isDesignSystemPath(file) ? designSystemRoot : undefined;
  const base = external ?? root;
  const parts = file.split('/').slice(external ? 1 : 0);
  const filename = path.join(base, ...parts);
  let current = base;
  try {
    const baseStat = lstatSync(base, { bigint: true });
    if (!baseStat.isDirectory() || external && realpathSync(base) !== base) {
      throw screenConflict('Expected the original project or design system directory', file);
    }
    if (!parts.length) return { filename, stat: baseStat };
    for (const [index, name] of parts.entries()) {
      current = path.join(current, name);
      const stat = lstatSync(current, { bigint: true });
      if (stat.isSymbolicLink()) throw screenConflict('Symbolic links are not supported at this boundary', file);
      if (index === parts.length - 1) return { filename, stat };
      if (!stat.isDirectory()) throw screenConflict('Expected an ordinary project directory', file);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return { filename, stat: null };
}

export function readScreenFileVersion(root: string, file: string, designSystemRoot?: string): { filename: string; version: ScreenFileVersion | null } {
  const { filename, stat } = inspectScreenPath(root, file, { designSystemRoot });
  if (!stat) return { filename, version: null };
  const changed = () => screenConflict('Project file changed while preparing the build. Run again.', file);
  if (!stat.isFile() || stat.size > 64n * 1024n * 1024n) throw changed();
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = statVersion(stat);
    if (statVersion(fstatSync(fd, { bigint: true })) !== identity) throw changed();
    const hash = hashBytes(readFileSync(fd));
    const current = inspectScreenPath(root, file, { designSystemRoot }).stat;
    if (!current || statVersion(current) !== identity) throw changed();
    return { filename, version: { identity, hash, mode: Number(stat.mode & 0o777n) } };
  } finally { closeSync(fd); }
}
