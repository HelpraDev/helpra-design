import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, rename, rmdir, stat, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MaintenanceBudget } from '../shared/maintenance-budget.js';
import { DesignError } from '../contracts/common.js';
import type { RevisionFile } from '../contracts/project.js';
import { isMissing, sameFilesystemPath, verifyProjectFileDigest } from './paths.js';

type FirstRemoval = (remove: () => Promise<void>) => Promise<void>;

export interface DirectoryIdentity { dev: string; ino: string }
export interface CheckpointDirectoryPort {
  readonly path: string;
  assertBound(): Promise<void>;
  member(name: string): string;
  identity(name: string): Promise<DirectoryIdentity>;
  read(name: string, file: string, expected: DirectoryIdentity, maxBytes: number): Promise<Buffer>;
  verifyFiles(name: string, expected: DirectoryIdentity, files: readonly RevisionFile[]): Promise<void>;
  detach(name: string, expected: DirectoryIdentity): Promise<string>;
  restore(quarantine: string, name: string, expected: DirectoryIdentity): Promise<void>;
  retire(quarantine: string, expected: DirectoryIdentity): Promise<string>;
  discard(name: string, expected: DirectoryIdentity, firstRemoval?: FirstRemoval): Promise<void>;
}
export const directoryIdentity = (stat: { dev: bigint; ino: bigint }): DirectoryIdentity =>
  ({ dev: String(stat.dev), ino: String(stat.ino) });
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const changed = () => new DesignError('symlink_escape', 'Checkpoint directory identity changed during maintenance');
const same = (left: DirectoryIdentity, right: DirectoryIdentity) => left.dev === right.dev && left.ino === right.ino;
const fdPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;
const childPath = (parent: FileHandle, name: string) => path.join(fdPath(parent), name);

