import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToService } from 'node:timers/promises';
import { z } from 'zod';
import type { TopologyDecision } from './preview-cache-record.js';
import type { MeasuredPreview } from './preview-cache-tree.js';

export interface Candidate extends MeasuredPreview {
 id: string;
 recency: number;
 currentKey?: string;
 selection?: TopologyDecision;
 digest?: string;
 createdAt?: number;
}

const rowSchema = z.object({
 id: z.string(), bytes: z.number(), used_at: z.number(), recency: z.number(), fingerprint: z.string(),
 dev: z.string(), ino: z.string(), ctime: z.string(),
});

const batchSize = 64;
const removable = `eligible = 1 AND NOT EXISTS (SELECT 1 FROM uncertain WHERE group_key = builds.group_key) AND (selected = 'removed' OR
 (group_key IS NULL AND priority = 0) OR id != (
  SELECT id FROM defaults WHERE group_key = builds.group_key
 ))`;

/** SQLite's temporary database holds the ordered inventory with a bounded page cache. */
export class PreviewInventory {
 private readonly db = new DatabaseSync('');
 private readonly insert;
 constructor() {
  this.db.exec(`
   PRAGMA cache_size = -2048;
   PRAGMA temp_store = FILE;
   CREATE TABLE builds (
    id TEXT PRIMARY KEY, bytes INTEGER, used_at REAL, recency REAL, fingerprint TEXT,
    dev TEXT, ino TEXT, ctime TEXT, group_key TEXT, selected TEXT, priority REAL, created_at REAL,
    eligible INTEGER, digest TEXT
   ) STRICT;
   CREATE INDEX by_age ON builds(eligible, recency, id);
   CREATE INDEX by_group ON builds(group_key, selected DESC, priority DESC, created_at DESC, id DESC)
    WHERE selected IN ('preferred', 'marked');
   CREATE TABLE uncertain (group_key TEXT PRIMARY KEY) WITHOUT ROWID;
   CREATE TABLE defaults (group_key TEXT PRIMARY KEY, id TEXT NOT NULL) WITHOUT ROWID;
  `);
  this.insert = this.db.prepare('INSERT INTO builds VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
 }

 add(entry: Candidate, eligible: boolean): void {
  const selection = entry.digest && entry.selection === 'preferred' ? 'preferred'
   : entry.digest && entry.currentAt > 0 && entry.selection !== 'removed' ? 'marked' : entry.selection === 'removed' ? 'removed' : 'alternative';
  this.insert.run(entry.id, entry.bytes, entry.usedAt, entry.recency, entry.fingerprint, entry.stat.dev, entry.stat.ino,
   entry.stat.changed, entry.currentKey ?? null, selection, entry.currentAt, entry.createdAt ?? 0, Number(eligible), entry.digest ?? null);
 }

 async verifyDefaults(verify: (id: string, digest: string) => Promise<string | undefined>, checkpoint: () => Promise<void>, onError: (error: unknown) => void) {
  const candidates = this.db.prepare(`
   SELECT group_key, id, digest FROM builds WHERE selected IN ('preferred', 'marked')
   ORDER BY group_key, selected DESC, priority DESC, created_at DESC, id DESC
  `);
  const keep = this.db.prepare('INSERT INTO defaults VALUES (?, ?)');
  const protect = this.db.prepare('INSERT OR IGNORE INTO uncertain VALUES (?)');
  let verifiedGroup: string | undefined;
  for (const row of candidates.iterate()) {
   await checkpoint();
   const key = String(row.group_key), id = String(row.id);
   if (key === verifiedGroup) continue;
   try {
    const digest = await verify(id, String(row.digest));
    if (digest === undefined) continue;
    if (digest !== row.digest) throw new Error('Preview candidate changed during verification');
    keep.run(key, id);
   } catch (error) {
    protect.run(key);
    onError(error);
   }
   verifiedGroup = key;
  }
 }

 async *byAge(direction: 'ASC' | 'DESC' = 'ASC') {
  const read = this.db.prepare(`
   SELECT id, bytes, used_at, recency, fingerprint, dev, ino, ctime FROM builds WHERE ${removable} AND (recency, id) ${direction === 'ASC' ? '>' : '<'} (?, ?)
   ORDER BY recency ${direction}, id ${direction} LIMIT ?
  `);
  let time = direction === 'ASC' ? -1 : Number.MAX_VALUE, id = '';
  for (;;) {
   const rows = read.all(time, id, batchSize);
   for (const row of rows) {
    const value = rowSchema.parse(row);
    time = value.recency;
    id = value.id;
    yield { id, bytes: value.bytes, usedAt: value.used_at, fingerprint: value.fingerprint,
     currentAt: 0, recency: time, stat: { dev: value.dev, ino: value.ino, changed: value.ctime } };
   }
   if (rows.length < batchSize) break;
   await yieldToService();
  }
 }

 close(): void { this.db.close(); }
}
