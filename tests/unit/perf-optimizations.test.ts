import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { OPERATION_NAME_SET, OPERATION_NAMES } from '../../src/contracts/operation-names.js';
import { operationSchemas } from '../../src/contracts/operations.js';
import { supportedOperation } from '../../src/contracts/external-editor-events.js';
import { createDemoProject } from '../../src/project/demo.js';
import { loadProject } from '../../src/project/format.js';
import { git, inspectGit, inspectGitRepository } from '../../src/project/git.js';
import { captureLiveVerification, verifyLiveSnapshot } from '../../src/project/live-cache-verify.js';
import { scanRevision } from '../../src/project/revisions.js';
import { InFlightDeduplicator } from '../../src/ui/inFlightDedupe.js';
import { createCameraStore } from '../../src/ui/cameraStore.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('OPERATION_NAMES lightweight registry', () => {
  it('matches Object.keys(operationSchemas) 1-to-1 and validates supportedOperation', () => {
    const schemaKeys = Object.keys(operationSchemas).sort();
    const listKeys = [...OPERATION_NAMES].sort();
    expect(listKeys).toEqual(schemaKeys);
    expect(OPERATION_NAME_SET.size).toBe(schemaKeys.length);
    for (const key of schemaKeys) {
      expect(supportedOperation.safeParse(key).success).toBe(true);
    }
    expect(supportedOperation.safeParse('design_not_a_real_operation').success).toBe(false);
    expect(supportedOperation.safeParse(123).success).toBe(false);
  });
});

describe('InFlightDeduplicator', () => {
  it('coalesces concurrent identical calls and issues fresh requests sequentially', async () => {
    const dedupe = new InFlightDeduplicator();
    let calls = 0;
    const fetcher = async () => {
      const id = ++calls;
      await delay(15);
      return { id };
    };

    const [a, b, c] = await Promise.all([
      dedupe.run('k', fetcher),
      dedupe.run('k', fetcher),
      dedupe.run('k', fetcher),
    ]);
    expect(calls).toBe(1);
    expect(a).toEqual({ id: 1 });
    expect(b).toEqual({ id: 1 });
    expect(c).toEqual({ id: 1 });

    const next = await dedupe.run('k', fetcher);
    expect(calls).toBe(2);
    expect(next).toEqual({ id: 2 });
  });

  it('aborts only the cancelled waiter while other waiters keep resolving, and aborts upstream when all cancel', async () => {
    const dedupe = new InFlightDeduplicator();
    let upstreamAborted = false;
    const fetcher = (signal: AbortSignal) =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => resolve('ok'), 40);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            upstreamAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = dedupe.run('shared', fetcher, ac1.signal);
    const p2 = dedupe.run('shared', fetcher, ac2.signal);
    ac1.abort();
    await expect(p1).rejects.toThrow();
    await expect(p2).resolves.toBe('ok');
    expect(upstreamAborted).toBe(false);

    const ac3 = new AbortController();
    const p3 = dedupe.run('cancel-all', fetcher, ac3.signal);
    ac3.abort();
    await expect(p3).rejects.toThrow();
    expect(upstreamAborted).toBe(true);
  });

  it('detaches in-flight requests on invalidate so post-mutation reads fetch fresh data', async () => {
    const dedupe = new InFlightDeduplicator();
    let calls = 0;
    const fetcher = async () => {
      const n = ++calls;
      await delay(20);
      return n;
    };

    const first = dedupe.run('list', fetcher);
    dedupe.invalidate();
    const second = dedupe.run('list', fetcher);
    expect(await first).toBe(1);
    expect(await second).toBe(2);
    expect(calls).toBe(2);
  });

  it('starts a fresh request immediately when re-invoked synchronously after all waiters abort', async () => {
    const dedupe = new InFlightDeduplicator();
    let calls = 0;
    const fetcher = (signal: AbortSignal) =>
      new Promise<number>((resolve, reject) => {
        const n = ++calls;
        const timer = setTimeout(() => resolve(n), 25);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });

    const ac1 = new AbortController();
    const p1 = dedupe.run('same-key', fetcher, ac1.signal);
    ac1.abort();
    const ac2 = new AbortController();
    const p2 = dedupe.run('same-key', fetcher, ac2.signal);
    await expect(p1).rejects.toThrow();
    await expect(p2).resolves.toBe(2);
    expect(calls).toBe(2);
  });
});

describe('createCameraStore', () => {
  it('notifies subscribers only when x, y, or zoom actually change', () => {
    const store = createCameraStore({ x: 10, y: 20, zoom: 1 });
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.set({ x: 10, y: 20, zoom: 1 });
    expect(notifications).toBe(0);

    store.set((prev) => ({ ...prev, x: prev.x + 5 }));
    expect(notifications).toBe(1);
    expect(store.get()).toEqual({ x: 15, y: 20, zoom: 1 });

    unsubscribe();
    store.set({ x: 0, y: 0, zoom: 2 });
    expect(notifications).toBe(1);
    expect(store.get()).toEqual({ x: 0, y: 0, zoom: 2 });
  });
});

