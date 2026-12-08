import { hasCompletePreviewOutput } from './preview-output-store.js';
import { mkdirSync, opendirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { parentPort, workerData } from 'node:worker_threads';
import { renderRecordSchema, type RenderRecord } from '../contracts/render.js';
import { isMissing } from '../project/paths.js';
import { isCorruptRenderIndex, renderIndexRow, renderIndexWriter } from './render-index-store.js';
import { openInitializedIndex, recoverRenderIndex } from './render-index-recovery.js';
import { renderIdPattern } from './render-keys.js';

const INITIAL_DIRECTORY_ENTRIES = 2048;
const BATCH_SIZE = 256;
let published = false;

function directoryStamp(directory: string): string {
 try {
  const { dev, ino, mtimeNs, ctimeNs } = statSync(directory, { bigint: true });
  return [dev, ino, mtimeNs, ctimeNs].join(':');
 } catch (error) {
  if (isMissing(error)) return 'missing';
  throw error;
 }
}

function readRecord(filename: string, id: string): RenderRecord | undefined | null {
 try {
  const parsed = renderRecordSchema.safeParse(JSON.parse(readFileSync(filename, 'utf8')) as unknown);
  return parsed.success && parsed.data.renderId === id ? parsed.data : undefined;
 } catch (error) {
  if (isMissing(error)) return null;
  if (error instanceof SyntaxError) return undefined;
  throw error;
 }
}

function rowFor(id: string, record: RenderRecord | undefined) {
 return renderIndexRow(id, record, Boolean(record && hasCompletePreviewOutput(canonicalState, record)));
}

function retryInvalidRecords(db: DatabaseSync, directory: string): void {
 const saveRecord = renderIndexWriter(db);
 const removeRecord = db.prepare('DELETE FROM renders WHERE id = ? AND invalid = 1');
 const invalid = db.prepare('SELECT id FROM renders WHERE invalid = 1 AND id > ? ORDER BY id LIMIT ?');
 let after = '';
 for (;;) {
  const rows = invalid.all(after, BATCH_SIZE);
  for (const { id } of rows) {
   if (typeof id !== 'string') continue;
   after = id;
   if (!renderIdPattern.test(id)) continue;
   const record = readRecord(path.join(directory, id + '.json'), id);
   if (record) saveRecord(rowFor(id, record));
   else if (record === null) removeRecord.run(id);
  }
  if (rows.length < BATCH_SIZE) return;
 }
}

// Keep the large walk off the service thread. Previously rejected rows also
// need a retry when an in-place JSON repair leaves the directory stamp intact.
function reconcile(db: DatabaseSync, directory: string): void {
 const stamp = () => directoryStamp(directory) + '|' + directoryStamp(path.join(canonicalState, 'builds'));
 const before = stamp();
 const recordsExist = directoryStamp(directory) !== 'missing';
 retryInvalidRecords(db, directory);
 const saveRecord = renderIndexWriter(db);
 if (db.prepare('SELECT stamp FROM indexed_directory WHERE id = 1').get()?.stamp === before) return;
 if (recordsExist) {
  const hasRecord = db.prepare('SELECT 1 FROM renders WHERE id = ? AND (build IS NOT NULL OR created_at IS NULL)');
  const dir = opendirSync(directory, { bufferSize: BATCH_SIZE });
  let processed = 0;
  try {
   for (;;) {
    const rows: ReturnType<typeof renderIndexRow>[] = [];
    let finished = false;
    for (let index = 0; index < BATCH_SIZE; index++) {
     const entry = dir.readSync();
     if (!entry) { finished = true; break; }
     if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
     const id = entry.name.slice(0, -'.json'.length);
     if (!renderIdPattern.test(id) || hasRecord.get(id)) continue;
     const record = readRecord(path.join(directory, entry.name), id);
     if (record !== null) rows.push(rowFor(id, record));
    }
    if (rows.length) {
     db.exec('BEGIN IMMEDIATE');
     for (const row of rows) saveRecord(row);
     db.exec('COMMIT');
    }
    if (finished) break;
    processed += BATCH_SIZE;
    // Let builds use the available rows while a large legacy history catches up.
    if (processed === INITIAL_DIRECTORY_ENTRIES) {
     published = true;
     parentPort?.postMessage('available');
    }
   }
  } finally { dir.closeSync(); }
 }
 if (stamp() === before) {
  db.prepare('INSERT OR REPLACE INTO indexed_directory (id, stamp) VALUES (1, ?)').run(before);
 }
}

const { stateDir, verifyIntegrity } = z.object({ stateDir: z.string(), verifyIntegrity: z.boolean() }).parse(workerData);
mkdirSync(stateDir, { recursive: true });
const canonicalState = realpathSync(stateDir);
const directory = path.join(stateDir, 'renders');
function reconcileAndClose(db: DatabaseSync): void {
 try { reconcile(db, directory); }
 finally { db.close(); }
}

try {
 reconcileAndClose(openInitializedIndex(stateDir, verifyIntegrity));
} catch (error) {
 // Once a reader has opened this index, let it disconnect before retrying repair.
 if (published || !isCorruptRenderIndex(error)) throw error;
 reconcileAndClose(await recoverRenderIndex(stateDir));
}