async function identity(filename: string): Promise<DirectoryIdentity> {
  const stat = await lstat(filename, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw changed();
  return directoryIdentity(stat);
}

export async function registeredDirectoryIdentity(root: string) {
  if (!sameFilesystemPath(await realpath(root), root)) throw changed();
  return identity(root);
}

function leaf(name: string) {
  if (name === '.' || name === '..' || path.basename(name) !== name || !name) throw changed();
  return name;
}

/** Hold each ancestor open so namespace substitutions never redirect a destructive syscall. */
export async function withCheckpointDirectories<T>(root: string, expected: DirectoryIdentity, action: (history: CheckpointDirectoryPort) => Promise<T>): Promise<T | undefined> {
  // Without an OS-bound directory handle, leave history intact and defer automatic admission.
  if (process.platform !== 'linux') throw new DesignError('export_storage_busy', 'Handle-relative checkpoint rotation is unavailable');
  if (!same(expected, await registeredDirectoryIdentity(root))) throw changed();
  const top = await open(root, directoryFlags);
  const handles = [top];
  try {
    if (!same(expected, directoryIdentity(await top.stat({ bigint: true })))) throw changed();
    const descriptor = await stat(fdPath(top), { bigint: true }).catch(error => {
      throw new DesignError('export_storage_busy', 'Handle-relative checkpoint rotation is unavailable', { cause: error });
    });
    if (!same(expected, directoryIdentity(descriptor))) throw changed();
    const system = await open(childPath(top, '.system'), directoryFlags).catch(error => { if (!isMissing(error)) throw error; });
    if (!system) return;
    handles.push(system);
    const history = await open(childPath(system, 'history'), directoryFlags).catch(error => { if (!isMissing(error)) throw error; });
    if (!history) return;
    handles.push(history);
    const systemIdentity = directoryIdentity(await system.stat({ bigint: true }));
    const historyIdentity = directoryIdentity(await history.stat({ bigint: true }));
    if (systemIdentity.dev !== expected.dev || historyIdentity.dev !== expected.dev) throw changed();
    const bound = async () => {
      if (!same(expected, await registeredDirectoryIdentity(root)) ||
          !same(systemIdentity, await identity(childPath(top, '.system'))) ||
          !same(historyIdentity, await identity(childPath(system, 'history')))) throw changed();
    };
    await bound();
    return await action(new CheckpointDirectories(history, historyIdentity, bound));
  } finally { for (const handle of handles.reverse()) await handle.close(); }
}

export class CheckpointDirectories {
  constructor(private readonly directory: FileHandle, private readonly filesystem: DirectoryIdentity, readonly assertBound: () => Promise<void>) {}
  get path() { return fdPath(this.directory); }
  member(name: string) { return childPath(this.directory, leaf(name)); }
  identity(name: string) { return identity(this.member(name)); }

  async read(name: string, file: string, expected: DirectoryIdentity, maxBytes: number) {
    const directory = await open(this.member(name), directoryFlags);
    try {
      if (!same(expected, directoryIdentity(await directory.stat({ bigint: true })))) throw changed();
      const member = await open(childPath(directory, leaf(file)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await member.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw changed();
        const bytes = await member.readFile();
        if (bytes.length !== info.size) throw changed();
        return bytes;
      } finally { await member.close(); }
    } finally { await directory.close(); }
  }

  async detach(name: string, expected: DirectoryIdentity) {
    const target = `pending-detached-${leaf(name)}-${randomUUID()}`;
    await this.move(name, target, expected);
    return target;
  }

  async verifyFiles(name: string, expected: DirectoryIdentity, files: readonly RevisionFile[]): Promise<void> {
    const directory = await open(this.member(name), directoryFlags);
    try {
      if (!same(expected, directoryIdentity(await directory.stat({ bigint: true })))) throw changed();
      const budget = new MaintenanceBudget();
      for (const file of files) {
        await budget.checkpoint();
        await verifyProjectFileDigest(fdPath(directory), `files/${file.path}`, file, { internal: true });
      }
      await this.assertBound();
      if (!same(expected, await this.identity(name))) throw changed();
    } finally { await directory.close(); }
  }

  restore(quarantine: string, name: string, expected: DirectoryIdentity): Promise<void> {
    return this.move(quarantine, name, expected);
  }

  async retire(quarantine: string, expected: DirectoryIdentity): Promise<string> {
    if (!quarantine.startsWith('pending-detached-')) throw changed();
    const name = quarantine.replace(/^pending-detached-/, 'pending-retired-');
    await this.move(quarantine, name, expected);
    return name;
  }

  private async move(name: string, target: string, expected: DirectoryIdentity): Promise<void> {
    await this.assertBound();
    if (!same(expected, await this.identity(name))) throw changed();
    const existing = await lstat(this.member(target)).catch(error => { if (!isMissing(error)) throw error; });
    if (existing) throw new DesignError('writer_busy', 'Checkpoint destination is already occupied');
    await rename(this.member(name), this.member(target));
    if (!same(expected, await this.identity(target))) throw changed();
  }

  async discard(name: string, expected: DirectoryIdentity, firstRemoval?: FirstRemoval): Promise<void> {
    let pending = firstRemoval;
    const remove = async (action: () => Promise<void>) => {
      if (!pending) return action();
      const guard = pending;
      pending = undefined;
      await guard(action);
    };
    await this.removeDirectory(this.directory, leaf(name), this.assertBound, expected, remove, new MaintenanceBudget());
  }

  private async removeDirectory(parent: FileHandle, name: string, ancestor: () => Promise<void>, expected: DirectoryIdentity, remove: FirstRemoval, budget: MaintenanceBudget): Promise<void> {
    const target = childPath(parent, name);
    if (expected.dev !== this.filesystem.dev) throw changed();
    const directory = await open(target, directoryFlags);
    try {
      const bound = async () => {
        await ancestor();
        if (!same(expected, await identity(target))) throw changed();
      };
      if (!same(expected, directoryIdentity(await directory.stat({ bigint: true })))) throw changed();
      const entries = await readdir(fdPath(directory), { withFileTypes: true });
      // Keep the manifest available until a partially removed quarantine can be resumed.
      entries.sort((left, right) => Number(left.name === 'manifest.json') - Number(right.name === 'manifest.json'));
      for (const entry of entries) {
        await budget.checkpoint();
        await bound();
        if (entry.isDirectory()) {
          const child = childPath(directory, entry.name);
          await this.removeDirectory(directory, entry.name, bound, await identity(child), remove, budget);
        } else {
          await remove(() => unlink(childPath(directory, entry.name)));
        }
      }
      await bound();
      await remove(() => rmdir(target));
    } finally { await directory.close(); }
  }
}
