const activeDeduplicators = new Set<InFlightDeduplicator>();

/** Detaches all currently pending in-flight read entries across active API clients. */
export function invalidateAllInFlightReads(): void {
  for (const deduper of [...activeDeduplicators]) deduper.invalidate();
}

export class InFlightDeduplicator {
  private readonly pending = new Map<
    string,
    { promise: Promise<unknown>; controller: AbortController; waiters: number }
  >();

  private removeIfEmpty(): void {
    if (this.pending.size === 0) activeDeduplicators.delete(this);
  }

  run<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    let entry = this.pending.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = fetcher(controller.signal).finally(() => {
        if (this.pending.get(key)?.promise === promise) {
          this.pending.delete(key);
          this.removeIfEmpty();
        }
      });
      entry = { promise, controller, waiters: 0 };
      this.pending.set(key, entry);
      activeDeduplicators.add(this);
    }
    entry.waiters += 1;
    const active = entry;
    if (!signal) {
      return active.promise.finally(() => {
        active.waiters -= 1;
      }) as Promise<T>;
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        active.waiters -= 1;
        if (active.waiters <= 0) {
          if (this.pending.get(key) === active) {
            this.pending.delete(key);
            this.removeIfEmpty();
          }
          active.controller.abort();
        }
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      active.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          active.waiters -= 1;
          resolve(value as T);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          active.waiters -= 1;
          reject(error);
        },
      );
    });
  }

  /** Detaches in-flight entries so subsequent reads after a mutation issue fresh requests. */
  invalidate(): void {
    this.pending.clear();
    activeDeduplicators.delete(this);
  }
}
