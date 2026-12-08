import { constants } from 'node:fs';
import { mkdir, open, rename, readFile, readdir, realpath, rm, lstat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { DesignError, idSchema } from '../contracts/common.js';
import type { ReviewProject } from './project.js';
import type { WorkspaceService } from '../contracts/project.js';
import { atomicProjectWrite, readProjectBytes, resolveProjectPath } from '../project/paths.js';
import { withCheckpointRetentionLock } from '../project/snapshot-retention.js';

const pending = new Map<string, Promise<void>>();
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export function parseJson(bytes: string, label: string): unknown {
  try { return JSON.parse(bytes) as unknown; }
  catch { throw new DesignError('invalid_input', `Invalid JSON in ${label}`); }
}
export function validateId(value: string): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new DesignError('invalid_input', 'Invalid identifier');
  return parsed.data;
}

/** Review metadata deliberately does not take the source writer lease. */
export class ReviewStore {
  constructor(private readonly workspace: WorkspaceService, private readonly project?: ReviewProject) {}

  forProject(project: ReviewProject): ReviewStore {
    return new ReviewStore(this.workspace, project);
  }

  async root(workingCopyId: string): Promise<string> {
    const id = validateId(workingCopyId);
    if (this.project && this.project.workingCopyId !== id) throw new DesignError('invalid_input', 'Review context belongs to another working copy');
    const entry = this.workspace.findWorkingCopy
      ? this.workspace.findWorkingCopy(id)
      : (await this.workspace.listWorkingCopies()).find(copy => copy.workingCopyId === id);
    if (!entry) throw new DesignError('project_not_registered', 'Open this working copy before reading review data');
    if (this.project && (this.project.projectId !== entry.projectId || this.project.rootPath !== entry.rootPath)) {
      throw new DesignError('source_conflict', 'Review context differs from the registered working copy');
    }
    if (await realpath(entry.rootPath) !== entry.rootPath || !(await lstat(entry.rootPath)).isDirectory()) {
      throw new DesignError('symlink_escape', 'Registered review root changed');
    }
    return entry.rootPath;
  }

  async directory(workingCopyId: string, child?: string): Promise<string> {
    if (child && !/^[a-z-]+$/.test(child)) throw new DesignError('forbidden_path', 'Invalid review directory');
    const relative = child === 'locks' ? '.system/local/review-locks/.entry' : `.system/review/${child ? `${child}/` : ''}.entry`;
    return dirname(await resolveProjectPath(await this.root(workingCopyId), relative, { internal: true, createParents: true }));
  }

  async read(workingCopyId: string, child: string, filename: string): Promise<string> {
    const bytes = await this.readBytes(workingCopyId, child, filename);
    return Buffer.from(bytes).toString('utf8');
  }

