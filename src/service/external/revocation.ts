/** Long-lived responses are rechecked even when no project events arrive. */
export class Revocation {
  private readonly handles = new Set<{ close(): void; recheck(): Promise<void> }>();
  private timer?: ReturnType<typeof setInterval>;
  private sweep?: Promise<void>;
  track(check: () => Promise<void>, revoke: (error?: unknown) => void): () => void {
    let closed = false;
    let running: Promise<void> | undefined;
    const stop = () => {
      closed = true;
      this.handles.delete(handle);
      if (this.handles.size) return;
      clearInterval(this.timer);
      this.timer = undefined;
    };
    const close = (error?: unknown) => { stop(); revoke(error); };
    const verify = () => {
      if (closed) return;
      running ??= check().catch(error => { if (!closed) close(error); }).finally(() => { running = undefined; });
      return running;
    };
    const handle = { close, async recheck() { await running; await verify(); } };
    this.handles.add(handle);
    this.timer ??= setInterval(() => { void this.checkAll(); }, 1000).unref();
    return stop;
  }
  private checkAll(): Promise<void> {
    return this.sweep ??= (async () => {
      for (const handle of [...this.handles]) await handle.recheck();
    })().finally(() => { this.sweep = undefined; });
  }
  async recheck(): Promise<void> {
    await this.sweep;
    await this.checkAll();
  }
  close(): void {
    for (const handle of this.handles) handle.close();
  }
}
