import { constants, renameSync, type BigIntStats, type Stats } from 'node:fs';
import { lstat, mkdir, open, opendir, readdir, realpath, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { caseFold } from 'unicode-case-folding';
import { randomUUID, createHash } from 'node:crypto';
import type { RevisionFile } from '../contracts/project.js';
import type { FileCache } from './file-cache.js';
import type { ProjectFileAdmission, ProjectReadBudget } from '../contracts/project-read.types.js';
import { DesignError, relativePathSchema } from '../contracts/common.js';
import { liveTopologyConflict } from './live-topology-inventory.js';

export const MAX_PROJECT_SOURCE_BYTES = 64 * 1024 * 1024;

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

export async function entryStat(filename: string): Promise<Stats | undefined> {
  try { return await lstat(filename); }
  catch (error) { if (!isMissing(error)) throw error; }
}

export async function canonicalLocation(directory: string): Promise<string> {
  try { return await realpath(directory); }
  catch (error) {
    const parent = path.dirname(directory);
    if (!isMissing(error) || parent === directory) throw error;
    return path.join(await canonicalLocation(parent), path.basename(directory));
  }
}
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
export async function readProjectBytes(
  root: string,
  relative: string,
  internal = false,
  expectedSize?: number,
  budget?: ProjectReadBudget,
  designSystemRoot?: string,
  memo?: { cache: FileCache; key: object | string; weight?: number | ((value: Buffer) => number); verify?: (bytes: Buffer) => void },
  signal?: AbortSignal,
  knownLiveMember?: boolean,
): Promise<Buffer> {
  return readProjectFile(
    root,
    relative,
    {
      internal,
      expectedSize,
      signal, knownLiveMember,
      budget,
      designSystemRoot,
      ...(memo ? { memo: { cache: memo.cache, key: memo.key, ...(memo.weight !== undefined ? { weight: memo.weight } : {}) } } : {}),
    },
    bytes => {
      memo?.verify?.(bytes);
      return bytes;
    },
  );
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

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
    left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

type FileVerificationOptions = ResolveProjectPathOptions & {
  signal?: AbortSignal;
  expectedSize?: number;
  maxBytes?: number;
  requireCanonicalRoot?: boolean;
  onStat?: (filename: string, stat: BigIntStats | null) => void;
};

type ProjectFileOptions<T> = FileVerificationOptions & {
  fileAdmission?: ProjectFileAdmission;
  admitBytes?: (size: number) => void;
  knownLiveMember?: boolean;
  memo?: { cache: FileCache; key: object | string; weight?: number | ((value: T) => number) };
};

export async function readProjectFile<T>(root: string, relative: string, options: ProjectFileOptions<T>, derive: (bytes: Buffer) => T): Promise<T> {
  return readProjectFileHandle(root, relative, options, async (handle, size) => {
    if (size === undefined) return handle.readFile(options.signal ? { signal: options.signal } : undefined);
    const bytes = Buffer.alloc(size);
    await readFileContents(handle, bytes, size, options);
    return bytes;
  }, derive).catch(async error => {
    options.signal?.throwIfAborted();
    if (!options.internal && options.knownLiveMember) {
      if (isMissing(error)) {
        // An ENOENT from realpath can also mean a dangling symlink replaced
        // this member. Walk the path again before classifying it as an edit.
        await resolveProjectPath(root, relative, options).catch(pathError => {
          if (!isMissing(pathError)) throw pathError;
        });
        throw liveTopologyConflict(relative);
      }
      if (error instanceof DesignError && error.code === 'snapshot_unavailable') throw liveTopologyConflict(relative);
      if (error instanceof Error && 'code' in error && error.code === 'ELOOP') {
        throw new DesignError('symlink_escape', 'Source file became a symbolic link', { path: relative });
      }
    }
    throw error;
  });
}

export function digestProjectFile(root: string, relative: string,
  options: FileVerificationOptions & ({ expectedSize: number } | { maxBytes: number }),
  copyChunk?: (bytes: Buffer) => Promise<void>): Promise<{ hash: string; size: number }> {
  return readProjectFileHandle(root, relative, options, async (handle, size) => {
    if (size === undefined) throw new DesignError('snapshot_unavailable', 'Source size was not verified');
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(Math.min(size, 64 * 1024));
    await readFileContents(handle, chunk, size, options, bytes => {
      hash.update(bytes);
      return copyChunk?.(bytes);
    });
    return { hash: `sha256:${hash.digest('hex')}`, size };
  }, member => member, true);
}

export async function verifyProjectFileDigest(root: string, relative: string, member: Readonly<RevisionFile>,
  options: ResolveProjectPathOptions & { signal?: AbortSignal }, consume?: (chunk: Buffer) => Promise<void>): Promise<void> {
  const unavailable = () => new DesignError('snapshot_unavailable', 'Revision member integrity check failed', { path: member.path });
  if (member.size > MAX_PROJECT_SOURCE_BYTES) throw unavailable();
  const { hash } = await digestProjectFile(root, relative, { ...options, expectedSize: member.size }, consume).catch(error => {
    options.signal?.throwIfAborted();
    if (error instanceof DesignError && error.code === 'resource_limit') throw error;
    throw unavailable();
  });
  if (hash !== member.hash) throw unavailable();
}

async function readFileContents(handle: FileHandle, buffer: Buffer, size: number,
  { budget, signal }: FileVerificationOptions, consume?: (chunk: Buffer) => void | Promise<void>): Promise<void> {
  let offset = 0;
  while (offset < size) {
    budget?.check();
    signal?.throwIfAborted();
    const length = Math.min(size - offset, buffer.length, budget || signal ? 64 * 1024 : Infinity);
    const { bytesRead } = await handle.read(buffer, consume ? 0 : offset, length, offset);
    if (!bytesRead) throw new DesignError('snapshot_unavailable', 'Saved member was truncated');
    if (consume) await consume(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
}

async function readProjectFileHandle<Source, T>(root: string, relative: string, options: ProjectFileOptions<T>,
  read: (handle: FileHandle, size?: number) => Promise<Source>, derive: (source: Source) => T, streamed = false): Promise<T> {
  const { internal = false, expectedSize, maxBytes, budget, designSystemRoot, onStat, signal, admitBytes } = options;
  signal?.throwIfAborted();
  const memo = budget ? undefined : options.memo;
  const location = memo || options.requireCanonicalRoot ? await validateFileLocation(root, relative, options, options.requireCanonicalRoot) : undefined;
  const filename = location?.filename ?? await resolveProjectPath(root, relative, options);
  signal?.throwIfAborted();
  // Reject a FIFO swapped in after path/listing checks without waiting for a writer.
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    signal?.throwIfAborted();
    if (!stat.isFile()) throw new DesignError('forbidden_path', 'Only ordinary files can be read');
    if (!streamed && !memo && !internal && !budget && !admitBytes && !options.knownLiveMember && expectedSize === undefined && maxBytes === undefined) {
      if (designSystemRoot && isDesignSystemPath(relative)) {
        const canonicalDsRoot = await validateCanonicalDirectory(designSystemRoot, { requireCanonical: true });
        const expected = path.join(canonicalDsRoot, relative.slice('design-system/'.length));
        if (await realpath(filename) !== expected) throw new DesignError('symlink_escape', 'Design system file location changed');
      }
      const source = await read(handle);
      if (onStat) {
        const after = await handle.stat({ bigint: true });
        onStat(filename, sameFileIdentity(stat, after) ? after : null);
      }
      return derive(source);
    }
    // Recheck containment and the opened inode before allocating for a saved member.
    const expectedPath = location?.canonicalPath ?? await resolveTargetRoot(root, relative, options)
      .then(({ canonicalRoot, targetRelative }) => path.join(canonicalRoot, targetRelative));
    if (await realpath(filename) !== expectedPath) throw new DesignError('symlink_escape', 'Saved file location changed');
    const current = await lstat(filename, { bigint: true });
    if (current.dev !== stat.dev || current.ino !== stat.ino) {
      if (!internal && options.knownLiveMember && current.dev === stat.dev && current.isFile()) throw liveTopologyConflict(relative);
      throw new DesignError('symlink_escape', 'Opened file was replaced', { path: relative });
    }
    const size = Number(stat.size);
    admitBytes?.(size);
    if (maxBytes !== undefined && size > maxBytes) throw new DesignError('resource_limit', 'Project file exceeds its byte limit', { path: relative });
    // Streaming only charges the entry and elapsed work. Callers bound the file size.
    if (streamed) budget?.entries();
    else budget?.file(size, options.fileAdmission);
    if (!Number.isSafeInteger(size) || (expectedSize !== undefined && size !== expectedSize)) throw new DesignError('snapshot_unavailable', 'Saved member size changed');
    // Require the opened FD fingerprint to match the path stat before accepting a cached value.
    const cached = memo && sameFileIdentity(stat, current) ? memo.cache.read<T>(filename, current, memo.key) : undefined;
    if (cached) {
      signal?.throwIfAborted();
      onStat?.(filename, current);
      return cached.value;
    }
    const source = await read(handle, size);
    budget?.check();
    const after = await handle.stat({ bigint: true });
    const stable = sameFileIdentity(stat, after);
    if (!stable) {
      onStat?.(filename, null);
      // Reject unstable reads (including same-size in-place rewrites) before deriving cached/internal/pinned data.
      if (streamed || after.size !== stat.size || memo || internal || expectedSize !== undefined || maxBytes !== undefined) {
        throw new DesignError('snapshot_unavailable', after.size !== stat.size ? 'Saved member size changed' : 'Saved member changed during read');
      }
    } else {
      onStat?.(filename, after);
    }
    signal?.throwIfAborted();
    const value = derive(source);
    if (memo && stable) memo.cache.write(filename, stat, after, memo.key, value, typeof memo.weight === 'function' ? memo.weight(value) : memo.weight);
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
  try {
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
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

export async function syncDirectory(directory: string): Promise<void> {
  // Node cannot open a directory handle for fsync on Windows.
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
