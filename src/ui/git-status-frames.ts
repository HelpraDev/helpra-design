import { gitSnapshotFrameSchema, gitStatusEventSchema, type GitSnapshotFrame, type GitStatusEvent } from '../contracts/external-editor-events.js';

export class GitStatusFrames {
  private completed = 0;
  private pending?: { seq: number; count: number; frames: Map<number, GitSnapshotFrame['statuses']> };
  private readonly updates = new Map<string, GitStatusEvent>();

  receive(event: unknown): unknown {
    const frame = gitSnapshotFrameSchema.safeParse(event);
    if (frame.success) return this.snapshot(frame.data);
    const status = gitStatusEventSchema.safeParse(event);
    if (!status.success || status.data.seq === undefined) return event;
    const value = status.data;
    const seq = status.data.seq;
    const key = JSON.stringify([value.target, value.targetId]);
    if (seq <= this.completed || seq <= (this.updates.get(key)?.seq ?? 0)) return undefined;
    this.updates.set(key, value);
    return this.pending || !this.completed ? undefined : value;
  }

  private snapshot(frame: GitSnapshotFrame) {
    if (frame.seq <= this.completed || frame.index >= frame.count || frame.seq < (this.pending?.seq ?? 0)) return;
    if (this.pending?.seq !== frame.seq) this.pending = { seq: frame.seq, count: frame.count, frames: new Map() };
    if (this.pending.count !== frame.count) return;
    this.pending.frames.set(frame.index, frame.statuses);
    if (this.pending.frames.size !== frame.count) return;
    const statuses = new Map<string, GitStatusEvent>();
    for (const page of this.pending.frames.values()) for (const item of page) {
      statuses.set(JSON.stringify([item.target, item.targetId]), item);
    }
    for (const [key, value] of this.updates) {
      if ((value.seq ?? 0) > frame.seq) statuses.set(key, value);
      else this.updates.delete(key);
    }
    this.pending = undefined;
    this.completed = frame.seq;
    return { type: 'git-sync-snapshot', seq: frame.seq, statuses: [...statuses.values()] };
  }
}
