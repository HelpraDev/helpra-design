import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const time = z.number().int().nonnegative();
export const previewClockSampleSchema = z.strictObject({ boot: z.uuidv4(), wall: time, uptime: time });
export type PreviewClockSample = z.infer<typeof previewClockSampleSchema>;
const savedClockSchema = previewClockSampleSchema.extend({ logical: time });
let boot: string | undefined;

function bootIdentity(): string {
 // An unverified boot only shares continuity within the same running service process.
 if (process.platform === 'linux') {
  try { return previewClockSampleSchema.shape.boot.parse(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()); }
  catch { /* Use a process-specific epoch when a boot ID cannot be verified. */ }
 }
 return randomUUID();
}

export function previewClockSample(): PreviewClockSample {
 return { boot: boot ??= bootIdentity(), wall: Date.now(), uptime: Math.floor(os.uptime() * 1000) };
}

export function continuousPreviewClock(previous: PreviewClockSample, sample: PreviewClockSample): boolean {
 const elapsed = sample.uptime - previous.uptime;
 // Allow for system uptime sampling granularity when detecting a wall clock rollback.
 return previous.boot === sample.boot && elapsed >= 0 && sample.wall >= previous.wall &&
  sample.wall + 2000 >= previous.wall + elapsed;
}

export function observePreviewClock(db: DatabaseSync, sample: PreviewClockSample): number {
 const saved = savedClockSchema.safeParse(db.prepare('SELECT boot, wall, uptime, logical FROM preview_lease_clock').get());
 const previous = saved.success ? saved.data : undefined;
 const elapsed = previous?.boot === sample.boot ? Math.max(sample.uptime - previous.uptime, 0) : 0;
 const logical = previous ? previous.logical + elapsed : sample.uptime;
 if (!previous || !continuousPreviewClock(previous, sample)) {
  db.prepare('UPDATE preview_asset_leases SET expires_at = 0, recover_until = 0, document_expires_at = 0').run();
  db.prepare(`UPDATE resource_grants SET preview_deadline = 0, preview_retired_at = ?
   WHERE preview_deadline IS NOT NULL AND preview_retired_at IS NULL`).run(logical);
 }
 if (!previous || previous.boot !== sample.boot || previous.uptime !== sample.uptime || previous.wall !== sample.wall) {
  db.prepare(`
   INSERT INTO preview_lease_clock (singleton, boot, wall, uptime, logical) VALUES (1, ?, ?, ?, ?)
   ON CONFLICT(singleton) DO UPDATE SET boot = excluded.boot, wall = excluded.wall, uptime = excluded.uptime, logical = excluded.logical
  `).run(sample.boot, sample.wall, sample.uptime, logical);
 }
 return logical;
}
