import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const params = {
  inputRoot: 'input', outDir: 'output', entryFile: 'index.html', inputKeys: ['index.html'],
  staging: {
    buildsRoot: 'builds',
    buildId: 'render-11111111-1111-4111-8111-111111111111',
    manifestHash: 'sha256:' + 'a'.repeat(64),
  },
};

class FakeChild extends EventEmitter {
  pid: number | undefined;
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  constructor(pid: number | undefined) {
    super();
    this.pid = pid;
  }

  send(_msg: unknown, cb?: (err: Error | null) => void): boolean {
    cb?.(null);
    return true;
  }

  disconnect(): void {
    this.connected = false;
  }

  pendingSignal: NodeJS.Signals | null = null;
  kill(signal: NodeJS.Signals = 'SIGKILL'): boolean {
    this.killed = true;
    this.pendingSignal = signal;
    return true;
  }

  finishExit(): void {
    this.connected = false;
    if (this.pendingSignal) this.signalCode = this.pendingSignal;
    else if (this.exitCode === null) this.exitCode = 0;
    this.emit('exit', this.exitCode, this.signalCode);
    this.emit('close', this.exitCode, this.signalCode);
  }
}

const spawned: FakeChild[] = [];
let nextPid = 1000;
let spawnWithoutPidNext = false;

vi.mock('node:child_process', () => ({
  fork: vi.fn(() => {
    const child = new FakeChild(spawnWithoutPidNext ? undefined : ++nextPid);
    spawnWithoutPidNext = false;
    spawned.push(child);
    return child;
  }),
}));

describe('VitePool live child cap on IPC error (Delta #3)', () => {
  it('retains a live-PID slot on IPC error until OS exit/close, and cleans up spawn failure without PID immediately', async () => {
    const { VitePool } = await import('../../src/render/vite-pool.js');
    const pool = new VitePool();
    const b1 = pool.build(params).catch((e: unknown) => e);
    const b2 = pool.build(params).catch((e: unknown) => e);
    const b3 = pool.build(params).catch((e: unknown) => e);
    expect(spawned).toHaveLength(2);

    // Emit IPC error on child 0 while it still has a PID and has NOT exited yet.
    const c0 = spawned[0];
    if (!c0) throw new Error('expected child 0');
    c0.emit('error', new Error('EPIPE'));
    expect(c0.killed).toBe(true);
    // Must NOT spawn a 3rd live child before c0 actually emits exit/close!
    expect(spawned).toHaveLength(2);

    // Once c0 exits, the queued 3rd build spawns a replacement (keeping live count <= 2).
    c0.finishExit();
    expect(await b1).toBeInstanceOf(Error);
    expect(spawned).toHaveLength(3);

    // Finish remaining children and close cleanly.
    spawned[1]?.finishExit();
    spawned[2]?.finishExit();
    await Promise.all([b2, b3]);

    // Spawn failure without a PID cleans up immediately without hanging close().
    spawnWithoutPidNext = true;
    const b4 = pool.build(params).catch((e: unknown) => e);
    const c3 = spawned[3];
    if (!c3) throw new Error('expected child 3');
    expect(c3.pid).toBeUndefined();
    c3.emit('error', new Error('ENOENT'));
    expect(await b4).toBeInstanceOf(Error);
    await pool.close();
  });
});

it('retires a cancelled active build and starts queued work after its worker exits', async () => {
  const { VitePool } = await import('../../src/render/vite-pool.js');
  const pool = new VitePool();
  const firstIndex = spawned.length;
  const controller = new AbortController();
  const cancelled = pool.build(params, controller.signal).catch((error: unknown) => error);
  const other = pool.build(params).catch((error: unknown) => error);
  const next = pool.build(params).catch((error: unknown) => error);
  try {
    expect(pool.stats()).toMatchObject({ liveWorkers: 2, queued: 1 });
    controller.abort();
    const active = spawned[firstIndex];
    if (!active) throw new Error('Missing active worker');
    expect(active.pendingSignal).toBe('SIGKILL');
    expect(pool.stats()).toMatchObject({ liveWorkers: 2, queued: 1 });
    active.finishExit();
    expect(await cancelled).toMatchObject({ code: 'service_unavailable' });
    expect(pool.stats()).toMatchObject({ liveWorkers: 2, queued: 0, totalSpawns: 3 });
  } finally {
    const closed = pool.close();
    for (const child of spawned.slice(firstIndex)) {
      if (child.connected) child.finishExit();
    }
    await Promise.all([cancelled, other, next, closed]);
  }
});

it('releases an idle compiler under cache pressure while another build completes', async () => {
  const { VitePool } = await import('../../src/render/vite-pool.js');
  const pool = new VitePool();
  const start = spawned.length;
  const first = pool.build(params), second = pool.build(params);
  const idle = spawned[start], working = spawned[start + 1];
  if (!idle || !working) throw new Error('Expected two build workers');
  try {
    idle.emit('message', { protocol: 1, id: 1, ok: true, rssBytes: 100 });
    await first;
    pool.releaseIdle();
    expect(idle.connected).toBe(false);
    expect(working.connected).toBe(true);
    working.emit('message', { protocol: 1, id: 2, ok: true, rssBytes: 100 });
    await second;
  } finally { idle.finishExit(); working.finishExit(); await pool.close(); }
});
