import { DesignError } from '../contracts/common.js';

interface WaitingWork {
 resolve(): void;
 timer?: ReturnType<typeof setTimeout>;
}

/** Outer operations own the lease. Nested rendering/export calls never reacquire it. */
export class WorkBudget {
 private active = false;
 private readonly queue: WaitingWork[] = [];
 constructor(private readonly maxQueued = 4) {}
 async run<T>(work: () => Promise<T>, deadline?: number): Promise<T> {
  if (deadline !== undefined && (!Number.isFinite(deadline) || deadline <= Date.now())) throw new DesignError('service_unavailable', 'Work deadline exceeded');
  if (this.active) {
   if (this.queue.length >= this.maxQueued) throw new DesignError('resource_limit', 'Render capacity is full; retry later', { retryable: true });
   await new Promise<void>((resolve, reject) => {
    const waiting: WaitingWork = { resolve };
    if (deadline !== undefined) waiting.timer = setTimeout(() => {
     const index = this.queue.indexOf(waiting);
     if (index !== -1) this.queue.splice(index, 1);
     reject(new DesignError('service_unavailable', 'Work deadline exceeded'));
    }, Math.max(0, deadline - Date.now()));
    this.queue.push(waiting);
   });
  } else this.active = true;
  try {
   if (deadline !== undefined && deadline <= Date.now()) throw new DesignError('service_unavailable', 'Work deadline exceeded');
   return await work();
  }
  finally {
   const next = this.queue.shift();
   if (next) { if (next.timer) clearTimeout(next.timer); next.resolve(); }
   else this.active = false;
  }
 }
}
