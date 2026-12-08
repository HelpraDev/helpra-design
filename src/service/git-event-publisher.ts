import type { ServerResponse } from 'node:http';
import { editorEventFrameLimit, type GitEditorEvent } from '../contracts/external-editor-events.js';
import { editorEventData, EditorEventWriter } from './editor-event-writer.js';

const bufferLimit = 4 * editorEventFrameLimit;

export class GitEventPublisher {
  private readonly pending = new Map<string, { event: GitEditorEvent; bytes: number }>();
  private buffered = 0;
  private running = false;
  private requestedSnapshot = 0;
  private publishedSnapshot = -1;

  private get needsSnapshot() { return this.publishedSnapshot !== this.requestedSnapshot; }

  constructor(private readonly response: ServerResponse, private readonly writer: EditorEventWriter, private readonly ports: {
    snapshot(): Promise<boolean>;
    project(event: GitEditorEvent): Promise<GitEditorEvent | undefined>;
    onError(error: unknown): void;
  }) {}

  start(): void { this.run(); }

  refreshSnapshot(): void {
    this.requestedSnapshot++;
    this.run();
  }

  add(event: GitEditorEvent): void {
    if (this.response.destroyed || this.response.writableEnded) return;
    const key = event.type === 'git-sync-state' ? JSON.stringify([event.target, event.targetId]) : event.systemId;
    const previous = this.pending.get(key);
    if (previous?.event.type === 'git-sync-state' && event.type === 'git-sync-state' &&
      (previous.event.seq ?? 0) > (event.seq ?? 0)) return;
    const bytes = Buffer.byteLength(editorEventData(event));
    this.buffered += bytes - (previous?.bytes ?? 0);
    if (this.buffered > bufferLimit) {
      this.response.destroy();
      return;
    }
    this.pending.set(key, { event, bytes });
    this.run();
  }

  private run(): void {
    if (this.running || this.response.destroyed || this.response.writableEnded) return;
    this.running = true;
    void this.pump().catch(error => {
      this.ports.onError(error);
      this.response.end();
    }).finally(() => {
      this.running = false;
      if (this.needsSnapshot || this.pending.size) this.run();
    });
  }

  private async pump() {
    for (let attempt = 0; this.needsSnapshot && !this.response.destroyed && !this.response.writableEnded; attempt++) {
      if (attempt === 3) { this.response.end(); return; }
      const generation = this.requestedSnapshot;
      if (await this.ports.snapshot()) this.publishedSnapshot = generation;
    }
    for (const key of this.pending.keys()) {
      if (this.response.destroyed || this.response.writableEnded) return;
      const queued = this.pending.get(key);
      if (!queued) continue;
      this.pending.delete(key);
      this.buffered -= queued.bytes;
      let data: GitEditorEvent | undefined;
      const refresh = async () => {
        data = await this.ports.project(queued.event);
        return Boolean(data);
      };
      await this.writer.writeEvent(refresh, () => data);
      if (this.needsSnapshot) return;
    }
  }
}
