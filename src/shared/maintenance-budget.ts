import { setTimeout as delay } from 'node:timers/promises';

let activeReviews = 0;

/** Review and background filesystem work share the process event loop and I/O pool. */
export async function withForegroundReview<T>(read: () => Promise<T>): Promise<T> {
 activeReviews++;
 try { return await read(); }
 finally { activeReviews--; }
}

/** Keep the cursor across pauses, including when a review request arrives mid-batch. */
export class MaintenanceBudget {
 private started = performance.now();
 private remaining = 64;
 constructor(private readonly signal?: AbortSignal) {}

 async checkpoint(): Promise<void> {
  this.signal?.throwIfAborted();
  const busy = activeReviews > 0;
  if (--this.remaining > 0 && performance.now() - this.started < (busy ? 2 : 12)) return;
  await delay(busy ? 48 : 24, undefined, { signal: this.signal });
  this.started = performance.now();
  this.remaining = activeReviews ? 4 : 64;
 }
}
