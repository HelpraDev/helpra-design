import { access } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToService, setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { Diagnostic } from '../contracts/common.js';
import type { RenderRecord } from '../contracts/render.js';
import { isCorruptRenderIndex, openRenderIndex, renderIndexPath, renderIndexRow, renderIndexWriter, sqliteErrorCode } from './render-index-store.js';
import { renderIdPattern } from './render-keys.js';

type IndexKey = 'frame' | 'revision' | 'build';
const CANDIDATE_BATCH_SIZE = 8;

export class RenderHistory {
 private db?: DatabaseSync;
 private worker?: Worker;
 private prepared?: Promise<void>;
 private importing?: Promise<void>;
 private unavailable = false;
 private verifyIntegrity = false;
 private closing = false;

 constructor(private readonly stateDir: string) {}

 prepare(): Promise<void> {
  if (this.db || this.closing) return Promise.resolve();
  return this.prepared ??= this.start().finally(() => { this.prepared = undefined; });
 }

 private disconnect(): void {
  const db = this.db;
  this.db = undefined;
  db?.close();
 }

 private markUnavailable(error?: unknown): void {
  this.unavailable = true;
  this.verifyIntegrity ||= isCorruptRenderIndex(error);
  this.disconnect();
 }

 private async start(): Promise<void> {
  try {
   await this.importing;
   if (this.closing) return;
   this.unavailable = false;
   const entry = import.meta.url.endsWith('.ts') ? './render-index-worker-entry.mjs' : './render-index-worker.js';
   const worker = new Worker(new URL(entry, import.meta.url), {
    workerData: { stateDir: this.stateDir, verifyIntegrity: this.verifyIntegrity },
    execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 },
   });
   this.worker = worker;
   const available = new Promise<void>(resolve => {
    worker.once('message', message => { if (message === 'available') resolve(); });
   });
   this.importing = new Promise<void>(resolve => {
    worker.once('error', error => { this.markUnavailable(error); });
    worker.once('exit', code => {
     if (code !== 0 && !this.closing) this.markUnavailable();
     this.worker = undefined;
     resolve();
    });
   });
   await Promise.race([available, this.importing]);
   if (this.closing || this.unavailable) return;
   this.db = openRenderIndex(this.stateDir, 0);
   this.db.exec('PRAGMA synchronous = NORMAL');
   this.verifyIntegrity = false;
  } catch (error) { this.markUnavailable(error); }
 }

 async finishImport(): Promise<void> {
  await this.importing;
 }

 *candidates(kind: IndexKey, key: string): Iterable<string> {
  const order = 'AND created_at IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT ?';
  let cursor: { createdAt: string; id: string } | undefined;
  while (this.db) {
   let rows;
   try {
    rows = cursor
     ? this.db.prepare(`SELECT id, created_at FROM renders WHERE ${kind} = ? AND (created_at, id) < (?, ?) ${order}`).all(key, cursor.createdAt, cursor.id, CANDIDATE_BATCH_SIZE)
     : this.db.prepare(`SELECT id, created_at FROM renders WHERE ${kind} = ? ${order}`).all(key, CANDIDATE_BATCH_SIZE);
   } catch (error) { this.markUnavailable(error); return; }
   for (const { id, created_at } of rows) {
    if (typeof id !== 'string' || typeof created_at !== 'string') continue;
    cursor = { id, createdAt: created_at };
    if (renderIdPattern.test(id)) yield id;
   }
   if (!cursor || rows.length < CANDIDATE_BATCH_SIZE) return;
  }
 }

 async save(record: RenderRecord): Promise<void> {
  const row = renderIndexRow(record.renderId, record);
  await this.write(db => renderIndexWriter(db)(row));
 }

 async discard(id: string, recordExists: boolean): Promise<void> {
  // A record with a missing output can become usable again after reconciliation.
  await this.write(db => {
   if (recordExists) {
    db.prepare('UPDATE renders SET frame = NULL, revision = NULL, build = NULL, invalid = 1 WHERE id = ?').run(id);
   } else db.prepare('DELETE FROM renders WHERE id = ?').run(id);
  });
 }

 async forgetBuilds(ids: readonly string[]): Promise<void> {
  if (!this.db) {
   if (!this.prepared && !await access(renderIndexPath(this.stateDir)).then(() => true, () => false)) return;
   await this.prepare();
  }
  // Wait out any importer that could have inspected output before quarantine.
  await this.finishImport();
  for (let offset = 0; offset < ids.length; offset += 256) {
   const written = await this.write(db => db.prepare(`
    INSERT INTO renders(id, invalid)
    SELECT value, 0 FROM json_each(?) WHERE true
    ON CONFLICT(id) DO UPDATE SET frame = NULL, revision = NULL, build = NULL, invalid = 0
   `).run(JSON.stringify(ids.slice(offset, offset + 256))));
   if (!written) throw new Error('Could not retire preview reuse keys');
   if (offset + 256 < ids.length) await yieldToService();
  }
 }

 private async write(write: (db: DatabaseSync) => void): Promise<boolean> {
  for (const backoff of [10, 20, 40, 80, 0]) {
   if (!this.db) return false;
   try { write(this.db); return true; }
   catch (error) {
    // Reconciliation and other renderer processes can briefly hold the WAL writer lock.
    if (sqliteErrorCode(error) !== 5) { this.markUnavailable(error); return false; }
    if (backoff) await delay(backoff);
   }
  }
  this.markUnavailable();
  return false;
 }

 warnings(): Diagnostic[] {
  const warnings: Diagnostic[] = [];
  try {
   if (this.db?.prepare('SELECT 1 FROM renders WHERE invalid = 1 LIMIT 1').get()) {
    warnings.push({ code: 'render_record_unavailable', severity: 'warning', message: 'A persisted render or its output was unavailable and skipped.' });
   }
  } catch (error) { this.markUnavailable(error); }
  if (this.unavailable) warnings.push({ code: 'render_index_unavailable', severity: 'warning', message: 'The render history index is unavailable. Saved previews can still be opened by render ID.' });
  return warnings;
 }

 async close(): Promise<void> {
  this.closing = true;
  await this.worker?.terminate();
  this.disconnect();
 }
}
