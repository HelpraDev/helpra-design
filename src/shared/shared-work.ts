import { untilAborted } from './until-aborted.js';

interface Job<T> {
  task: Promise<T>;
  controller: AbortController;
  waiters: number;
}

/** Share a task until it settles or loses its last waiter. */
export class SharedWork<T> {
  private readonly pending = new Map<string, Job<T>>();

  constructor(private readonly options: { drainOnCancel?: boolean } = {}) {}

  async run(key: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    let job = this.pending.get(key);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const task = work(controller.signal);
      const shared = { task, controller, waiters: 0 };
      this.pending.set(key, shared);
      const clear = () => { if (this.pending.get(key) === shared) this.pending.delete(key); };
      void task.then(clear, clear);
      job = shared;
    }
    job.waiters++;
    try { return await untilAborted(job.task, signal); }
    finally {
      if (--job.waiters === 0 && this.pending.get(key) === job) {
        job.controller.abort();
        // An outer budget may need to cover the work until cancellation finishes.
        if (this.options.drainOnCancel) await Promise.allSettled([job.task]);
      }
    }
  }
}
