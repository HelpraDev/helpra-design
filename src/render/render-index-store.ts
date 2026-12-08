import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { RenderRecord } from '../contracts/render.js';
import { readyRenderKeys } from './render-keys.js';

export function renderIndexPath(stateDir: string): string {
 return path.join(stateDir, 'render-index-v1.sqlite');
}

export function openRenderIndex(stateDir: string, timeout: number): DatabaseSync {
 return new DatabaseSync(renderIndexPath(stateDir), { timeout });
}

export function sqliteErrorCode(error: unknown): number | undefined {
 return error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' ? error.errcode & 0xff : undefined;
}

export function isCorruptRenderIndex(error: unknown): boolean {
 const code = sqliteErrorCode(error);
 return code === 11 || code === 26; // SQLITE_CORRUPT or SQLITE_NOTADB.
}

export function initializeRenderIndex(db: DatabaseSync): void {
 db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS renders (
   id TEXT PRIMARY KEY,
   frame TEXT,
   revision TEXT,
   build TEXT,
   created_at TEXT,
   invalid INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS by_frame ON renders(frame, created_at DESC, id DESC) WHERE frame IS NOT NULL;
  CREATE INDEX IF NOT EXISTS by_revision ON renders(revision, created_at DESC, id DESC) WHERE revision IS NOT NULL;
  CREATE INDEX IF NOT EXISTS by_build ON renders(build, created_at DESC, id DESC) WHERE build IS NOT NULL;
  CREATE INDEX IF NOT EXISTS bad_records ON renders(invalid) WHERE invalid = 1;
  CREATE TABLE IF NOT EXISTS indexed_directory (id INTEGER PRIMARY KEY CHECK (id = 1), stamp TEXT NOT NULL) STRICT;
 `);
}

export function renderIndexRow(id: string, record: RenderRecord | undefined, hasOutput = true) {
 const keys = record?.status === 'ready' && hasOutput ? readyRenderKeys(record) : undefined;
 return [id, keys?.frame ?? null, keys?.revision ?? null, keys?.build ?? null, record?.createdAt ?? null, record ? 0 : 1] as const;
}

export function renderIndexWriter(db: DatabaseSync) {
 const insert = db.prepare(`
  INSERT INTO renders (id, frame, revision, build, created_at, invalid) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (id) DO UPDATE SET frame = excluded.frame, revision = excluded.revision,
   build = excluded.build, created_at = excluded.created_at, invalid = excluded.invalid
  WHERE renders.invalid = 1 OR (renders.build IS NULL AND excluded.build IS NOT NULL)
 `);
 return (row: ReturnType<typeof renderIndexRow>): void => { insert.run(...row); };
}
