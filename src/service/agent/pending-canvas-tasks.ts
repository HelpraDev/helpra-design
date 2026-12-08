/** Count concurrent POSTs for the same operation until each has finished. */
export class PendingCanvasTasks {
  private readonly requests = new Map<string, number>();

  has(key: string): boolean { return this.requests.has(key); }

  async run<T>(key: string, dispatch: () => Promise<T>): Promise<T> {
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    try { return await dispatch(); }
    finally {
      const remaining = (this.requests.get(key) ?? 1) - 1;
      if (remaining) this.requests.set(key, remaining);
      else this.requests.delete(key);
    }
  }
}
