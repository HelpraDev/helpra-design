import { fork, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DesignError } from '../contracts/common.js';
import { viteBuildRequestSchema, viteWorkerMessageSchema, viteWorkerResponseSchema,
  type ViteBuildParams, type ViteWorkerRequest } from './vite-protocol.js';

const MAX_WORKERS = 2;
const DEFAULT_MAX_BUILDS = 48;
const WORKER_HEAP_MIB = 512;
const DEFAULT_MAX_RSS_BYTES = 480 * 1024 * 1024;
const DEFAULT_HIGH_RSS_IDLE_BYTES = 350 * 1024 * 1024;
const DEFAULT_IDLE_MULTI_WORKER_MS = 15_000;
const DEFAULT_IDLE_SINGLE_WORKER_MS = 60_000;
const DEFAULT_GRACEFUL_RETIRE_MS = 2_000;
const FORCE_KILL_AFTER_SIGTERM_MS = 400;
const BUILD_MS = 60_000;
const source = import.meta.url.endsWith('.ts');
const workerPath = fileURLToPath(new URL(source ? './vite-worker.ts' : './vite-worker.js', import.meta.url));
const loader = source ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : [];

export interface VitePoolOptions {
  readonly maxBuilds?: number;
  readonly maxRssBytes?: number;
  readonly highRssIdleBytes?: number;
  readonly idleMultiWorkerMs?: number;
  readonly idleSingleWorkerMs?: number;
  readonly gracefulRetireMs?: number;
  readonly buildTimeoutMs?: number;
}

interface Job {
  request: ViteWorkerRequest;
  resolve(): void;
  reject(error: unknown): void;
}

interface WorkerSlot {
  child: ChildProcess;
  detached: boolean;
  exited: Promise<void>;
  builds: number;
  lastRssBytes: number;
  retiring: boolean;
  error?: Error;
  job?: Job;
  timer?: NodeJS.Timeout;
  escalateTimer?: NodeJS.Timeout;
}

