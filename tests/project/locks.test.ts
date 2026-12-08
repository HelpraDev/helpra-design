import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

it.skipIf(process.platform !== 'linux').each([
  { state: 'Z', started: '123' },
  { state: 'X', started: '123' },
  { state: 'S', started: '124' },
])('reclaims a recorded Linux owner with process state $state and start time $started', async ({ state, started }) => {
  const root = await mkdtemp(join(tmpdir(), 'helpra-process-lock-'));
  const relative = 'agent-state/dispatch-receipts.lock';
  const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const mock = vi.mocked(readFile);
  mock.mockImplementation(async (file, ...args) => file === `/proc/${process.pid}/stat`
    ? `${process.pid} (command with ) parentheses) ${state} ${'0 '.repeat(18)}${started} 0`
    : original.readFile(file, ...args));
  try {
    await mkdir(join(root, relative), { recursive: true });
    await writeFile(join(root, relative, 'owner.json'), JSON.stringify({ pid: process.pid, started: '123', token: 'old' }));
    expect(process.kill(process.pid, 0)).toBe(true);
    const release = await acquireSourceLock(root, relative);
    expect(JSON.parse(await readFile(join(root, relative, 'owner.json'), 'utf8'))).toMatchObject({ started, createdAt: expect.any(Number) });
    await release();
    expect(await readdir(join(root, 'agent-state'))).toEqual([]);
  } finally {
    mock.mockReset();
    await rm(root, { recursive: true, force: true });
  }
});
