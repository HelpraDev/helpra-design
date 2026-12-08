import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { publishOperationIdSchema } from '../contracts/publication-publish.schemas.js';
import type { PublicationIdentity } from './publish-identity.types.js';
import { assertIpcDirectory, canonicalIpcJson, readIpcJson } from './publish-files.js';

const identitySchema = z.strictObject({ operationId: publishOperationIdSchema, requestFingerprint: z.string().length(71).regex(/^sha256:[a-f0-9]{64}$/), sourceCommit: z.string().length(40).regex(/^[a-f0-9]{40}$/) });
const readySchema = z.strictObject({ version: z.literal(1), databaseId: z.string().length(64).regex(/^[a-f0-9]{64}$/), schemaDigest: z.string().length(64).regex(/^[a-f0-9]{64}$/) });
const workerResult = z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(false) }), z.strictObject({ ok: z.literal(true), identity: identitySchema.nullable() })]);
const maximumBytes = 32 * 1024 * 1024;
let workers = 0;

// SQLite supplies transactional identity storage and integrity checks; this worker
// bounds corrupt/slow-store lookups without blocking the HTTP gateway event loop.
const queryWorker = `
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
let db;
try {
 db = new DatabaseSync(workerData.filename, { readOnly: true, timeout: 200 });
 db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=200; BEGIN');
 const objects = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").all();
 const schema = objects.map(row => [row.type,row.name,row.tbl_name,row.sql]);
 const digest = createHash('sha256').update(JSON.stringify(schema),'utf8').digest('hex');
 const metadata = db.prepare('SELECT database_id FROM registry_meta').all();
 if (digest !== workerData.schemaDigest || metadata.length !== 1 || metadata[0].database_id !== workerData.databaseId) throw Error('registry');
 const row = db.prepare('SELECT operation_id AS operationId, fingerprint AS requestFingerprint, source_commit AS sourceCommit FROM identity WHERE operation_id = ?').get(workerData.operationId);
 if (!row) {
  const check = db.prepare('PRAGMA quick_check(1)').all();
  if (check.length !== 1 || check[0].quick_check !== 'ok') throw Error('integrity');
 }
 db.exec('COMMIT'); db.close(); db = undefined;
 parentPort.postMessage({ok:true,identity:row ?? null});
} catch { try { db?.close(); } catch {} parentPort.postMessage({ok:false}); }
`;

function unavailable(): DesignError { return new DesignError('service_unavailable', 'Publication identity storage is unavailable'); }

async function configuration(directory: string): Promise<{ filename: string; databaseId: string; schemaDigest: string }> {
 await assertIpcDirectory(directory);
 const folder = await lstat(directory);
 if (folder.mode & 0o022) throw unavailable();
 const ready = await readIpcJson(path.join(directory, 'ready.json'), 1024);
 if (!ready) throw unavailable();
 const marker = readySchema.parse(ready.value);
 if (ready.text !== canonicalIpcJson(marker)) throw unavailable();
 const filename = path.join(directory, 'identity.sqlite'), info = await lstat(filename);
 if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maximumBytes || info.uid !== folder.uid || info.mode & 0o007 || await realpath(filename) !== filename) throw unavailable();
 const journal = path.join(directory, 'identity.sqlite-journal'), journalInfo = await lstat(journal);
 if (!journalInfo.isFile() || journalInfo.isSymbolicLink() || journalInfo.nlink !== 1 || journalInfo.size > 2 * maximumBytes || journalInfo.uid !== folder.uid || journalInfo.mode & 0o007 || await realpath(journal) !== journal) throw unavailable();
 const handle = await open(journal, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 try {
  const before = await handle.stat(), header = Buffer.alloc(8);
  const { bytesRead } = await handle.read(header, 0, header.length, 0), after = await handle.stat();
  if (!before.isFile() || before.nlink !== 1 || before.uid !== folder.uid || bytesRead !== 8 || header.some(byte => byte !== 0) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw unavailable();
 } finally { await handle.close(); }
 return { filename, databaseId: marker.databaseId, schemaDigest: marker.schemaDigest };
}

/** A failed or incomplete registry never answers that an ID is unknown. */
export async function findPublicationIdentity(directory: string, operationId: string): Promise<PublicationIdentity | undefined> {
 try {
  publishOperationIdSchema.parse(operationId);
  const config = await configuration(directory);
  if (workers >= 2) throw unavailable();
  const value: unknown = await new Promise((resolve, reject) => {
   let settled = false;
   const worker = new Worker(queryWorker, { eval: true, execArgv: ['--input-type=module'], workerData: { ...config, operationId } });
   workers++;
   const timer = setTimeout(() => { if (!settled) { settled = true; reject(unavailable()); void worker.terminate(); } }, 2000);
   worker.once('message', message => { if (!settled) { settled = true; clearTimeout(timer); resolve(message); } });
   worker.once('error', () => { if (!settled) { settled = true; clearTimeout(timer); reject(unavailable()); } });
   worker.once('exit', () => { workers--; if (!settled) { settled = true; clearTimeout(timer); reject(unavailable()); } });
  });
  const parsed = workerResult.parse(value);
  if (!parsed.ok) throw unavailable();
  return parsed.identity ?? undefined;
 } catch (error) { if (error instanceof DesignError) throw error; throw unavailable(); }
}

/** Called only by the single app writer after checking capacity and before enqueue. */
export async function insertPublicationIdentity(directory: string, identity: PublicationIdentity): Promise<void> {
 let database: DatabaseSync | undefined;
 try {
  const value = identitySchema.parse(identity), config = await configuration(directory);
  const { DatabaseSync } = await import('node:sqlite');
  database = new DatabaseSync(config.filename, { timeout: 200 });
  database.exec('PRAGMA journal_mode=PERSIST; PRAGMA synchronous=FULL; PRAGMA busy_timeout=200; PRAGMA max_page_count=8192; BEGIN IMMEDIATE');
  const objects = database.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name').all();
  const schema = objects.map(row => [row.type, row.name, row.tbl_name, row.sql]);
  const digest = createHash('sha256').update(JSON.stringify(schema), 'utf8').digest('hex');
  const metadata = database.prepare('SELECT database_id FROM registry_meta').all();
  if (digest !== config.schemaDigest || metadata.length !== 1 || metadata[0]?.database_id !== config.databaseId) throw unavailable();
  database.prepare('INSERT INTO identity (operation_id,fingerprint,source_commit) VALUES (?,?,?)').run(value.operationId, value.requestFingerprint, value.sourceCommit);
  database.exec('COMMIT');
 } catch (error) {
  try { database?.exec('ROLLBACK'); } catch { /* An uncommitted identity is never acknowledged. */ }
  if (error instanceof DesignError) throw error;
  throw unavailable();
 } finally { database?.close(); }
}