  async readBytes(workingCopyId: string, child: string, filename: string): Promise<Uint8Array> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(filename)) throw new DesignError('forbidden_path', 'Invalid review filename');
    try { return await readProjectBytes(await this.root(workingCopyId), `.system/review/${child ? `${child}/` : ''}${filename}`, true); }
    catch (error) {
      if (hasCode(error, 'ENOENT')) throw new DesignError('missing_reference', 'Review resource was not found');
      throw error;
    }
  }

  async optional(workingCopyId: string, child: string, filename: string): Promise<unknown | undefined> {
    try { return parseJson(await this.read(workingCopyId, child, filename), filename); }
    catch (error) { if (error instanceof DesignError && error.code === 'missing_reference') return undefined; throw error; }
  }

  async write(workingCopyId: string, child: string, filename: string, bytes: string | Uint8Array | ((root: string) => Promise<string>),
    revisions?: readonly string[]): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(filename)) throw new DesignError('forbidden_path', 'Invalid review filename');
    const root = await this.root(workingCopyId);
    const save = async () => atomicProjectWrite(root, `.system/review/${child ? `${child}/` : ''}${filename}`,
      typeof bytes === 'function' ? await bytes(root) : bytes, true);
    if (child === 'threads') await withCheckpointRetentionLock(root, save, undefined, revisions);
    else await save();
  }

  async remove(workingCopyId: string, child: string, filename: string): Promise<boolean> {
    if (child && !/^[a-z-]+$/.test(child)) throw new DesignError('forbidden_path', 'Invalid review directory');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(filename)) throw new DesignError('forbidden_path', 'Invalid review filename');
    const rootReal = await this.root(workingCopyId);
    const reviewRoot = join(rootReal, '.system', 'review');
    const resolved = await resolveProjectPath(rootReal, `.system/review/${child ? `${child}/` : ''}${filename}`, { internal: true });
    let reviewRootReal: string;
    try {
      reviewRootReal = await realpath(reviewRoot);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return false;
      throw error;
    }
    if (reviewRootReal !== reviewRoot) {
      throw new DesignError('symlink_escape', 'Review root is symlinked');
    }
    const expectedParent = child ? join(reviewRootReal, child) : reviewRootReal;
    let parentReal: string;
    try {
      parentReal = await realpath(dirname(resolved));
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return false;
      throw error;
    }
    if (parentReal !== expectedParent) {
      throw new DesignError('symlink_escape', 'Review file parent escaped review root');
    }
    const targetPath = join(parentReal, filename);
    let dirHandle: Awaited<ReturnType<typeof open>> | undefined;
    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    let unlinked = false;
    try {
      dirHandle = await open(parentReal, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const dirStat = await dirHandle.stat();
      const parentLstat = await lstat(parentReal);
      if (!dirStat.isDirectory() || parentLstat.isSymbolicLink() || dirStat.dev !== parentLstat.dev || dirStat.ino !== parentLstat.ino) {
        throw new DesignError('symlink_escape', 'Review directory changed or is symlinked');
      }
      fileHandle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const fileInfo = await fileHandle.stat();
      if (!fileInfo.isFile()) {
        throw new DesignError('symlink_escape', 'Refusing to remove non-regular review file');
      }
      const targetLstat = await lstat(targetPath);
      if (targetLstat.isSymbolicLink() || !targetLstat.isFile() || targetLstat.dev !== fileInfo.dev || targetLstat.ino !== fileInfo.ino) {
        throw new DesignError('symlink_escape', 'Review file changed during removal');
      }
      const parentRecheck = await lstat(parentReal);
      if (
        parentRecheck.isSymbolicLink() ||
        parentRecheck.dev !== dirStat.dev ||
        parentRecheck.ino !== dirStat.ino ||
        await realpath(parentReal) !== expectedParent
      ) {
        throw new DesignError('symlink_escape', 'Review directory changed during removal');
      }
      await unlink(targetPath);
      unlinked = true;
      return true;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return false;
      if (hasCode(error, 'ELOOP') || hasCode(error, 'ENOTDIR')) throw new DesignError('symlink_escape', 'Refusing to remove symlinked review file');
      throw error;
    } finally {
      if (fileHandle) {
        try {
          await fileHandle.close();
        } catch {
          // Do not suppress a completed unlink or mask an earlier failure on close EIO.
        }
      }
      if (dirHandle) {
        try {
          await dirHandle.close();
        } catch {
          if (!unlinked) {
            // Preserve any earlier error; if unlink already succeeded, the file is deleted on disk.
          }
        }
      }
    }
  }

  async names(workingCopyId: string, child: string): Promise<string[]> {
    return (await readdir(await this.directory(workingCopyId, child))).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort();
  }

  async locked<T>(workingCopyId: string, threadId: string, action: () => Promise<T>): Promise<T> {
    const release = await this.acquire(workingCopyId, threadId);
    try { return await action(); } finally { await release(); }
  }

  async acquire(workingCopyId: string, lockId: string): Promise<(movedRoot?: string) => Promise<void>> {
    const lockDirectory = await this.directory(workingCopyId, 'locks');
    const key = join(lockDirectory, `${validateId(lockId)}.lock`);
    const before = pending.get(key) ?? Promise.resolve();
    let releaseQueue: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => { releaseQueue = resolve; });
    const tail = before.then(() => ready);
    pending.set(key, tail);
    await before;
    let cleanupPath: string | undefined;
    let released = false;
    const release = async (movedRoot?: string): Promise<void> => {
      if (released) return;
      released = true;
      try {
        if (cleanupPath) {
          // Unpublish the populated lock before a successor can acquire its name.
          const movedDirectory = movedRoot
            ? await resolveProjectPath(movedRoot, '.system/local/review-locks', { internal: true }) : undefined;
          const currentKey = movedDirectory ? join(movedDirectory, basename(key)) : key;
          const cleanup = movedDirectory ? join(movedDirectory, basename(cleanupPath)) : cleanupPath;
          await rename(currentKey, cleanup);
          await rm(cleanup, { recursive: true, force: true });
        }
      } finally { releaseQueue?.(); if (pending.get(key) === tail) pending.delete(key); }
    };
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          if (process.platform === 'win32') {
            // A directory rename on Windows can replace a legacy file lock.
            const existing = await lstat(key).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; });
            if (existing && !existing.isDirectory()) {
              await this.removeDeadLock(key);
              await delay(20);
              continue;
            }
          }
          // Publish a populated directory atomically; neither acquisition nor recovery exposes an empty owner record.
          const token = randomUUID();
          const temporary = join(lockDirectory, `.lock-${token}`);
          await mkdir(temporary);
          try {
            const handle = await open(join(temporary, 'owner.json'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try {
              await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
              await handle.sync();
            } finally {
              await handle.close();
            }
            await rename(temporary, key);
          } catch (error) {
            await rm(temporary, { recursive: true, force: true });
            throw error;
          }
          cleanupPath = temporary;
          return release;
        } catch (error) {
          if (!directoryCollision(error) && !hasCode(error, 'ENOTDIR')) throw error;
          await this.removeDeadLock(key);
          await delay(20);
        }
      }
      throw new DesignError('thread_conflict', 'Another review writer is updating this project; retry');
    } catch (error) { await release(); throw error; }
  }

  private async removeDeadLock(path: string): Promise<void> {
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new DesignError('symlink_escape', 'Invalid review lock');
      if (stat.isFile()) {
        const legacyPid = Number(await readFile(path, 'utf8'));
        if (Number.isSafeInteger(legacyPid) && legacyPid > 0) {
          try { process.kill(legacyPid, 0); return; } catch (error) { if (!hasCode(error, 'ESRCH')) return; }
        }
        // Recover the old interrupted-file format. A directory lock cannot replace the retired file.
        const retired = `${path}.retired-${stat.dev}-${stat.ino}`;
        await mkdir(retired, { recursive: true });
        try { await rename(path, join(retired, 'owner')); }
        catch (error) { if (!['ENOENT', 'ENOTDIR', 'EISDIR'].some((code) => hasCode(error, code))) throw error; }
        return;
      }
      if (!stat.isDirectory()) throw new DesignError('invalid_input', 'Invalid review lock');
      const owner: unknown = parseJson(await readFile(join(path, 'owner.json'), 'utf8'), 'review lock');
      if (typeof owner !== 'object' || owner === null || !('pid' in owner) || typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || !('token' in owner) || typeof owner.token !== 'string' || !/^[a-f0-9-]{36}$/.test(owner.token)) throw new DesignError('invalid_input', 'Review lock ownership is corrupt');
      try { process.kill(owner.pid, 0); }
      catch (error) {
        if (!hasCode(error, 'ESRCH')) return;
        // Keep the nonempty tombstone: another reaper holding this old token cannot rename a new live lock over it.
        try { await rename(path, `${path}.retired-${owner.token}`); }
        catch (renameError) { if (!hasCode(renameError, 'ENOENT') && !directoryCollision(renameError)) throw renameError; }
      }
    } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
  }

}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function directoryCollision(error: unknown): boolean {
  return hasCode(error, 'EEXIST') || hasCode(error, 'ENOTEMPTY') ||
    (process.platform === 'win32' && error instanceof Error &&
      'syscall' in error && error.syscall === 'rename' && hasCode(error, 'EPERM'));
}