describe('captureLiveVerification / verifyLiveSnapshot', () => {
  it('validates unchanged trees and immediately invalidates on file edits, new files, or symlinks', async () => {
    const root = await makeTempDir('helpra-live-verify-');
    await createDemoProject(root);
    // Allow RACY_NS (200ms) window to pass
    await delay(250);

    const loaded = await loadProject(root);
    const rev = await scanRevision(root, loaded.manifest, undefined, undefined, undefined, { loaded });
    const verification = await captureLiveVerification(root, rev.files, loaded.manifest);
    if (!verification) throw new Error('expected live verification snapshot');
    expect(await verifyLiveSnapshot(root, verification)).toBe(true);

    // 1. Modifying an existing file invalidates immediately
    const landingPath = path.join(root, 'src/landing.html');
    await writeFile(landingPath, '<!doctype html><html><body>edited</body></html>');
    expect(await verifyLiveSnapshot(root, verification)).toBe(false);

    // Re-capture after settling
    await delay(250);
    const loaded2 = await loadProject(root);
    const rev2 = await scanRevision(root, loaded2.manifest, undefined, undefined, undefined, { loaded: loaded2 });
    const v2 = await captureLiveVerification(root, rev2.files, loaded2.manifest);
    if (!v2) throw new Error('expected v2');
    expect(await verifyLiveSnapshot(root, v2)).toBe(true);

    // 2. Adding a new file inside a tracked directory invalidates immediately
    await writeFile(path.join(root, 'src/extra-component.ts'), 'export const x = 1;\n');
    expect(await verifyLiveSnapshot(root, v2)).toBe(false);

    // 3. Creating an optional root file (tweaks.json) invalidates immediately
    await unlink(path.join(root, 'src/extra-component.ts'));
    await delay(250);
    const loaded3 = await loadProject(root);
    const rev3 = await scanRevision(root, loaded3.manifest, undefined, undefined, undefined, { loaded: loaded3 });
    const v3 = await captureLiveVerification(root, rev3.files, loaded3.manifest);
    if (!v3) throw new Error('expected v3');
    expect(await verifyLiveSnapshot(root, v3)).toBe(true);

    await writeFile(path.join(root, 'tweaks.json'), '{}\n');
    expect(await verifyLiveSnapshot(root, v3)).toBe(false);

    // 4. Replacing a file with a symlink invalidates immediately
    await unlink(path.join(root, 'tweaks.json'));
    await delay(250);
    const loaded4 = await loadProject(root);
    const rev4 = await scanRevision(root, loaded4.manifest, undefined, undefined, undefined, { loaded: loaded4 });
    const v4 = await captureLiveVerification(root, rev4.files, loaded4.manifest);
    if (!v4) throw new Error('expected v4');
    const target = path.join(root, 'src/admin.html');
    await unlink(landingPath);
    await symlink(target, landingPath);
    expect(await verifyLiveSnapshot(root, v4)).toBe(false);
  });
});

describe('inspectGit stat-verified cache', () => {
  it('returns empty for non-git dir and immediately reflects new git commits', async () => {
    const dir = await makeTempDir('helpra-git-cache-');
    expect(await inspectGit(dir)).toEqual({});
    expect(await inspectGitRepository(dir)).toEqual({});

    await git(['-C', dir, 'init', '-b', 'main']);
    await git(['-C', dir, 'config', 'user.email', 'test@example.com']);
    await git(['-C', dir, 'config', 'user.name', 'Test User']);
    await writeFile(path.join(dir, 'a.txt'), 'v1\n');
    await git(['-C', dir, 'add', 'a.txt']);
    await git(['-C', dir, 'commit', '-m', 'c1']);
    await delay(250);

    const first = await inspectGit(dir);
    expect(first.gitCommit).toMatch(/^[0-9a-f]{40}$/);
    const firstCached = await inspectGit(dir);
    expect(firstCached).toEqual(first);

    const repo1 = await inspectGitRepository(dir);
    expect(repo1.branch).toBe('main');
    expect(repo1.gitCommit).toBe(first.gitCommit);

    // New commit must invalidate immediately without waiting
    await writeFile(path.join(dir, 'a.txt'), 'v2\n');
    await git(['-C', dir, 'add', 'a.txt']);
    await git(['-C', dir, 'commit', '-m', 'c2']);
    const second = await inspectGit(dir);
    expect(second.gitCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(second.gitCommit).not.toBe(first.gitCommit);
    const repo2 = await inspectGitRepository(dir);
    expect(repo2.gitCommit).toBe(second.gitCommit);
  });
});
