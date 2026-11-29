import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setup, type Fixture } from './fixture.js';

interface WorkerMessage { type: string; scratchRoot?: string; ok?: boolean; code?: string; version?: number }
function isMessage(value: unknown): value is WorkerMessage { return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'; }

describe('review process concurrency and interruption', () => {
  let f: Fixture;
  const children: ChildProcess[] = [];
  const scratchRoots: string[] = [];
  beforeEach(async () => { f = await setup(); });
  afterEach(async () => {
    for (const child of children.splice(0)) { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); } }
    await Promise.all([f.root, ...scratchRoots.splice(0)].map((root) => rm(root, { recursive: true, force: true })));
  });

  function worker(threadId: string, mode = 'reply') {
    const child = fork(fileURLToPath(new URL('./process-worker.ts', import.meta.url)), [f.root, threadId, mode], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.push(child);
    const ready = new Promise<void>((resolve, reject) => {
      child.on('message', (message: unknown) => { if (isMessage(message) && message.type === 'ready') { if (message.scratchRoot) scratchRoots.push(message.scratchRoot); resolve(); } });
      child.once('error', reject);
    });
    const result = new Promise<WorkerMessage>((resolve, reject) => {
      child.on('message', (message: unknown) => { if (isMessage(message) && message.type === 'result') resolve(message); });
      child.once('error', reject);
    });
    return { child, ready, result };
  }

  it('allows one current-version reply across separate service processes', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    const a = worker(thread.id);
    const b = worker(thread.id);
    await Promise.all([a.ready, b.ready]);
    a.child.send('start'); b.child.send('start');
    const results = await Promise.all([a.result, b.result]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)?.code).toBe('thread_conflict');
    expect((await f.service.getThread('wc_one', thread.id)).messages).toHaveLength(2);
  });

  it('recovers a real killed process mutation lease before the next comment write', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    const holder = worker(thread.id, 'hold');
    await holder.ready;
    holder.child.kill('SIGKILL');
    await once(holder.child, 'exit');
    const reply = await f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'After process interruption' }, 'human');
    expect(reply.threadVersion).toBe(2);
  });
});
