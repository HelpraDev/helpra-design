import { constants, renameSync } from 'node:fs';
import { lstat, mkdir, open, opendir, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { caseFold } from 'unicode-case-folding';
import { randomUUID, createHash } from 'node:crypto';
import type { FileCache } from './file-cache.js';
import type { ProjectFileAdmission, ProjectReadBudget } from '../contracts/project-read.types.js';
import { DesignError, relativePathSchema } from '../contracts/common.js';

const PRIVATE_NAMES = /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.system|node_modules|credentials?(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519)$/i;
const PRIVATE_LABELS = /(?:^|[._-])(?:secrets?|credentials?|private[-_]?key)(?:[._-]|$)/i;
const PRIVATE_EXTENSIONS = /\.(?:pem|key|p12|pfx|keystore)$/i;
export function isForbiddenSourcePath(relative: string): boolean {
  return relative.split('/').some((part) => PRIVATE_NAMES.test(part) || PRIVATE_LABELS.test(part) || part.startsWith('.')) || PRIVATE_EXTENSIONS.test(relative);
}
export function assertRelativePath(relative: string, internal = false): void {
  // Earlier POSIX caches and review receipts used IDs containing a colon.
  const legacyInternal = internal && process.platform !== 'win32' && relative.startsWith('.system/')
    && relative.includes(':') && relativePathSchema.safeParse(relative.replaceAll(':', '-')).success;
  if (!legacyInternal && !relativePathSchema.safeParse(relative).success) throw new DesignError('path_outside_root', 'A safe project-relative POSIX path is required');
}
export function hashBytes(bytes: Uint8Array | string): string { return `sha256:${createHash('sha256').update(bytes).digest('hex')}`; }
export function sameFilesystemPath(left: string, right: string): boolean {
  return path.relative(left, right) === '';
}

export async function replaceFile(temporary: string, filename: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await rename(temporary, filename); return; }
    catch (error) {
      const retryable = typeof error === 'object' && error !== null && 'code' in error
        && (error.code === 'EPERM' || error.code === 'EBUSY');
      if (process.platform !== 'win32' || attempt === 4 || !retryable) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}

export function contained(root: string, target: string): boolean { const rel = path.relative(root, target); return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)); }

export interface ResolveProjectPathOptions { internal?: boolean; createParents?: boolean; budget?: ProjectReadBudget; designSystemRoot?: string }

export function isDesignSystemPath(relative: string): boolean {
  return relative === 'design-system' || relative.startsWith('design-system/');
}

export async function validateCanonicalDirectory(root: string, { requireCanonical = false } = {}): Promise<string> {
  const stat = await lstat(root);
  if (stat.isSymbolicLink()) throw new DesignError('symlink_escape', 'Design system root cannot be a symbolic link');
  if (!stat.isDirectory()) throw new DesignError('invalid_input', 'Design system root must be a directory');
  const canonical = await realpath(root);
  if (requireCanonical && !sameFilesystemPath(root, canonical)) {
    throw new DesignError('symlink_escape', 'Design system directory no longer resolves to its registered root');
  }
  const canonicalStat = await lstat(canonical);
  if (canonicalStat.isSymbolicLink() || !canonicalStat.isDirectory()) throw new DesignError('symlink_escape', 'Design system root must resolve to a directory');
  return canonical;
}

async function resolveTargetRoot(root: string, relative: string, options: ResolveProjectPathOptions): Promise<{ canonicalRoot: string; targetRelative: string }> {
  if (!options.internal && options.designSystemRoot && isDesignSystemPath(relative)) {
    const canonicalRoot = await validateCanonicalDirectory(options.designSystemRoot, { requireCanonical: true });
    const targetRelative = relative === 'design-system' ? '' : relative.slice('design-system/'.length);
    return { canonicalRoot, targetRelative };
  }
  return { canonicalRoot: await realpath(root), targetRelative: relative };
}

