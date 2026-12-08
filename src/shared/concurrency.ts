export type ConcurrencyLimiter = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Limits simultaneous asynchronous operations across nested or sibling fan-outs
 * without multiplying per-level concurrency caps.
 */
export function createConcurrencyLimiter(maxConcurrent: number): ConcurrencyLimiter {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];

  const next = () => {
    while (active < limit && queue.length > 0) {
      const start = queue.shift();
      start?.();
    }
  };

  return <T>(work: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active += 1;
        Promise.resolve()
          .then(work)
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            next();
          });
      };
      if (active < limit) run();
      else queue.push(run);
    });
}
