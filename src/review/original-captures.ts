import { DesignError } from '../contracts/common.js';
import type { Thread } from '../contracts/review.js';

export function originalUnavailable(error: unknown): boolean {
  return error instanceof DesignError && ['missing_reference', 'render_not_found', 'snapshot_unavailable', 'capture_unavailable', 'resource_limit', 'resource_not_found', 'original_capture_unavailable'].includes(error.code);
}

/** Threads persist the requests. Queue them by identity and replay one at a time. */
export function originalCaptures(capture: (workingCopyId: string, threadId: string) => Promise<Thread>) {
  const jobs = new Map<string, Promise<Thread>>();
  let tail = Promise.resolve();

  function read(workingCopyId: string, thread: Thread): Promise<Thread> {
    if (!thread.originalCapturePending) return Promise.resolve(thread);
    const { id } = thread;
    const key = JSON.stringify([workingCopyId, id]);
    const existing = jobs.get(key);
    if (existing) return existing;
    const job = tail.then(() => capture(workingCopyId, id)).finally(() => jobs.delete(key));
    jobs.set(key, job);
    tail = job.then(() => undefined, () => undefined);
    return job;
  }
  return {
    read,
    schedule(workingCopyId: string, thread: Thread) {
      if (thread.originalCapturePending) {
        // A failed or interrupted replay remains requested on disk and can be retried on demand.
        void read(workingCopyId, thread).catch(() => undefined);
      }
    },
    drain: () => tail,
  };
}

/** Export a stable review checkpoint with all replayable original PNGs, including requests left by a previous process. */
export async function portableReviewLease(acquire: () => Promise<() => Promise<void>>, pendingIds: (checked: Set<string>) => Promise<string[]>,
  materialize: (id: string) => Promise<unknown>, checkDeadline: () => void) {
  const checked = new Set<string>();
  for (;;) {
    checkDeadline();
    const release = await acquire();
    let pending: string[];
    try {
      pending = await pendingIds(checked);
      if (!pending.length) return release;
    } catch (error) { await release(); throw error; }
    // Attachment persistence takes the review lease itself. Recheck the inventory after replay.
    await release();
    for (const id of pending) {
      checkDeadline();
      try { await materialize(id); }
      catch (error) {
        // An optional image can be unavailable. Preserve the pending request verbatim in the archive.
        if (!originalUnavailable(error)) throw error;
      }
      checked.add(id);
    }
  }
}
