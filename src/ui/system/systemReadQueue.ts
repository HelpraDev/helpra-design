/** Keep source reads below the remote materialization queue's admission limit. */
export function createSystemReadQueue(signal: AbortSignal) {
  const waiting: Array<{
    start: () => void;
    reject: (reason: unknown) => void;
  }> = [];
  let active = 0;
  function advance() {
    if (signal.aborted || active >= 2) return;
    waiting.shift()?.start();
  }
  signal.addEventListener(
    "abort",
    () => {
      for (const task of waiting.splice(0)) task.reject(signal.reason);
    },
    { once: true },
  );
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const start = () => {
          active += 1;
          void Promise.resolve()
            .then(task)
            .then(resolve, reject)
            .finally(() => {
              active -= 1;
              advance();
            });
        };
        waiting.push({ start, reject });
        advance();
      });
    },
  };
}
