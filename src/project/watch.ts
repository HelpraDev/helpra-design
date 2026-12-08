import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { verifiedSourceChange } from './verified-source-change.js';
import { watch, type FSWatcher } from 'chokidar';
import type { WorkspaceEvent, RevisionRecord } from '../contracts/project.js';
import { DesignError } from '../contracts/common.js';
import { isForbiddenSourcePath, isMissing, resolveProjectPath } from './paths.js';

export type WrittenFileStat = { readonly path: string; readonly removed: true } | {
  readonly removed?: false;
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

const SUPPRESS_TTL_MS = 5_000;

/** External editor batches are settled twice; invalid drafts never become successful renders. */
export function watchProject(options: {
  root: string;
  designSystemRoot?: string;
  workingCopyId: string;
  revision: () => Promise<RevisionRecord>;
  artboardIds: () => Promise<string[]>;
  emit: (event: WorkspaceEvent) => void;
  onExternalChange?: (relative: string) => void;
}): { close(): Promise<void>; markWritten(revision: string | undefined, writtenFiles?: readonly WrittenFileStat[]): void } {
  let lastRevision = '';
  let lastInventory: RevisionRecord | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let running = false;
  const changed = new Set<string>();
  const suppressed = new Map<string, WrittenFileStat & { expiresAt: number }>();
  const deferred = new Map<string, ReturnType<typeof setTimeout>>();

  const sourceLocked = async (): Promise<boolean> => {
    try {
      await lstat(await resolveProjectPath(options.root, '.system/local/source.lock', { internal: true }));
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  };

  const flush = async (): Promise<void> => {
    if (closed) return;
    if (running) {
      timer = setTimeout(() => { void flush(); }, 80);
      return;
    }
    running = true;
    try {
      if (await sourceLocked()) {
        timer = setTimeout(() => { void flush(); }, 80);
        return;
      }
      const first = await options.revision();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const second = await options.revision();
      if (closed) return;
      if (await sourceLocked() || first.contentRevision !== second.contentRevision) {
        timer = setTimeout(() => { void flush(); }, 80);
        return;
      }
      if (second.contentRevision !== lastRevision) {
        const previousRevision = lastRevision;
        const change = await verifiedSourceChange(options.root, lastInventory ?? previousRevision, second);
        if (closed || previousRevision !== lastRevision) return;
        const changedPaths = [...changed];
        changed.clear();
        lastRevision = second.contentRevision;
        lastInventory = second;
        options.emit({
          type: 'project-changed',
          workingCopyId: options.workingCopyId,
          contentRevision: second.contentRevision,
          changedPaths,
          ...change,
          diagnostics: [],
        });
        options.emit({
          type: 'preview-invalidated',
          workingCopyId: options.workingCopyId,
          contentRevision: second.contentRevision,
          artboardIds: await options.artboardIds(),
        });
      } else changed.clear();
    } catch (error) {
      options.emit({
        type: 'project-changed',
        workingCopyId: options.workingCopyId,
        contentRevision: lastRevision,
        changedPaths: [...changed],
        diagnostics: [{
          code: error instanceof DesignError ? error.code : 'invalid_draft',
          message: error instanceof DesignError ? error.message : 'External source is not a complete valid project yet',
          severity: 'error',
        }],
      });
      changed.clear();
    } finally {
      running = false;
    }
  };

  const schedule = (relative: string): void => {
    changed.add(relative);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void flush(); }, 80);
  };

  const isSuppressedSelfWrite = async (relative: string, filename: string): Promise<boolean> => {
    const entry = suppressed.get(relative);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      suppressed.delete(relative);
      return false;
    }
    try {
      const stat = await lstat(filename, { bigint: true });
      if (entry !== suppressed.get(relative)) return isSuppressedSelfWrite(relative, filename);
      if (
        !entry.removed && stat.dev === entry.dev &&
        stat.ino === entry.ino &&
        stat.size === entry.size &&
        stat.mtimeNs === entry.mtimeNs
      ) {
        return true;
      }
    } catch (error) {
      if (entry !== suppressed.get(relative)) return isSuppressedSelfWrite(relative, filename);
      if (entry.removed && isMissing(error)) return true;
    }
    return false;
  };

  const onFsEvent = async (relative: string, filename: string): Promise<void> => {
    if (closed || deferred.has(relative)) return;
    try {
      // A transaction may have replaced the path but not yet reported its write.
      if (await sourceLocked()) {
        if (!closed && !deferred.has(relative)) deferred.set(relative, setTimeout(() => {
          deferred.delete(relative);
          void onFsEvent(relative, filename);
        }, 75));
        return;
      }
      if (await isSuppressedSelfWrite(relative, filename) || closed) return;
    } catch {
      if (closed) return;
    }
    options.onExternalChange?.(relative);
    schedule(relative);
  };

  const onWatchError = () => options.emit({
    type: 'project-changed',
    workingCopyId: options.workingCopyId,
    contentRevision: lastRevision,
    changedPaths: [],
    diagnostics: [{
      code: 'watcher_unavailable',
      severity: 'warning',
      message: 'Automatic refresh unavailable; reopen the project to rescan',
    }],
  });

  const relativeTo = (base: string, filename: string): string => path.relative(base, filename).split(path.sep).join('/');
  const watcher: FSWatcher = watch(options.root, {
    ignoreInitial: true,
    atomic: true,
    awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 30 },
    ignored: (filename) => {
      const relative = relativeTo(options.root, filename);
      return relative !== '' && (isForbiddenSourcePath(relative) || (relative === 'exports' || relative.startsWith('exports/')) || /\.(?:tmp|swp|log)$/.test(relative));
    },
  });
  watcher.on('all', (event, filename) => {
    // Empty directories are outside the revision inventory. Chokidar reports their files separately.
    if (event !== 'addDir') void onFsEvent(relativeTo(options.root, filename), filename);
  });
  watcher.on('error', onWatchError);

  let designSystemWatcher: FSWatcher | undefined;
  if (options.designSystemRoot) {
    const dsRoot = options.designSystemRoot;
    designSystemWatcher = watch(dsRoot, {
      ignoreInitial: true,
      atomic: true,
      awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 30 },
      ignored: (filename) => {
        const relative = relativeTo(dsRoot, filename);
        return relative !== '' && (isForbiddenSourcePath(relative) || /\.(?:tmp|swp|log)$/.test(relative));
      },
    });
    designSystemWatcher.on('all', (_event, filename) => {
      const sub = relativeTo(dsRoot, filename);
      const relative = sub ? `design-system/${sub}` : 'design-system';
      options.onExternalChange?.(relative);
      schedule(relative);
    });
    designSystemWatcher.on('error', onWatchError);
  }

  return {
    markWritten(revision, writtenFiles) {
      if (revision && revision !== lastRevision) {
        lastRevision = revision;
        lastInventory = undefined;
      }
      if (revision && !writtenFiles) changed.clear();
      for (const file of writtenFiles ?? []) changed.delete(file.path);
      const now = Date.now();
      for (const [key, value] of suppressed) {
        if (now > value.expiresAt) suppressed.delete(key);
      }
      if (writtenFiles) {
        const expiresAt = now + SUPPRESS_TTL_MS;
        for (const stat of writtenFiles) {
          suppressed.set(stat.path, { ...stat, expiresAt });
        }
      }
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const check of deferred.values()) clearTimeout(check);
      deferred.clear();
      suppressed.clear();
      await Promise.all([watcher.close(), designSystemWatcher?.close()]);
    },
  };
}
