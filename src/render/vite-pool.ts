import { fork, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DesignError } from '../contracts/common.js';
import type { ViteBuildParams } from './vite-build.js';
import type { ViteWorkerRequest, ViteWorkerResponse } from './vite-worker.js';

const MAX_WORKERS = 2;
const MAX_BUILDS = 12;
const WORKER_HEAP_MIB = 768;
const IDLE_MS = 20_000;
const BUILD_MS = 60_000;
const workerPath = fileURLToPath(new URL('./vite-worker.ts', import.meta.url));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

interface Job {
 request: ViteWorkerRequest;
 resolve(): void;
 reject(error: Error): void;
}

interface WorkerSlot {
 child: ChildProcess;
 exited: Promise<void>;
 builds: number;
 retiring: boolean;
 error?: Error;
 job?: Job;
 timer?: NodeJS.Timeout;
}

export class VitePool {
 private readonly workers = new Set<WorkerSlot>();
 private readonly queue: Job[] = [];
 private nextId = 0;
 private closed = false;

 warm(): void {
  if (this.closed || this.workers.size) return;
  const slot = this.spawn();
  slot.timer = setTimeout(() => this.retire(slot), IDLE_MS);
 }

 build(params: ViteBuildParams): Promise<void> {
  if (this.closed) return Promise.reject(new DesignError('service_unavailable', 'Renderer is closed'));
  return new Promise((resolve, reject) => {
   this.queue.push({ request: { id: ++this.nextId, params }, resolve, reject });
   this.pump();
  });
 }

 async close(): Promise<void> {
  this.closed = true;
  const error = new DesignError('service_unavailable', 'Renderer is closed');
  for (const job of this.queue.splice(0)) job.reject(error);
  const draining = [...this.workers];
  for (const slot of draining) this.retire(slot, error);
  await Promise.all(draining.map(slot => slot.exited));
 }

 private spawn(): WorkerSlot {
  const child = fork(workerPath, [], {
   execArgv: ['--max-old-space-size=' + WORKER_HEAP_MIB, '--import', tsxLoader],
   stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
   env: { ...process.env, RAYON_NUM_THREADS: '4', TOKIO_WORKER_THREADS: '4', UV_THREADPOOL_SIZE: '4' },
  });
  const slot: WorkerSlot = {
   child, builds: 0, retiring: false,
   exited: new Promise(resolve => child.once('close', () => resolve())),
  };
  this.workers.add(slot);
  child.on('message', (reply: ViteWorkerResponse) => this.receive(slot, reply));
  child.once('error', () => this.retire(slot, new DesignError('build_failed', 'Controlled preview build worker could not run')));
  child.once('close', () => {
   clearTimeout(slot.timer);
   this.workers.delete(slot);
   slot.job?.reject(slot.error ?? new DesignError('build_failed', 'Controlled preview build worker exited unexpectedly'));
   this.pump();
  });
  return slot;
 }

 private retire(slot: WorkerSlot, error?: Error): void {
  if (slot.retiring) return;
  slot.retiring = true;
  clearTimeout(slot.timer);
  slot.error = error;
  if (slot.child.pid !== undefined) slot.child.kill('SIGKILL');
 }

 private receive(slot: WorkerSlot, reply: ViteWorkerResponse): void {
  const job = slot.job;
  if (slot.retiring || !job || job.request.id !== reply.id) return;
  clearTimeout(slot.timer);
  slot.job = undefined;
  slot.builds++;
  if (reply.ok) job.resolve();
  else job.reject(reply.code ? new DesignError(reply.code, reply.message) : new Error(reply.message));
  if (slot.builds >= MAX_BUILDS) this.retire(slot);
  this.pump();
  if (!slot.job && !slot.retiring) {
   slot.timer = setTimeout(() => this.retire(slot), IDLE_MS);
  }
 }

 private pump(): void {
  while (!this.closed && this.queue.length) {
   let slot = [...this.workers].find(worker => !worker.retiring && !worker.job);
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
  slot.timer = setTimeout(() => this.retire(slot, new DesignError('build_failed', 'Controlled preview build timed out')), BUILD_MS);
  slot.child.send(job.request, error => {
   if (error && slot.job === job) this.retire(slot, error);
  });
 }
}
