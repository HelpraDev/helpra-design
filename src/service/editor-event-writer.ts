import type { ServerResponse } from 'node:http';
import { editorEventFrameLimit, type GitStatusEvent, type GitSnapshotFrame } from '../contracts/external-editor-events.js';

export const editorDrainTimeoutMs = 15_000;

export class EditorEventWriter {
  private queue = Promise.resolve();
  private pendingBytes = 0;

  constructor(private readonly response: ServerResponse) {}

  write(data: string, current?: () => Promise<boolean>): Promise<void> {
    const bytes = Buffer.byteLength(data);
    if (this.pendingBytes + bytes > 4 * editorEventFrameLimit) {
      this.response.destroy();
      return Promise.resolve();
    }
    this.pendingBytes += bytes;
    const send = this.queue.then(() => this.flush(data, current)).finally(() => { this.pendingBytes -= bytes; });
    this.queue = send.catch(() => undefined);
    return send;
  }

  writeEvent(current: () => Promise<boolean>, event: () => unknown): Promise<void> {
    const send = this.queue.then(async () => {
      if (this.response.destroyed || this.response.writableEnded || !await current()) return;
      await this.flush(editorEventData(event()));
    });
    this.queue = send.catch(() => undefined);
    return send;
  }

  private async flush(data: string, current?: () => Promise<boolean>): Promise<void> {
    if (current && !await current()) return;
    const { response } = this;
    if (response.destroyed || response.writableEnded || response.write(data)) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { response.destroy(); done(); }, editorDrainTimeoutMs).unref();
      const done = () => {
        clearTimeout(timer);
        response.off('drain', done);
        response.off('close', done);
        response.off('error', done);
        resolve();
      };
      response.once('drain', done);
      response.once('close', done);
      response.once('error', done);
    });
  }
}

export function editorEventData(event: unknown): string { return `data: ${JSON.stringify(event)}\n\n`; }

export function gitSnapshotFrames(seq: number, statuses: readonly GitStatusEvent[]): GitSnapshotFrame[] {
  const header = { type: 'git-sync-snapshot-frame' as const, seq, index: 0, count: 1 };
  // Leave room for both frame counters at their maximum serialized width.
  const capacity = editorEventFrameLimit - Buffer.byteLength(editorEventData({ ...header, statuses: [] })) - 32;
  const pages: GitStatusEvent[][] = [[]];
  let used = 0;
  for (const status of statuses) {
    const bytes = Buffer.byteLength(JSON.stringify(status)) + 1;
    if (bytes >= capacity) throw new Error('Git status exceeds the event frame limit');
    if (used + bytes >= capacity) { pages.push([]); used = 0; }
    pages.at(-1)?.push(status);
    used += bytes;
  }
  return pages.map((page, index) => ({ ...header, index, count: pages.length, statuses: page }));
}

let sequence = 0;
export function nextGitEventSequence(): number { return ++sequence; }
