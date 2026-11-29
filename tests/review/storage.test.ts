import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewStore } from '../../src/review/storage.js';
import { setup, type Fixture } from './fixture.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), rm: vi.fn(actual.rm) };
});

const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const openFile = vi.mocked(open);

describe('review lock ownership', () => {
  let fixture: Fixture;
  beforeEach(async () => {
    openFile.mockImplementation(actual.open);
    fixture = await setup();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(fixture.root, { recursive: true, force: true });
  });

  it('finishes release when a successor publishes its lock during cleanup', async () => {
    const store = new ReviewStore(fixture.workspace);
    const directory = await store.directory('wc_one', 'locks');
    const lock = join(directory, 'review-mutations.lock');
    const release = await store.acquire('wc_one', 'review-mutations');

    const token = randomUUID();
    const successor = join(directory, `.lock-${token}`);
    const owner = JSON.stringify({ pid: process.pid, token });
    await mkdir(successor);
    await writeFile(join(successor, 'owner.json'), owner);

    // Schedule the successor's atomic publication between the two filesystem steps of rm.
    vi.mocked(rm).mockImplementationOnce(async (path) => {
      await actual.unlink(join(String(path), 'owner.json'));
      await rename(successor, lock);
      await actual.rmdir(path);
    });

    await release();
    expect(await readdir(directory)).toEqual(['review-mutations.lock']);
    expect(await readFile(join(lock, 'owner.json'), 'utf8')).toBe(owner);
  });

  it.each(['open', 'write', 'sync', 'close'] as const)('cleans temporary ownership and releases the queue after %s fails', async (phase) => {
    const store = new ReviewStore(fixture.workspace);
    const directory = await store.directory('wc_one', 'locks');
    const failure = new Error(`Injected owner ${phase} failure`);
    if (phase === 'open') {
      openFile.mockRejectedValueOnce(failure);
    } else {
      openFile.mockImplementationOnce(async (...args) => {
        const handle = await actual.open(...args);
        if (phase === 'write') vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(failure);
        if (phase === 'sync') vi.spyOn(handle, 'sync').mockRejectedValueOnce(failure);
        if (phase === 'close') {
          const close = handle.close.bind(handle);
          vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
            await close();
            throw failure;
          });
        }
        return handle;
      });
    }

    await expect(store.acquire('wc_one', 'thread_one')).rejects.toBe(failure);
    expect(await readdir(directory)).toEqual([]);
    const release = await store.acquire('wc_one', 'thread_one');
    await release();
    expect(await readdir(directory)).toEqual([]);
  });
});
