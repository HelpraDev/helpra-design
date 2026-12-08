import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DesignError } from '../contracts/common.js';
import { isMissing, resolveProjectPath } from './paths.js';

interface Owner { pid: number; token: string }
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error) { return !(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH'); } }
/** An exclusive root lease shared by all service instances; dead process locks are recoverable. */
export async function acquireSourceLock(root: string, relative = '.system/local/source.lock'): Promise<(movedRoot?: string) => Promise<void>> {
  const lock = await resolveProjectPath(root, relative, { internal: true, createParents: true });
  const owner: Owner = { pid: process.pid, token: randomUUID() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(lock);
    } catch (error) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) throw error;
      let stored: Owner;
      try { stored = JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8')) as Owner; } catch { throw new DesignError('writer_busy', 'Another source writer is starting or its lock needs inspection'); }
      if (!Number.isSafeInteger(stored.pid) || stored.pid < 1 || alive(stored.pid)) throw new DesignError('writer_busy', 'Another service owns the source writer; use another working copy');
      try { await writeFile(path.join(lock, 'reaping'), owner.token, {flag:'wx',mode:0o600}); } catch { throw new DesignError('writer_busy', 'Another service is recovering the source lease'); }
      const checked: Owner = JSON.parse(await readFile(path.join(lock,'owner.json'),'utf8')) as Owner;
      if (checked.token !== stored.token || alive(checked.pid)) throw new DesignError('writer_busy', 'The source lease changed during recovery');
      const stale = `${lock}.stale-${owner.token}`;
      // Renaming claims this dead lease before removing it; competing reclaimers cannot own it too.
      try { await rename(lock, stale); await rm(stale, { recursive: true, force: true }); } catch (race) { if (!isMissing(race)) throw race; }
      continue;
    }
    try {
      await writeFile(path.join(lock, 'owner.json'), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // Only the caller that created this directory may clean up a partial owner record.
      await rm(lock, { recursive: true, force: true });
      throw error;
    }
    return async (movedRoot) => {
      const currentLock = movedRoot ? await resolveProjectPath(movedRoot, relative, { internal: true }) : lock;
      const stored: Owner = JSON.parse(await readFile(path.join(currentLock, 'owner.json'), 'utf8')) as Owner;
      if (stored.token === owner.token) await rm(currentLock, { recursive: true, force: true });
    };
  }
  throw new DesignError('writer_busy', 'A source writer acquired the working copy concurrently');
}