/** Resolves every existing segment and rejects symlinks, including a symlinked final file. */
export async function resolveProjectPath(root: string, relative: string, options: ResolveProjectPathOptions = {}): Promise<string> {
  options.budget?.check();
  assertRelativePath(relative, options.internal);
  if (!options.internal && isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'Private project paths are not source files', { path: relative });
  const { canonicalRoot, targetRelative } = await resolveTargetRoot(root, relative, options);
  if (!targetRelative) return canonicalRoot;
  const parts = targetRelative.split('/');
  let current = canonicalRoot;
  for (const [index, part] of parts.entries()) {
    options.budget?.nodes();
    current = path.join(current, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        const target = await realpath(current).catch(() => undefined);
        throw new DesignError(target && contained(canonicalRoot, target) ? 'forbidden_path' : 'symlink_escape', 'Symbolic links are not supported at this boundary', { path: relative });
      }
      if ((process.platform === 'win32' || process.platform === 'darwin') && path.basename(await realpath(current)).normalize('NFC') !== part.normalize('NFC')) {
        throw new DesignError('source_conflict', 'Project paths must match the stored filename casing', { path: relative });
      }
      if (index < parts.length - 1 && !stat.isDirectory()) throw new DesignError('invalid_input', 'A parent is not a directory', { path: relative });
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (options.createParents) {
        const siblings = await readdir(path.dirname(current));
        if (siblings.some(name => name !== part && caseFold(name.normalize('NFC')) === caseFold(part.normalize('NFC')))) {
          throw new DesignError('source_conflict', 'Project paths must be unique ignoring filename case', { path: relative });
        }
      }
      if (options.createParents && index < parts.length - 1) {
        try { await mkdir(current); } catch (race) {
          if (!(typeof race === 'object' && race !== null && 'code' in race && race.code === 'EEXIST')) throw race;
          const existing = await lstat(current);
          if (!existing.isDirectory() || existing.isSymbolicLink()) throw new DesignError('symlink_escape', 'A concurrent parent path is unsafe');
        }
      }
    }
  }
  if (!contained(canonicalRoot, current)) throw new DesignError('path_outside_root', 'Path escapes the registered root');
  return current;
}
export function isMissing(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'; }
export async function projectEntries(directory: string, budget?: ProjectReadBudget) {
  const entries = [];
  const names = new Set<string>();
  for await (const entry of await opendir(directory)) {
    budget?.entries();
    const folded = caseFold(entry.name.normalize('NFC'));
    if (names.has(folded)) throw new DesignError('source_conflict', 'Project paths must be unique ignoring filename case');
    names.add(folded);
    entries.push(entry);
  }
  return entries;
}
export async function readProjectBytes(root: string, relative: string, internal = false, expectedSize?: number, budget?: ProjectReadBudget, designSystemRoot?: string): Promise<Buffer> {
  return readProjectFile(root, relative, { internal, expectedSize, budget, designSystemRoot }, bytes => bytes);
}

async function validateFileLocation(root: string, relative: string, options: ResolveProjectPathOptions, requireCanonicalRoot?: boolean): Promise<{ filename: string; canonicalPath: string }> {
  assertRelativePath(relative, options.internal);
  if (!options.internal && isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'Private project paths are not source files', { path: relative });
  const { canonicalRoot, targetRelative } = await resolveTargetRoot(root, relative, options);
  if (requireCanonicalRoot && canonicalRoot !== root) throw new DesignError('symlink_escape', 'Verified file root changed');
  const canonicalPath = path.join(canonicalRoot, targetRelative);
  // An unchanged canonical path has no symlink segments. On a mismatch use the
  // segment walk to retain the original missing-file and forbidden-link errors.
  if (await realpath(canonicalPath).catch(() => undefined) === canonicalPath) return { filename: canonicalPath, canonicalPath };
  return { filename: await resolveProjectPath(root, relative, options), canonicalPath };
}

export async function readProjectFile<T>(root: string, relative: string, options: ResolveProjectPathOptions & {
  expectedSize?: number;
  requireCanonicalRoot?: boolean;
  fileAdmission?: ProjectFileAdmission;
  memo?: { cache: FileCache; key: object | string; weight?: number | ((value: T) => number) };
}, derive: (bytes: Buffer) => T): Promise<T> {
  const { internal = false, expectedSize, budget, designSystemRoot } = options;
  const memo = budget ? undefined : options.memo;
  const location = memo || options.requireCanonicalRoot ? await validateFileLocation(root, relative, options, options.requireCanonicalRoot) : undefined;
  const filename = location?.filename ?? await resolveProjectPath(root, relative, options);
  // Reject a FIFO swapped in after path/listing checks without waiting for a writer.
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new DesignError('forbidden_path', 'Only ordinary files can be read');
    if (!memo && !internal && !budget && expectedSize === undefined) {
      if (designSystemRoot && isDesignSystemPath(relative)) {
        const canonicalDsRoot = await validateCanonicalDirectory(designSystemRoot, { requireCanonical: true });
        const expected = path.join(canonicalDsRoot, relative.slice('design-system/'.length));
        if (await realpath(filename) !== expected) throw new DesignError('symlink_escape', 'Design system file location changed');
      }
      return derive(await handle.readFile());
    }
    // Recheck containment and the opened inode before allocating for a saved member.
    const expectedPath = location?.canonicalPath ?? await resolveTargetRoot(root, relative, options)
      .then(({ canonicalRoot, targetRelative }) => path.join(canonicalRoot, targetRelative));
    if (await realpath(filename) !== expectedPath) throw new DesignError('symlink_escape', 'Saved file location changed');
    const current = await lstat(filename, { bigint: true });
    if (current.dev !== stat.dev || current.ino !== stat.ino) throw new DesignError('symlink_escape', 'Saved file was replaced');
    const size = Number(stat.size);
    budget?.file(size, options.fileAdmission);
    if (!Number.isSafeInteger(size) || (expectedSize !== undefined && size !== expectedSize)) throw new DesignError('snapshot_unavailable', 'Saved member size changed');
    const cached = memo?.cache.read<T>(filename, current, memo.key);
    if (cached) return cached.value;
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < bytes.length) {
      budget?.check();
      const length = budget ? Math.min(bytes.length - offset, 64 * 1024) : bytes.length - offset;
      const { bytesRead } = await handle.read(bytes, offset, length, offset);
      if (!bytesRead) throw new DesignError('snapshot_unavailable', 'Saved member was truncated');
      offset += bytesRead;
    }
    budget?.check();
    const after = await handle.stat({ bigint: true });
    if (after.size !== stat.size) throw new DesignError('snapshot_unavailable', 'Saved member size changed');
    const value = derive(bytes);
    if (memo) memo.cache.write(filename, stat, after, memo.key, value, typeof memo.weight === 'function' ? memo.weight(value) : memo.weight);
    return value;
  } finally { await handle.close(); }
}

