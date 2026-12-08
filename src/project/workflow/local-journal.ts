import { open } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DesignError } from '../../contracts/common.js';
import { legacyApprovalPath, legacyApprovalStateSchema, readApprovalState, type LegacyApprovalState } from '../approval-state.js';
import { atomicProjectWrite, hashBytes, jsonText, resolveProjectPath } from '../paths.js';

export const localJournalTables = `
  CREATE TABLE local_workflow_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    legacy_state TEXT NOT NULL CHECK (json_valid(legacy_state))
  ) STRICT;
  CREATE TABLE local_workflow_journal (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    preimage TEXT NOT NULL, postimage TEXT NOT NULL CHECK (json_valid(postimage))
  ) STRICT;
`;

const digest = (state: LegacyApprovalState) => hashBytes(JSON.stringify(state));

export function localTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function observedLegacy(db: DatabaseSync) {
  const row = db.prepare('SELECT legacy_state AS state FROM local_workflow_state WHERE singleton = 1').get();
  return row && legacyApprovalStateSchema.parse(JSON.parse(String(row.state)));
}

export function recordLegacyImage(db: DatabaseSync, state: LegacyApprovalState) {
  db.prepare(`INSERT INTO local_workflow_state (singleton, legacy_state) VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET legacy_state = excluded.legacy_state`).run(JSON.stringify(state));
}

export function prepareLegacyJournal(db: DatabaseSync, before: LegacyApprovalState, after: LegacyApprovalState) {
  const preimage = digest(before);
  if (preimage !== digest(after)) {
    db.prepare('INSERT INTO local_workflow_journal (singleton, preimage, postimage) VALUES (1, ?, ?)').run(preimage, JSON.stringify(after));
  }
  recordLegacyImage(db, after);
}

export async function recoverLocalWorkflowJournal(db: DatabaseSync, root: string,
  write: (state: LegacyApprovalState) => Promise<void> = state => atomicProjectWrite(root, legacyApprovalPath, jsonText(state), true)) {
  const pending = db.prepare('SELECT preimage, postimage FROM local_workflow_journal WHERE singleton = 1').get();
  if (!pending) return;
  const after = legacyApprovalStateSchema.parse(JSON.parse(String(pending.postimage)));
  const current = digest(await readApprovalState(root));
  if (current !== digest(after)) {
    if (current !== pending.preimage) throw new DesignError('review_conflict', 'Local approval storage changed while a workflow write was pending.');
    await write(after);
  }
  if (process.platform !== 'win32') {
    const directory = await open(path.dirname(await resolveProjectPath(root, legacyApprovalPath, { internal: true })), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }
  db.prepare('DELETE FROM local_workflow_journal WHERE singleton = 1').run();
}