function isRealChildProcess(child: ChildProcess): boolean {
  return typeof (child as { spawnfile?: unknown }).spawnfile === 'string';
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function signalWorker(child: ChildProcess, detached: boolean, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (detached && process.platform !== 'win32' && isRealChildProcess(child)) {
    signalProcessGroup(child.pid, signal);
  }
  try {
    child.kill(signal);
  } catch { /* Child may already have exited. */ }
}

function reapResidualWorkerGroup(child: ChildProcess, detached: boolean): void {
  if (!detached || process.platform === 'win32' || child.pid === undefined || !isRealChildProcess(child)) return;
  const pid = child.pid;
  // Normal graceful exit leaves an empty process group (ESRCH); only escalate if stragglers survive.
  if (!signalProcessGroup(pid, 'SIGTERM')) return;
  const timer = setTimeout(() => {
    signalProcessGroup(pid, 'SIGKILL');
  }, FORCE_KILL_AFTER_SIGTERM_MS);
  timer.unref?.();
}

export class VitePool {
  private readonly workers = new Set<WorkerSlot>();
  private readonly queue: Job[] = [];
  private readonly maxBuilds: number;
  private readonly maxRssBytes: number;
  private readonly highRssIdleBytes: number;
  private readonly idleMultiWorkerMs: number;
  private readonly idleSingleWorkerMs: number;
  private readonly gracefulRetireMs: number;
  private readonly buildTimeoutMs: number;
  private buildsRoot?: string;
  private nextId = 0;
  private totalSpawns = 0;
  private closed = false;

  constructor(options: VitePoolOptions = {}) {
    this.maxBuilds = options.maxBuilds ?? DEFAULT_MAX_BUILDS;
    this.maxRssBytes = options.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES;
    this.highRssIdleBytes = options.highRssIdleBytes ?? DEFAULT_HIGH_RSS_IDLE_BYTES;
    this.idleMultiWorkerMs = options.idleMultiWorkerMs ?? DEFAULT_IDLE_MULTI_WORKER_MS;
    this.idleSingleWorkerMs = options.idleSingleWorkerMs ?? DEFAULT_IDLE_SINGLE_WORKER_MS;
    this.gracefulRetireMs = options.gracefulRetireMs ?? DEFAULT_GRACEFUL_RETIRE_MS;
    this.buildTimeoutMs = options.buildTimeoutMs ?? BUILD_MS;
  }

  stats(): { readonly liveWorkers: number; readonly totalSpawns: number; readonly queued: number } {
    return { liveWorkers: this.workers.size, totalSpawns: this.totalSpawns, queued: this.queue.length };
  }

  async build(params: ViteBuildParams, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.closed) throw new DesignError('service_unavailable', 'Renderer is closed');
    if (!params.staging) throw new DesignError('invalid_input', 'Renderer build requires an owned staging receipt');
    const { buildsRoot, ...receipt } = params.staging;
    if (this.buildsRoot !== undefined && this.buildsRoot !== buildsRoot) {
      throw new DesignError('forbidden_path', 'Renderer worker pool belongs to a different build root');
    }
    const parsed = viteBuildRequestSchema.safeParse({ protocol: 1, id: ++this.nextId, params: receipt });
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid renderer build request');
    this.buildsRoot = buildsRoot;
    let abort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const job = { request: parsed.data, resolve, reject };
        if (signal) {
          abort = () => {
            const waiting = this.queue.indexOf(job);
            if (waiting !== -1) {
              this.queue.splice(waiting, 1);
              reject(signal.reason);
              return;
            }
            const slot = [...this.workers].find(worker => worker.job === job);
            if (slot) this.retire(slot, new DesignError('service_unavailable', 'Preview build cancelled'));
          };
          signal.addEventListener('abort', abort, { once: true });
        }
        this.queue.push(job);
        this.pump();
      });
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
    }
  }

  releaseIdle(): void {
    if (this.queue.length) return;
    for (const slot of this.workers) {
      if (!slot.job && !slot.retiring) this.retire(slot, undefined, true);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const error = new DesignError('service_unavailable', 'Renderer is closed');
    for (const job of this.queue.splice(0)) job.reject(error);
    const draining = [...this.workers];
    // Give workers a brief graceful exit window so child services (e.g. tsx/esbuild) exit cleanly without zombies.
    // Workers already retiring gracefully keep their bounded shutdown window instead of being SIGKILLed mid-reap.
    for (const slot of draining) {
      if (slot.retiring) continue;
      this.retire(slot, error, !slot.job && slot.child.connected);
    }
    await Promise.all(draining.map((slot) => slot.exited));
  }

  private spawn(): WorkerSlot {
    const detached = process.platform !== 'win32';
    if (!this.buildsRoot) throw new Error('Missing renderer worker root');
    const child = fork(workerPath, [this.buildsRoot], {
      execArgv: ['--max-old-space-size=' + WORKER_HEAP_MIB, ...loader],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      detached,
      env: { ...process.env, RAYON_NUM_THREADS: '2', TOKIO_WORKER_THREADS: '2', UV_THREADPOOL_SIZE: '2' },
    });
    this.totalSpawns++;
    let resolveExited: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => { resolveExited = resolve; });
    const slot: WorkerSlot = {
      child, detached, builds: 0, lastRssBytes: 0, retiring: false, exited,
    };
    this.workers.add(slot);
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(slot.timer);
      clearTimeout(slot.escalateTimer);
      reapResidualWorkerGroup(slot.child, slot.detached);
      this.workers.delete(slot);
      resolveExited();
      const job = slot.job;
      slot.job = undefined;
      job?.reject(slot.error ?? new DesignError('build_failed', 'Controlled preview build worker exited unexpectedly'));
      this.rescheduleIdleTimers();
      this.pump();
    };
    child.on('message', (reply: unknown) => this.receive(slot, reply));
    child.once('error', () => {
      this.retire(slot, new DesignError('build_failed', 'Controlled preview build worker could not run'));
      // Retain the worker slot until OS exit/close when a child PID exists so live workers
      // never exceed MAX_WORKERS; only clean up immediately when spawn failed without a PID.
      if (slot.child.pid === undefined || slot.child.exitCode !== null || slot.child.signalCode !== null) cleanup();
    });
    child.once('exit', cleanup);
    child.once('close', cleanup);
    return slot;
  }

  private scheduleIdleTimer(slot: WorkerSlot): void {
    if (slot.job || slot.retiring || this.closed) return;
    clearTimeout(slot.timer);
    const activeCount = [...this.workers].filter((worker) => !worker.retiring).length;
    const delayMs = activeCount > 1 || slot.lastRssBytes >= this.highRssIdleBytes
      ? this.idleMultiWorkerMs
      : this.idleSingleWorkerMs;
    slot.timer = setTimeout(() => this.retire(slot, undefined, true), delayMs);
    slot.timer.unref?.();
  }

  private rescheduleIdleTimers(): void {
    for (const worker of this.workers) {
      if (!worker.job && !worker.retiring) this.scheduleIdleTimer(worker);
    }
  }

  private retire(slot: WorkerSlot, error?: Error, graceful = false): void {
    if (slot.retiring) {
      if (!graceful && slot.child.pid !== undefined && slot.child.exitCode === null && slot.child.signalCode === null) {
        clearTimeout(slot.timer);
        clearTimeout(slot.escalateTimer);
        if (error && !slot.error) slot.error = error;
        signalWorker(slot.child, slot.detached, 'SIGKILL');
      }
      return;
    }
    slot.retiring = true;
    clearTimeout(slot.timer);
    clearTimeout(slot.escalateTimer);
    slot.error = error;
    if (slot.child.pid === undefined) return;
    if (graceful && slot.child.connected) {
      const shutdownMsg = viteWorkerMessageSchema.parse({ protocol: 1, type: 'shutdown' });
      try {
        slot.child.send(shutdownMsg, () => {
          if (slot.child.connected) {
            try { slot.child.disconnect(); } catch { /* Already disconnecting. */ }
          }
        });
      } catch {
        try { slot.child.disconnect(); } catch { /* Already disconnected. */ }
      }
      slot.timer = setTimeout(() => {
        if (slot.child.exitCode === null && slot.child.signalCode === null) {
          signalWorker(slot.child, slot.detached, 'SIGTERM');
          slot.escalateTimer = setTimeout(() => {
            signalWorker(slot.child, slot.detached, 'SIGKILL');
          }, FORCE_KILL_AFTER_SIGTERM_MS);
          slot.escalateTimer.unref?.();
        }
      }, this.gracefulRetireMs);
      slot.timer.unref?.();
      return;
    }
    signalWorker(slot.child, slot.detached, 'SIGKILL');
  }

  private receive(slot: WorkerSlot, message: unknown): void {
    if (slot.retiring) return;
    const job = slot.job;
    const parsed = viteWorkerResponseSchema.safeParse(message);
    if (!parsed.success || !job || job.request.id !== parsed.data.id) {
      this.retire(slot, new DesignError('build_failed', 'Invalid renderer worker response'));
      return;
    }
    const reply = parsed.data;
    clearTimeout(slot.timer);
    slot.job = undefined;
    slot.builds++;
    slot.lastRssBytes = reply.rssBytes;
    if (reply.ok) job.resolve();
    else job.reject(new DesignError(reply.code, reply.message));
    if (slot.builds >= this.maxBuilds || slot.lastRssBytes >= this.maxRssBytes) {
      this.retire(slot, undefined, true);
    }
    this.pump();
    if (!slot.job && !slot.retiring) {
      this.scheduleIdleTimer(slot);
    }
  }

  private pump(): void {
    while (!this.closed && this.queue.length) {
      let slot = [...this.workers].find((worker) => !worker.retiring && !worker.job);
      // Retiring workers still hold memory until OS exit; keep them within MAX_WORKERS
      // and allow graceful exit to complete (avoiding SIGKILL zombie storms).
      if (!slot && this.workers.size < MAX_WORKERS) slot = this.spawn();
      const job = this.queue[0];
      if (!slot || !job) return;
      this.queue.shift();
      this.dispatch(slot, job);
    }
  }

  private dispatch(slot: WorkerSlot, job: Job): void {
    clearTimeout(slot.timer);
    slot.job = job;
    slot.timer = setTimeout(() => this.retire(slot, new DesignError('build_failed', 'Controlled preview build timed out')), this.buildTimeoutMs);
    slot.child.send(job.request, (error) => {
      if (error && slot.job === job) this.retire(slot, error);
    });
  }
}
