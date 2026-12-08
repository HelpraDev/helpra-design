import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { acquireSourceLock } from '../../src/project/locks.js';

vi.mock('node:fs/promises', { spy: true });

it.each([false, true])('allows another reader after an owner write fails (partial write: %s)', async partial => {
  const root = await mkdtemp(join(tmpdir(), 'helpra-source-lock-'));
  const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const error = Object.assign(new Error('Injected owner write failure'), { code: 'ENOSPC' });
  const relative = 'agent-state/dispatch-receipts.lock';
  vi.mocked(writeFile).mockImplementationOnce(async path => {
    if (partial) await original.writeFile(path, '{"pid":');
    throw error;
  });
  try {
    await expect(acquireSourceLock(root, relative)).rejects.toBe(error);
    expect(await readdir(join(root, 'agent-state'))).toEqual([]);
    const release = await acquireSourceLock(root, relative);
    await release();
    expect(await readdir(join(root, 'agent-state'))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
