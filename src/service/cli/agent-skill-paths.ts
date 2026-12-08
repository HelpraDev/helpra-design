import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmdirSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { sameFilesystemPath } from '../../project/paths.js';

export class UnsafeSkillPath extends Error {}

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}

export function skillEntry(filename: string): BigIntStats | undefined {
  try { return lstatSync(filename, { bigint: true }); }
  catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
}

export function sameSkillEntry(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

const noFollow = constants.O_NOFOLLOW ?? 0;
const fileReadFlags = constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0);
export const exclusiveSkillWrite = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow;
export const maxSkillBytes = 64 * 1024;

export class SkillDirectory {
  constructor(
    readonly absolute: string,
    private readonly identity: BigIntStats,
    private readonly parent?: SkillDirectory,
  ) {}

  filePath(name: string): string {
    const child = path.resolve(this.absolute, name);
    if (path.basename(name) !== name || !sameFilesystemPath(path.dirname(child), this.absolute)) throw new UnsafeSkillPath();
    return child;
  }

  verify(): void {
    this.parent?.verify();
    const current = skillEntry(this.absolute);
    if (!current?.isDirectory() || !sameSkillEntry(this.identity, current) ||
      !sameFilesystemPath(realpathSync(this.absolute), this.absolute)) throw new UnsafeSkillPath();
  }

  child(name: string, create = false): SkillDirectory | undefined {
    this.verify();
    const filename = this.filePath(name);
    let entry = skillEntry(filename);
    if (!entry && create) {
      this.verify();
      try { mkdirSync(filename, { mode: 0o700 }); }
      catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
      entry = skillEntry(filename);
      if (!entry) throw new UnsafeSkillPath();
    }
    if (!entry) return undefined;
    const directory = new SkillDirectory(filename, entry, this);
    directory.verify();
    return directory;
  }

  removeEmpty(): void {
    try {
      this.verify();
      rmdirSync(this.absolute);
    } catch (error) { if (!hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST')) throw error; }
  }
}

export class SkillDirectoryTree {
  private readonly directories = new Map<string, SkillDirectory>();

  constructor(private readonly home: string) {}

  find(segments: readonly string[], create = false): SkillDirectory | undefined {
    const root = this.directories.get(this.home) ?? this.openHome();
    let directory = root;
    for (const name of segments) {
      const absolute = path.join(directory.absolute, name);
      const child = this.directories.get(absolute) ?? directory.child(name, create);
      if (!child) return undefined;
      this.directories.set(absolute, child);
      directory = child;
    }
    directory.verify();
    return directory;
  }

  private openHome(): SkillDirectory {
    const entry = skillEntry(this.home);
    if (!entry) throw new UnsafeSkillPath();
    const home = new SkillDirectory(this.home, entry);
    home.verify();
    this.directories.set(this.home, home);
    return home;
  }
}

export type SkillLocation = { directory: SkillDirectory; name: string };
export type SkillFile = { identity: BigIntStats; bytes?: Buffer };
export type SkillSnapshot = SkillFile & { bytes: Buffer };

export function sameSkill(current: SkillFile | undefined, expected: SkillSnapshot): boolean {
  return Boolean(current?.bytes?.equals(expected.bytes) && sameSkillEntry(current.identity, expected.identity));
}

export function readSkillFile({ directory, name }: SkillLocation): SkillFile | undefined {
  directory.verify();
  const filename = directory.filePath(name);
  const entry = skillEntry(filename);
  if (!entry) {
    directory.verify();
    if (skillEntry(filename)) throw new UnsafeSkillPath();
    return undefined;
  }
  if (!entry.isFile()) throw new UnsafeSkillPath();
  const fd = openSync(filename, fileReadFlags);
  let opened: BigIntStats;
  let bytes: Buffer | undefined;
  try {
    opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameSkillEntry(entry, opened)) throw new UnsafeSkillPath();
    bytes = opened.size <= maxSkillBytes ? readBounded(fd) : undefined;
  } finally { closeSync(fd); }
  // Windows can reject replacement while the destination handle is open.
  directory.verify();
  if (!sameFilesystemPath(realpathSync(filename), filename)) throw new UnsafeSkillPath();
  const latest = skillEntry(filename);
  if (!latest?.isFile() || !sameSkillEntry(opened, latest) ||
    opened.mtimeNs !== latest.mtimeNs || opened.ctimeNs !== latest.ctimeNs || opened.size !== latest.size) throw new UnsafeSkillPath();
  return { identity: opened, bytes };
}

function readBounded(fd: number): Buffer | undefined {
  const buffer = Buffer.alloc(maxSkillBytes + 1);
  let size = 0;
  while (size < buffer.length) {
    const count = readSync(fd, buffer, size, buffer.length - size, size);
    if (!count) return buffer.subarray(0, size);
    size += count;
  }
}
