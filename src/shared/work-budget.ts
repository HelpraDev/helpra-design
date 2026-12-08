import { DesignError } from '../contracts/common.js';

interface WaitingWork {
 start(): void;
}

/** Outer operations own the lease. Nested rendering/export calls never reacquire it. */
export class WorkBudget {
 private active = 0;
 private readonly queue: WaitingWork[] = [];
 constructor(private readonly maxQueued = 4, private readonly concurrency = 1) {}
 async run<T>(work: () => Promise<T>, deadline?: number, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (deadline !== undefined && (!Number.isFinite(deadline) || deadline <= Date.now())) throw new DesignError('service_unavailable', 'Work deadline exceeded');
  if (this.active >= this.concurrency) {
   if (this.queue.length >= this.maxQueued) throw new DesignError('resource_limit', 'Render capacity is full; retry later', { retryable: true });
   await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    const remove = (reason: unknown) => {
     const index = this.queue.indexOf(waiting);
     if (index !== -1) this.queue.splice(index, 1);
     cleanup();
     reject(reason);
    };
    const abort = () => remove(signal?.reason);
    const waiting: WaitingWork = { start() { cleanup(); resolve(); } };
    this.queue.push(waiting);
    signal?.addEventListener('abort', abort, { once: true });
    if (deadline !== undefined) timer = setTimeout(() => remove(new DesignError('service_unavailable', 'Work deadline exceeded')), Math.max(0, deadline - Date.now()));
   });
  } else this.active++;
  try {
   signal?.throwIfAborted();
   if (deadline !== undefined && deadline <= Date.now()) throw new DesignError('service_unavailable', 'Work deadline exceeded');
   return await work();
  }
  finally {
   const next = this.queue.shift();
   if (next) next.start();
   else this.active--;
  }
 }
}
