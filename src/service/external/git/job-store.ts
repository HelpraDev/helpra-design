import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../auth-store.js';
import { pendingSource, syncBinding } from './binding-state.js';
import { intentById } from './intent-store.js';
import type { SyncAction } from './protocol.js';

function jobById(db: DatabaseSync, id: string, projectKey: string) {
  const row = db.prepare(`SELECT j.intent_id AS id, j.base_oid AS baseOid, j.commit_oid AS commitOid, j.attempt,
    i.manifest_of_paths AS manifest
    FROM git_jobs j JOIN source_intents i ON i.id = j.intent_id WHERE j.intent_id = ?`).get(id);
  const binding = syncBinding(db, projectKey);
  const intent = intentById(db, id);
  if (!row || !binding || !intent || typeof row.manifest !== 'string') return null;
  return { ...row, intent, binding, manifest: JSON.parse(row.manifest) as unknown };
}

export function readDestination(db: DatabaseSync, { projectKey }: SyncAction<'readDestination'>) {
  const binding = syncBinding(db, projectKey);
  const copy = db.prepare(`SELECT c.wc_id AS workingCopyId FROM project_copies c JOIN projects p USING (project_key)
    WHERE c.project_key = ? AND p.lifecycle = 'active' AND c.is_primary = 1 AND c.retired_at IS NULL`).get(projectKey);
  return binding && copy ? { binding, workingCopyId: copy.workingCopyId, busy: pendingSource(db, projectKey) } : null;
}

function nextJob(db: DatabaseSync, now: number, id?: string) {
  return db.prepare(`SELECT j.intent_id AS id, j.project_key AS projectKey, b.expected_remote_oid AS oid,
    j.binding_version AS version, b.version AS currentVersion, b.profile_id AS profileId,
    b.repository_path AS repositoryPath, b.provider_repo_id AS repositoryId, b.branch, b.subdir
    FROM git_jobs j LEFT JOIN git_bindings b USING (project_key)
    WHERE j.state = 'queued' AND j.next_at <= ? AND (? IS NULL OR j.intent_id = ?) AND NOT EXISTS (
      SELECT 1 FROM git_jobs earlier WHERE earlier.project_key = j.project_key
        AND (earlier.priority < j.priority OR earlier.priority = j.priority AND earlier.sequence < j.sequence)
        AND earlier.state <> 'synced')
    ORDER BY j.priority, j.sequence LIMIT 1`).get(now, id ?? null, id ?? null);
}

export function peekGitJob(db: DatabaseSync, { now }: SyncAction<'peekGitJob'>) {
  const row = nextJob(db, now);
  if (!row) return null;
  const { id, profileId, repositoryPath, repositoryId, branch, subdir } = row;
  return { id, source: profileId ? { profileId, repositoryPath, repositoryId, branch, subdir } : null };
}

export function claimJob(db: DatabaseSync, { now, id }: SyncAction<'claimJob'>) {
  return inTransaction(db, () => {
    const row = nextJob(db, now, id);
    if (typeof row?.id !== 'string' || typeof row.projectKey !== 'string') return null;
    if (row.version !== row.currentVersion || typeof row.oid !== 'string') {
      db.prepare("UPDATE git_jobs SET state = 'blocked', error_code = 'git_binding_conflict' WHERE intent_id = ?").run(row.id);
      return null;
    }
    db.prepare(`UPDATE git_jobs SET state = 'running', attempt = attempt + 1, base_oid = coalesce(base_oid, ?), error_code = NULL
      WHERE intent_id = ?`).run(row.oid, row.id);
    return jobById(db, row.id, row.projectKey);
  });
}

export function recordCommit(db: DatabaseSync, { id, attempt, commitOid }: SyncAction<'recordCommit'>) {
  return db.prepare(`UPDATE git_jobs SET commit_oid = ? WHERE intent_id = ? AND state = 'running'
    AND attempt = ? AND (commit_oid IS NULL OR commit_oid = ?)`).run(commitOid, id, attempt, commitOid).changes === 1;
}

export function finishJob(db: DatabaseSync, { id, attempt, importBaseline, ownedDigest }: SyncAction<'finishJob'>) {
  return inTransaction(db, () => {
    const job = db.prepare(`SELECT j.project_key, j.base_oid, j.commit_oid, j.binding_version, j.priority, coalesce(i.initial_snapshot_revision, i.result_revision) AS result_revision
      FROM git_jobs j JOIN source_intents i ON i.id = j.intent_id
      WHERE j.intent_id = ? AND j.state = 'running' AND j.attempt = ? AND j.commit_oid IS NOT NULL`).get(id, attempt);
    if (!job) return false;
    const { project_key, base_oid, commit_oid, binding_version, result_revision } = job;
    const saved = db.prepare(`UPDATE git_bindings SET expected_remote_oid = ?, last_commit_oid = ?, synced_revision = ?,
      import_baseline = coalesce(?, import_baseline), synced_owned_digest = ?
      WHERE project_key = ? AND version = ? AND expected_remote_oid = ?`)
      .run(commit_oid ?? null, commit_oid ?? null, result_revision ?? null, importBaseline ? JSON.stringify(importBaseline) : null, ownedDigest,
        project_key ?? null, binding_version ?? null, base_oid ?? null);
    if (saved.changes !== 1) return false;
    if (job.priority === 0) {
      db.prepare(`UPDATE git_jobs SET state = 'queued', base_oid = NULL, error_code = NULL
        WHERE project_key = ? AND binding_version = ? AND state = 'blocked' AND error_code = 'git_baseline_conflict' AND commit_oid IS NULL`)
        .run(project_key ?? null, binding_version ?? null);
    }
    db.prepare("UPDATE git_jobs SET state = 'synced', error_code = NULL WHERE intent_id = ?").run(id);
    return true;
  });
}