export async function assertProjectFile(root: string, relative: string, designSystemRoot?: string): Promise<void> {
 const filename = await resolveProjectPath(root, relative, { designSystemRoot });
 const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
 try {
  if (!(await handle.stat()).isFile()) throw new DesignError('forbidden_path', 'Only ordinary files can be read');
  if (await realpath(filename) !== filename) throw new DesignError('symlink_escape', 'Project file location changed');
 } finally { await handle.close(); }
}

/** Dual-root resolver binding a project root with an optional external design-system root. */
export class ProjectPathResolver {
  constructor(readonly projectRoot: string, readonly designSystemRoot?: string) {}
  routesToDesignSystem(relative: string): boolean {
    return Boolean(this.designSystemRoot) && isDesignSystemPath(relative);
  }
  resolve(relative: string, options: Omit<ResolveProjectPathOptions, 'designSystemRoot'> = {}): Promise<string> {
    return resolveProjectPath(this.projectRoot, relative, { ...options, designSystemRoot: this.designSystemRoot });
  }
  readBytes(relative: string, internal = false, expectedSize?: number, budget?: ProjectReadBudget): Promise<Buffer> {
    return readProjectBytes(this.projectRoot, relative, internal, expectedSize, budget, this.designSystemRoot);
  }
}
export async function atomicProjectWrite(root: string, relative: string, bytes: Uint8Array | string, internal = false, check?: () => void, committed?: () => void): Promise<void> {
  const filename = await resolveProjectPath(root, relative, { internal, createParents: true });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  try {
    await resolveProjectPath(root, relative, { internal });
    if (check) {
      // Revocation and the guarded rename share one event-loop turn.
      check();
      renameSync(temporary, filename);
    } else await replaceFile(temporary, filename);
    committed?.();
  } finally { await rm(temporary, { force: true }); }
}
export function jsonText(value: unknown): string { return `${JSON.stringify(value, null, 2)}\n`; }
