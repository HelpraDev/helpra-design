import { DesignError } from '../../contracts/design-error.js';

/** The worker is the only source and ACL writer for this instance. */
export class WriteFence {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  run<T>(write: () => Promise<T>): Promise<T> {
    if (this.pending >= 16) return Promise.reject(new DesignError('resource_limit', 'The write queue is full.'));
    return this.enqueue(write);
  }

  /** Trusted completion of work already admitted by the serialized Git queue. */
  completePublication<T>(write: () => Promise<T>): Promise<T> {
    return this.enqueue(write);
  }

  private enqueue<T>(write: () => Promise<T>): Promise<T> {
    this.pending++;
    const task = this.tail.then(write).finally(() => { this.pending--; });
    this.tail = task.catch(() => undefined);
    return task;
  }
  async drain(): Promise<void> { await this.tail; }
}
