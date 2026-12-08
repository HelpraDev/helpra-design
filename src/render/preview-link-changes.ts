import { DatabaseSync } from 'node:sqlite';
import type { EntryIdentity } from './preview-cache-fs.js';
import type { MaintenanceBudget } from '../shared/maintenance-budget.js';
import type { NativeDeletion } from './preview-delete-backend.js';

/** Count distinct directory entries, even when a build is measured twice or moved to a slot. */
export class PreviewLinkChanges {
 private readonly db = new DatabaseSync('');
 private readonly insert;
 private readonly increment;
 private readonly lookup;
 private readonly advance;
 private readonly origin;
 private readonly remember;
 private closed = false;
 private readonly exclude;
 private readonly exclusion;
 private readonly observeSlotInode;
 private readonly holdSlot;

 constructor() {
  this.db.exec(`
   PRAGMA cache_size = -512;
   CREATE TABLE names (parent TEXT, name TEXT, PRIMARY KEY(parent,name)) WITHOUT ROWID;
   CREATE TABLE counts (dev TEXT, ino TEXT, changed TEXT, n INTEGER, PRIMARY KEY(dev,ino,changed)) WITHOUT ROWID;
   CREATE TABLE held_inodes (dev TEXT, ino TEXT, counted INTEGER, PRIMARY KEY(dev,ino)) WITHOUT ROWID;
   CREATE TABLE slot_inodes (dev TEXT, ino TEXT, slot TEXT, PRIMARY KEY(dev,ino,slot)) WITHOUT ROWID;
   CREATE TABLE held_slots (slot TEXT PRIMARY KEY) WITHOUT ROWID;
   CREATE TABLE changes (dev TEXT, ino TEXT, changed TEXT, original TEXT, PRIMARY KEY(dev,ino,changed)) WITHOUT ROWID;
  `);
  this.insert = this.db.prepare('INSERT OR IGNORE INTO names VALUES (?,?)');
  this.increment = this.db.prepare('INSERT INTO counts VALUES (?,?,?,1) ON CONFLICT DO UPDATE SET n=n+1');
  this.lookup = this.db.prepare('SELECT n FROM counts WHERE dev=? AND ino=? AND changed=?');
  this.observeSlotInode = this.db.prepare('INSERT OR IGNORE INTO slot_inodes VALUES (?,?,?)');
  this.holdSlot = this.db.prepare('INSERT OR IGNORE INTO held_slots VALUES (?)');
  this.exclusion = this.db.prepare(`
   SELECT CASE WHEN EXISTS (
    SELECT 1 FROM slot_inodes JOIN held_slots USING(slot) WHERE dev=:dev AND ino=:ino
   ) THEN 1 ELSE (SELECT counted FROM held_inodes WHERE dev=:dev AND ino=:ino) END AS counted
  `);
  this.exclude = this.db.prepare('INSERT INTO held_inodes VALUES (?,?,?) ON CONFLICT DO UPDATE SET counted=MAX(counted,excluded.counted)');
  this.advance = this.db.prepare('UPDATE counts SET changed=?, n=n-1 WHERE dev=? AND ino=? AND changed=?');
  this.origin = this.db.prepare('SELECT original FROM changes WHERE dev=? AND ino=? AND changed=?');
  this.remember = this.db.prepare('INSERT OR IGNORE INTO changes VALUES (?,?,?,?)');
 }

 observe(parent: string, name: string, entry: EntryIdentity) {
  if (this.insert.run(parent, name).changes) this.increment.run(entry.dev, entry.ino, entry.changed);
 }

 count(entry: EntryIdentity): number { return Number(this.lookup.get(entry.dev, entry.ino, entry.changed)?.n ?? 0); }

 membership(entry: EntryIdentity, nlink: bigint): 'verified' | 'pending' | 'unknown' {
  const complete = this.count(entry) === Number(nlink);
  const held = this.exclusion.get({ dev: entry.dev, ino: entry.ino })?.counted;
  // A failed admission contributed no names. A hold after admission or a
  // failed receipt can make even an exact link count unsafe.
  if (held === 1 || held === 0 && !complete) return 'pending';
  return complete ? 'verified' : 'unknown';
 }

 slotCensus(slot: string): Pick<PreviewLinkChanges, 'observe'> {
  return { observe: (parent, name, entry) => {
   this.observe(parent, name, entry);
   this.observeSlotInode.run(entry.dev, entry.ino, slot);
  } };
 }

 async inventorySlot(scan: () => Promise<void>): Promise<void> {
  this.db.exec('SAVEPOINT slot');
  try { await scan(); }
  catch (error) { this.db.exec('ROLLBACK TO slot'); throw error; }
  finally { this.db.exec('RELEASE slot'); }
 }

 excludeSlot(slot: string): void { this.holdSlot.run(slot); }

 async excludeMembers(members: Iterable<readonly [string, EntryIdentity & { directory: boolean }]>, budget: MaintenanceBudget, alreadyCounted = false) {
  for (const [, entry] of members) {
   await budget.checkpoint();
   if (!entry.directory) this.exclude.run(entry.dev, entry.ino, Number(alreadyCounted));
  }
 }

 original(entry: EntryIdentity): string {
  return String(this.origin.get(entry.dev, entry.ino, entry.changed)?.original ?? entry.changed);
 }

 async watch(slot: string, members: Iterable<readonly [string, EntryIdentity & { directory: boolean }]>,
  backend: NativeDeletion, budget: MaintenanceBudget, signal: AbortSignal, recovering = false) {
  const batch: EntryIdentity[] = [];
  // A new slot needs a durable receipt only when another approved name of the
  // inode will survive inside it. Other already-pending slots enroll on recovery.
  const seen = new Set<string>();
  for (const [, entry] of members) {
   await budget.checkpoint();
   if (entry.directory || !this.count(entry)) continue;
   const key = entry.dev + '/' + entry.ino + '/' + entry.changed;
   if (recovering || seen.has(key)) batch.push(entry);
   else seen.add(key);
   if (batch.length === 128) await backend.progress({ action: 'watch', slot, entries: batch.splice(0) }, signal);
  }
  if (batch.length) await backend.progress({ action: 'watch', slot, entries: batch }, signal);
 }

 record(entry: EntryIdentity, changed: string): void {
  this.remember.run(entry.dev, entry.ino, changed, this.original(entry));
  this.advance.run(changed, entry.dev, entry.ino, entry.changed);
 }

 close(): void { if (!this.closed) { this.closed = true; this.db.close(); } }
}