export function blockJob(db: DatabaseSync, { id, attempt, errorCode }: SyncAction<'blockJob'>) {
  return db.prepare(`UPDATE git_jobs SET state = 'blocked', error_code = ?
    WHERE intent_id = ? AND state = 'running' AND attempt = ?`).run(errorCode, id, attempt).changes === 1;
}

export function retryJob(db: DatabaseSync, { projectKey, version, now }: SyncAction<'retryJob'>) {
  return db.prepare(`UPDATE git_jobs SET state = 'queued', next_at = ?, error_code = NULL WHERE intent_id = (
    SELECT j.intent_id FROM git_jobs j JOIN git_bindings b USING (project_key) JOIN projects p USING (project_key)
    WHERE j.project_key = ? AND j.state <> 'synced' AND b.version = ? AND j.binding_version = b.version
      AND p.lifecycle = 'active' ORDER BY j.priority, j.sequence LIMIT 1) AND state = 'blocked'`).run(now, projectKey, version).changes === 1;
}

export function blockedJob(db: DatabaseSync, { projectKey, errorCode }: SyncAction<'blockedJob'>) {
  const head = db.prepare(`SELECT intent_id AS id, state, error_code AS errorCode FROM git_jobs
    WHERE project_key = ? AND state <> 'synced' ORDER BY priority, sequence LIMIT 1`).get(projectKey);
  return typeof head?.id === 'string' && head.state === 'blocked' && head.errorCode === errorCode
    ? jobById(db, head.id, projectKey) : null;
}

export function advanceBlockedJob(db: DatabaseSync, { id, attempt, version, oldOid, newOid, now }: SyncAction<'advanceBlockedJob'>) {
  return inTransaction(db, () => {
    const job = db.prepare(`SELECT project_key FROM git_jobs WHERE intent_id = ? AND attempt = ? AND binding_version = ?
      AND base_oid = ? AND state = 'blocked' AND error_code = 'git_non_fast_forward_conflict'`).get(id, attempt, version, oldOid);
    if (typeof job?.project_key !== 'string') return false;
    const advanced = db.prepare(`UPDATE git_bindings SET expected_remote_oid = ?
      WHERE project_key = ? AND version = ? AND expected_remote_oid = ?`).run(newOid, job.project_key, version, oldOid);
    if (advanced.changes !== 1) return false;
    db.prepare(`UPDATE git_jobs SET state = 'queued', next_at = ?, error_code = NULL, base_oid = ?, commit_oid = NULL
      WHERE intent_id = ?`).run(now, newOid, id);
    return true;
  });
}

function setInitialBase(db: DatabaseSync, input: Omit<SyncAction<'advanceInitialProject'>, 'action'>) {
  const { newOid, projectKey, version, oldOid } = input;
  return db.prepare(`UPDATE git_bindings SET expected_remote_oid = ?
    WHERE project_key = ? AND version = ? AND expected_remote_oid = ? AND initial_create = 1 AND last_commit_oid IS NULL
      AND EXISTS (SELECT 1 FROM projects WHERE project_key = ? AND lifecycle = 'active')`)
    .run(newOid, projectKey, version, oldOid, projectKey).changes === 1;
}

export function advanceInitialProject(db: DatabaseSync, input: SyncAction<'advanceInitialProject'>) {
  return inTransaction(db, () => {
    if (db.prepare("SELECT 1 FROM git_jobs WHERE project_key = ? AND priority = 0 AND state <> 'synced'").get(input.projectKey)) return false;
    return setInitialBase(db, input);
  });
}

export function advanceInitialJob(db: DatabaseSync, input: SyncAction<'advanceInitialJob'>) {
  return inTransaction(db, () => {
    const { id, attempt, version, oldOid, newOid } = input;
    const row = db.prepare(`SELECT project_key AS projectKey FROM git_jobs
      WHERE intent_id = ? AND attempt = ? AND state = 'running' AND priority = 0 AND binding_version = ? AND base_oid = ?`)
      .get(id, attempt, version, oldOid);
    if (typeof row?.projectKey !== 'string' || !setInitialBase(db, { ...input, projectKey: row.projectKey })) return false;
    db.prepare('UPDATE git_jobs SET base_oid = ?, commit_oid = NULL WHERE intent_id = ?').run(newOid, id);
    return true;
  });
}
