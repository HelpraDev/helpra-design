import { constants } from 'node:fs';
import { link, mkdir, open, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DesignError } from '../contracts/common.js';
import { entryStat, hashBytes, isMissing, resolveProjectPath, syncDirectory } from './paths.js';

interface Owner { pid: number; token: string; started?: string; createdAt?: number }
type StoredOwner = Owner | { token: string };
export const sourceLockPath = '.system/local/source.lock';
const internal = { internal: true } as const;
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const detachedName = new RegExp(`^(?:pending|retired)-(\\d+)(?:-(\\d+|unknown))?-${uuid}$`, 'u');
const legacyDetachedName = new RegExp(`^stale-${uuid}$`, 'u');
const legacyOwnerGraceMs = 60_000;

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function linuxProcess(pid: number) {
  if (process.platform !== 'linux') return;
  let stat: string;
  try { stat = await readFile(`/proc/${pid}/stat`, 'utf8'); }
  catch { return; } // An inaccessible process still gets the conservative signal check.
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/u);
  const state = fields[0];
  const started = fields[19];
  if (state && started && /^\d+$/u.test(started)) return { state, started };
}

async function alive(pid: number, started?: string): Promise<boolean> {
  const os = await linuxProcess(pid);
  if (os) return os.state !== 'Z' && os.state !== 'X' && (!started || started === os.started);
  // A live PID without a readable OS start time is never evicted on age alone.
  try { process.kill(pid, 0); return true; }
  catch (error) { return !hasCode(error, 'ESRCH'); }
}

function busy(message: string): never {
  throw new DesignError('writer_busy', message);
}

function ownerKey(owner: StoredOwner): string {
  return hashBytes(owner.token).slice('sha256:'.length);
}

async function readOwner(root: string, relative: string, allowLegacy = false): Promise<StoredOwner | undefined> {
  const filename = await resolveProjectPath(root, relative, internal);
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch((error: unknown) => { if (!isMissing(error)) throw error; });
  if (!handle) return;
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.size > 4096n) return busy('Source lock owner record is invalid');
    let owner: Partial<Owner> | null = null;
    try { owner = JSON.parse(await handle.readFile('utf8')); }
    catch { /* A legacy process could have stopped during its owner write. */ }
    const pid = owner?.pid;
    const started = typeof owner?.started === 'string' && /^\d+$/u.test(owner.started) ? owner.started : undefined;
    const validPid = typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647;
    if (validPid && typeof owner?.token === 'string' && owner.token && (owner.started === undefined || started)) {
      return { pid, token: owner.token, started };
    }
    if (allowLegacy && Date.now() - Number(stat.mtimeMs) >= legacyOwnerGraceMs && !(validPid && await alive(pid, started))) {
      return { token: `legacy:${stat.dev}:${stat.ino}:${stat.ctimeNs}` };
    }
    return busy('Source lock owner record is invalid');
  } finally { await handle.close(); }
}

async function abandonedLocks(lock: string): Promise<string[]> {
  const prefix = path.basename(lock) + '.';
  const names = await readdir(path.dirname(lock)).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const abandoned: string[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    const match = detachedName.exec(suffix);
    if (legacyDetachedName.test(suffix) || match && !await alive(Number(match[1]), match[2] === 'unknown' ? undefined : match[2])) {
      abandoned.push(name);
    }
  }
  return abandoned;
}

export async function sourceLockRecoveryPending(root: string): Promise<boolean> {
  const lock = await resolveProjectPath(root, sourceLockPath, internal);
  return Boolean((await abandonedLocks(lock)).length);
}

async function cleanDetachedLocks(root: string, relative: string, lock: string): Promise<void> {
  for (const name of await abandonedLocks(lock)) {
    const detached = await resolveProjectPath(root, path.posix.join(path.posix.dirname(relative), name), internal);
    await rm(detached, { recursive: true, force: true });
  }
}

