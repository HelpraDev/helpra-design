import { previewLeaseLifetimeMs } from '../contracts/preview-lease.js';
import { lutimes } from 'node:fs/promises';
import path from 'node:path';
import { preparePreviewClock } from './preview-cache-clock.js';
import { previewBuildsRoot } from './preview-build-paths.js';

const persistenceIntervalMs = 30_000;
const maximumRecentUses = 4096;

interface AccessTime {
 wallTime: number;
 monotonicTime: number;
 persistedAt: number;
 writing?: Promise<void>;
}

export class PreviewCacheAccess {
 private readonly epoch = Date.now() - performance.now();
 private readonly started = performance.now();
 private runningRecorded = false;
 private failedWrite = false;
 private preparing?: Promise<void>;
 private finishClock?: (clean: boolean) => Promise<void>;
 private readonly recent = new Map<string, AccessTime>();

 constructor(private readonly stateDir: string) {}

 prepare(retry = false): Promise<void> {
  if (retry && !this.runningRecorded && this.finishClock) this.preparing = undefined;
  return this.preparing ??= preparePreviewClock(this.stateDir).then(({ running, finish }) => {
   this.runningRecorded = running;
   this.finishClock = finish;
  });
 }

 get maySweep(): boolean { return this.runningRecorded; }

 recency(id: string, diskTime: number): number {
  return Math.max(this.recent.get(id)?.wallTime ?? 0, diskTime);
 }

 inStartupGrace(graceMs: number): boolean {
  return performance.now() - this.started < Math.max(graceMs, previewLeaseLifetimeMs);
 }

 protected(id: string, diskTime: number, graceMs: number): boolean {
  const now = performance.now();
  const recent = this.recent.get(id);
  // A previous clean record cannot prove there was no intervening read-only run.
  // Give every startup full grace and suspend eviction while its own epoch cannot be recorded.
  if (!this.runningRecorded || this.inStartupGrace(graceMs)) return true;
  // A crash can lose hits made just after the last persisted touch. Use the
  // same conservative margin on restart even when there was a clean close.
  if (!(diskTime > 0) || !Number.isFinite(diskTime)) return true;
  return (recent && now - recent.monotonicTime < graceMs) ||
   this.epoch + now - diskTime < graceMs + (recent ? 0 : persistenceIntervalMs);
 }

 forget(id: string): void { this.recent.delete(id); }

 async use(id: string): Promise<void> {
  const now = performance.now();
  const entry = this.recent.get(id) ?? { wallTime: 0, monotonicTime: -Infinity, persistedAt: -Infinity };
  entry.monotonicTime = now;
  entry.wallTime = this.epoch + now;
  this.recent.delete(id);
  this.recent.set(id, entry);
  const oldest = this.recent.keys().next();
  if (this.recent.size > maximumRecentUses && !oldest.done) {
   const previous = this.recent.get(oldest.value);
   this.recent.delete(oldest.value);
   if (previous) await this.persist(oldest.value, previous, true);
  }
  await this.prepare();
  if (entry.wallTime - entry.persistedAt >= persistenceIntervalMs) await this.persist(id, entry);
 }

 async close(): Promise<void> {
  if (!this.preparing) return;
  await this.preparing;
  for (const [id, entry] of this.recent) await this.persist(id, entry, true);
  await this.finishClock?.(this.runningRecorded && !this.failedWrite).catch(() => undefined);
 }

 private async persist(id: string, entry: AccessTime, flush = false): Promise<void> {
  if (entry.writing) {
   await entry.writing;
   if (!flush) return;
  }
  const at = entry.wallTime;
  if (entry.persistedAt >= at) return;
  entry.writing = (async () => {
   try {
    const root = await previewBuildsRoot(this.stateDir);
    await lutimes(path.join(root, id), at / 1000, at / 1000);
    entry.persistedAt = at;
   } catch { this.failedWrite = true; }
  })();
  await entry.writing;
  entry.writing = undefined;
 }
}
