import type { BigIntStats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { localComponentDirs } from '../contracts/project-component-dirs.js';
import type { Manifest, RevisionFile } from '../contracts/project.js';
import { isDesignSystemPath, isForbiddenSourcePath, isMissing } from './paths.js';

const RACY_NS = 200_000_000n;
const BATCH_SIZE = 32;

const OPTIONAL_ROOT_FILES = [
  'tweaks.json',
  'design.graph.json',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
] as const;

export interface LiveCacheVerification {
  readonly root: string;
  readonly designSystemRoot?: string;
  readonly files: ReadonlyArray<readonly [string, string]>;
  readonly dirs: ReadonlyArray<readonly [string, string]>;
  readonly missing: readonly string[];
}

export interface LiveScanTrace {
  readonly visitedDirs: Map<string, string>;
  readonly visitedMissing: Set<string>;
  readonly derivedFiles: Map<string, string>;
  readonly readFiles: Map<string, string>;
  racy: boolean;
  conflict: boolean;
}

export function createLiveScanTrace(): LiveScanTrace {
  return {
    visitedDirs: new Map(),
    visitedMissing: new Set(),
    derivedFiles: new Map(),
    readFiles: new Map(),
    racy: false,
    conflict: false,
  };
}

export function markLiveTraceConflict(trace: LiveScanTrace): void {
  trace.conflict = true;
}

export function recordLiveTraceFile(
  trace: LiveScanTrace,
  kind: 'derived' | 'read',
  nowNs: bigint,
  filename: string,
  stat: BigIntStats | null,
): void {
  if (!stat) {
    trace.conflict = true;
    return;
  }
  if (isLiveStatRacy(nowNs, stat)) trace.racy = true;
  const stamp = liveStatStamp(stat);
  const map = kind === 'derived' ? trace.derivedFiles : trace.readFiles;
  const previous = map.get(filename);
  if (previous !== undefined && previous !== stamp) trace.conflict = true;
  else map.set(filename, stamp);
}

export function recordLiveTraceDir(
  trace: LiveScanTrace,
  nowNs: bigint,
  filename: string,
  stat: BigIntStats,
): void {
  if (isLiveStatRacy(nowNs, stat)) trace.racy = true;
  const stamp = liveStatStamp(stat);
  const previous = trace.visitedDirs.get(filename);
  if (previous !== undefined && previous !== stamp) trace.conflict = true;
  else trace.visitedDirs.set(filename, stamp);
}

/**
 * Returns true if any file read during topology or dependency derivation changed
 * before the revision digest read pass, or if a missing/unstable conflict occurred.
 */
export function hasLiveTraceConflict(trace: LiveScanTrace): boolean {
  if (trace.conflict) return true;
  for (const [abs, derivedStamp] of trace.derivedFiles) {
    const digestStamp = trace.readFiles.get(abs);
    if (digestStamp !== undefined && digestStamp !== derivedStamp) return true;
  }
  for (const abs of trace.visitedMissing) {
    if (trace.derivedFiles.has(abs) || trace.readFiles.has(abs) || trace.visitedDirs.has(abs)) return true;
  }
  return false;
}

export function liveStatStamp(stat: {
  dev: bigint;
  ino: bigint;
  mode: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function isLiveStatRacy(nowNs: bigint, stat: { mtimeNs: bigint; ctimeNs: bigint }): boolean {
  return nowNs - stat.mtimeNs <= RACY_NS || nowNs - stat.ctimeNs <= RACY_NS;
}

function resolveMemberAbsolute(root: string, relative: string, designSystemRoot?: string): string {
  if (designSystemRoot && isDesignSystemPath(relative)) {
    const sub = relative === 'design-system' ? '' : relative.slice('design-system/'.length);
    return sub ? path.join(designSystemRoot, sub) : designSystemRoot;
  }
  return path.join(root, relative);
}

function collectAncestorDirs(base: string, targetFile: string, out: Set<string>): void {
  out.add(base);
  let current = path.dirname(targetFile);
  while (current !== base && current.startsWith(`${base}${path.sep}`)) {
    out.add(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function runBatched<T, R>(items: readonly T[], fn: (item: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    signal?.throwIfAborted();
    results.push(...(await Promise.all(items.slice(i, i + BATCH_SIZE).map(fn))));
  }
  signal?.throwIfAborted();
  return results;
}

async function collectDescendantDirs(
  baseDir: string,
  relPrefix: string,
  nowNs: bigint,
  outDirs: Map<string, string>,
): Promise<boolean> {
  const pending: Array<{ abs: string; rel: string }> = [{ abs: baseDir, rel: relPrefix }];
  while (pending.length) {
    const batch = pending.splice(0, BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async ({ abs, rel }) => {
        try {
          const s = await lstat(abs, { bigint: true });
          if (s.isSymbolicLink() || !s.isDirectory() || isLiveStatRacy(nowNs, s)) return null;
          outDirs.set(abs, liveStatStamp(s));
          const entries = await readdir(abs, { withFileTypes: true });
          const next: Array<{ abs: string; rel: string }> = [];
          for (const entry of entries) {
            const childRel = rel ? `${rel}/${entry.name}` : entry.name;
            if (isForbiddenSourcePath(childRel) || childRel === 'exports' || childRel.startsWith('exports/')) continue;
            if (entry.isSymbolicLink()) return null;
            if (entry.isDirectory()) next.push({ abs: path.join(abs, entry.name), rel: childRel });
          }
          return next;
        } catch {
          return null;
        }
      }),
    );
    for (const children of results) {
      if (!children) return false;
      pending.push(...children);
    }
  }
  return true;
}

/**
 * Builds a live-cache verification snapshot directly from stat stamps captured during
 * source discovery and digest reads, then verifies it against the current tree before
 * allowing publication into the cache.
 */
export async function buildLiveVerificationFromTrace(
  root: string,
  trace: LiveScanTrace,
  revisionFiles: readonly RevisionFile[],
  designSystemRoot?: string,
  signal?: AbortSignal,
): Promise<LiveCacheVerification | undefined> {
  signal?.throwIfAborted();
  if (trace.racy || hasLiveTraceConflict(trace)) return undefined;
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const verifiedFiles: (readonly [string, string])[] = [];
  const extraDirs = new Set<string>([root]);
  if (designSystemRoot) extraDirs.add(designSystemRoot);

  for (const file of revisionFiles) {
    const abs = resolveMemberAbsolute(root, file.path, designSystemRoot);
    const stamp = trace.readFiles.get(abs);
    if (!stamp) return undefined;
    const derivedStamp = trace.derivedFiles.get(abs);
    if (derivedStamp !== undefined && derivedStamp !== stamp) return undefined;
    verifiedFiles.push([abs, stamp] as const);
    const base = designSystemRoot && isDesignSystemPath(file.path) ? designSystemRoot : root;
    collectAncestorDirs(base, abs, extraDirs);
  }
  for (const [abs, derivedStamp] of trace.derivedFiles) {
    if (trace.readFiles.get(abs) !== derivedStamp) return undefined;
  }

  const verifiedDirMap = new Map<string, string>(trace.visitedDirs);
  const missingDirsToStat = [...extraDirs].filter((abs) => !verifiedDirMap.has(abs));
  if (missingDirsToStat.length) {
    const extraStats = await runBatched(missingDirsToStat, async (abs): Promise<readonly [string, string] | null> => {
      try {
        const s = await lstat(abs, { bigint: true });
        if (s.isSymbolicLink() || !s.isDirectory() || isLiveStatRacy(nowNs, s)) return null;
        return [abs, liveStatStamp(s)] as const;
      } catch {
        return null;
      }
    }, signal);
    for (const item of extraStats) {
      if (!item) return undefined;
      verifiedDirMap.set(item[0], item[1]);
    }
  }

  const missingSet = new Set<string>(trace.visitedMissing);
  missingSet.add(path.join(root, '.system', 'local', 'source.lock'));

  const verification: LiveCacheVerification = {
    root,
    ...(designSystemRoot ? { designSystemRoot } : {}),
    files: verifiedFiles,
    dirs: [...verifiedDirMap.entries()],
    missing: [...missingSet],
  };

  // Re-verify against the live tree before publishing so any edit that raced the scan
  // invalidates publication instead of pairing an old digest with a newer stat.
  const stillCurrent = await verifyLiveSnapshot(root, verification, designSystemRoot, signal);
  return stillCurrent ? verification : undefined;
}

/**
 * Captures an exact filesystem stat snapshot of every file, directory (including empty
 * descendant directories under declared roots), and checked optional path contributing
 * to a live revision. Returns undefined if any entry was modified within RACY_NS (200ms).
 */
export async function captureLiveVerification(
  root: string,
  revisionFiles: readonly RevisionFile[],
  manifest: Manifest,
  designSystemRoot?: string,
): Promise<LiveCacheVerification | undefined> {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const filePaths = new Set<string>();
  const dirPaths = new Set<string>([root]);
  if (designSystemRoot) dirPaths.add(designSystemRoot);

  const presentRelatives = new Set<string>();
  for (const file of revisionFiles) {
    presentRelatives.add(file.path);
    const abs = resolveMemberAbsolute(root, file.path, designSystemRoot);
    filePaths.add(abs);
    const base = designSystemRoot && isDesignSystemPath(file.path) ? designSystemRoot : root;
    collectAncestorDirs(base, abs, dirPaths);
  }

  const optionalRoots = new Set<string>([
    'design-system',
    'components',
    'canvases',
    'catalog-provenance',
    ...manifest.sourceRoots,
    ...manifest.assetRoots,
    ...localComponentDirs(manifest.componentDirs),
  ]);
  const rootDirsToWalk: Array<{ abs: string; rel: string }> = [];
  const missing: string[] = [];
  const rootProbeList = [...optionalRoots];
  const probeResults = await runBatched(rootProbeList, async (rel): Promise<{ status: 'missing' | 'dir' | 'skip' | 'abort'; abs: string; rel: string }> => {
    const abs = resolveMemberAbsolute(root, rel, designSystemRoot);
    try {
      const s = await lstat(abs, { bigint: true });
      if (s.isSymbolicLink() || isLiveStatRacy(nowNs, s)) return { status: 'abort', abs, rel };
      if (s.isDirectory()) return { status: 'dir', abs, rel };
      return { status: 'skip', abs, rel };
    } catch (error) {
      return { status: isMissing(error) ? 'missing' : 'abort', abs, rel };
    }
  });
  for (const item of probeResults) {
    if (item.status === 'abort') return undefined;
    if (item.status === 'dir') rootDirsToWalk.push({ abs: item.abs, rel: item.rel });
    else if (item.status === 'missing') missing.push(item.abs);
  }

  const missingCandidates: string[] = [path.join(root, '.system', 'local', 'source.lock')];
  for (const rel of OPTIONAL_ROOT_FILES) {
    if (!presentRelatives.has(rel)) missingCandidates.push(path.join(root, rel));
  }

  const fileList = [...filePaths];
  const fileResults = await runBatched(fileList, async (abs): Promise<readonly [string, string] | null> => {
    try {
      const s = await lstat(abs, { bigint: true });
      if (s.isSymbolicLink() || !s.isFile() || isLiveStatRacy(nowNs, s)) return null;
      return [abs, liveStatStamp(s)] as const;
    } catch {
      return null;
    }
  });
  const verifiedFiles: (readonly [string, string])[] = [];
  for (const item of fileResults) {
    if (!item) return undefined;
    verifiedFiles.push(item);
  }

  const missingCheck = await runBatched(missingCandidates, async (abs): Promise<'missing' | 'abort'> => {
    try {
      await lstat(abs);
      return 'abort';
    } catch (error) {
      return isMissing(error) ? 'missing' : 'abort';
    }
  });
  for (let i = 0; i < missingCandidates.length; i++) {
    const abs = missingCandidates[i];
    if (missingCheck[i] === 'abort' || !abs) return undefined;
    missing.push(abs);
  }

  const verifiedDirMap = new Map<string, string>();
  for (const item of rootDirsToWalk) {
    if (!(await collectDescendantDirs(item.abs, item.rel, nowNs, verifiedDirMap))) return undefined;
  }

  const remainingDirs = [...dirPaths].filter((abs) => !verifiedDirMap.has(abs));
  const dirResults = await runBatched(remainingDirs, async (abs): Promise<readonly [string, string] | null> => {
    try {
      const s = await lstat(abs, { bigint: true });
      if (s.isSymbolicLink() || !s.isDirectory() || isLiveStatRacy(nowNs, s)) return null;
      return [abs, liveStatStamp(s)] as const;
    } catch {
      return null;
    }
  });
  for (const item of dirResults) {
    if (!item) return undefined;
    verifiedDirMap.set(item[0], item[1]);
  }

  return {
    root,
    ...(designSystemRoot ? { designSystemRoot } : {}),
    files: verifiedFiles,
    dirs: [...verifiedDirMap.entries()],
    missing,
  };
}

/**
 * Verifies in parallel that every file, directory, and missing optional path
 * still has the exact same inode/mtime/ctime/size and canonical roots.
 */
export async function verifyLiveSnapshot(
  root: string,
  verification: LiveCacheVerification,
  designSystemRoot?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (verification.root !== root || verification.designSystemRoot !== designSystemRoot) return false;
  try {
    if ((await realpath(root)) !== root) return false;
    if (designSystemRoot && (await realpath(designSystemRoot)) !== designSystemRoot) return false;
  } catch {
    return false;
  }
  const nowNs = BigInt(Date.now()) * 1_000_000n;

  const dirChecks = await runBatched(verification.dirs, async ([abs, expected]) => {
    try {
      const s = await lstat(abs, { bigint: true });
      return !s.isSymbolicLink() && s.isDirectory() && !isLiveStatRacy(nowNs, s) && liveStatStamp(s) === expected;
    } catch {
      return false;
    }
  }, signal);
  if (dirChecks.some((ok) => !ok)) return false;

  const fileChecks = await runBatched(verification.files, async ([abs, expected]) => {
    try {
      const s = await lstat(abs, { bigint: true });
      return !s.isSymbolicLink() && s.isFile() && !isLiveStatRacy(nowNs, s) && liveStatStamp(s) === expected;
    } catch {
      return false;
    }
  }, signal);
  if (fileChecks.some((ok) => !ok)) return false;

  const missingChecks = await runBatched(verification.missing, async (abs) => {
    try {
      await lstat(abs);
      return false;
    } catch (error) {
      return isMissing(error);
    }
  }, signal);
  return !missingChecks.some((ok) => !ok);
}