async function claimRecovery(root: string, relative: string, candidateOwner: string, previous: StoredOwner): Promise<void> {
  // Claims are scoped to one generation. Dead claims stay in an immutable chain
  // until the winner retires the whole directory, so a second reaper cannot unlink a live claim.
  const generation = `${relative}/reaping-${ownerKey(previous)}`;
  const directory = await resolveProjectPath(root, generation, internal);
  await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
    if (!hasCode(error, 'EEXIST')) throw error;
  });
  if ((await readOwner(root, `${relative}/owner.json`, true))?.token !== previous.token) {
    return busy('Source lease changed during recovery');
  }
  let claim = `${generation}/owner.json`;
  const seen = new Set<string>();
  for (;;) {
    const previousClaim = await readOwner(root, claim);
    if (previousClaim) {
      if (!('pid' in previousClaim) || await alive(previousClaim.pid, previousClaim.started)) return busy('Another service is recovering the source lease');
      const key = ownerKey(previousClaim);
      if (seen.has(key)) return busy('Source recovery claim is invalid');
      seen.add(key);
      claim = `${generation}/${key}.json`;
      continue;
    }
    try { await link(candidateOwner, await resolveProjectPath(root, claim, internal)); }
    catch (error) { if (hasCode(error, 'EEXIST')) continue; throw error; }
    await syncDirectory(directory);
    return;
  }
}

async function retireStaleLock(root: string, relative: string, candidateOwner: string, retired: string): Promise<void> {
  const lock = await resolveProjectPath(root, relative, internal);
  const previous = await readOwner(root, `${relative}/owner.json`, true);
  if (!previous) {
    // Older builds could stop between mkdir and writing the owner. rmdir removes only an empty directory.
    try { await rmdir(lock); }
    catch (error) {
      if (isMissing(error)) return;
      if (hasCode(error, 'ENOTEMPTY') || hasCode(error, 'EEXIST')) return busy('Source lease changed during recovery');
      throw error;
    }
    return;
  }
  if ('pid' in previous && await alive(previous.pid, previous.started)) return busy('Another service owns the source writer; use another working copy');
  try { await claimRecovery(root, relative, candidateOwner, previous); }
  catch (error) { if (isMissing(error)) return; throw error; }
  if ((await readOwner(root, `${relative}/owner.json`, true))?.token !== previous.token) {
    return busy('Source lease changed during recovery');
  }
  await rename(lock, retired);
  await syncDirectory(path.dirname(lock));
  await rm(retired, { recursive: true, force: true });
}

/** Publish a complete owner in a single rename. The lock remains exclusive across processes. */
export async function acquireSourceLock(root: string, relative = sourceLockPath): Promise<(movedRoot?: string) => Promise<void>> {
  const lock = await resolveProjectPath(root, relative, { ...internal, createParents: true });
  const started = (await linuxProcess(process.pid))?.started;
  const owner: Owner = { pid: process.pid, token: randomUUID(), started, createdAt: Date.now() };
  const identity = `${owner.pid}-${started ?? 'unknown'}-${owner.token}`;
  const pending = await resolveProjectPath(root, `${relative}.pending-${identity}`, internal);
  const retiredRelative = `${relative}.retired-${identity}`;
  const retired = await resolveProjectPath(root, retiredRelative, internal);
  const candidateOwner = path.join(pending, 'owner.json');
  await cleanDetachedLocks(root, relative, lock);
  await mkdir(pending, { mode: 0o700 });
  try {
    await writeFile(candidateOwner, JSON.stringify(owner), { flag: 'wx', mode: 0o600, flush: true });
    await mkdir(path.join(pending, `reaping-${ownerKey(owner)}`), { mode: 0o700 });
    await syncDirectory(pending);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await entryStat(lock)) await retireStaleLock(root, relative, candidateOwner, retired);
      try {
        await rename(pending, await resolveProjectPath(root, relative, internal));
      } catch (error) {
        if (hasCode(error, 'EEXIST') || hasCode(error, 'ENOTEMPTY') || hasCode(error, 'EPERM') && await entryStat(lock)) continue;
        throw error;
      }
      await syncDirectory(path.dirname(lock));
      return async (movedRoot) => {
        const currentRoot = movedRoot ?? root;
        const stored = await readOwner(currentRoot, `${relative}/owner.json`);
        if (stored?.token === owner.token) {
          const filename = await resolveProjectPath(currentRoot, relative, internal);
          const detached = await resolveProjectPath(currentRoot, retiredRelative, internal);
          await rename(filename, detached);
          await syncDirectory(path.dirname(filename));
          await rm(detached, { recursive: true, force: true });
        }
      };
    }
    return busy('A source writer acquired the working copy concurrently');
  } finally { await rm(pending, { recursive: true, force: true }); }
}
