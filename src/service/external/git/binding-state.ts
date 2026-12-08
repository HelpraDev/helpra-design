import type { DatabaseSync } from 'node:sqlite';
import { gitSyncErrorSchema } from '../../../contracts/external-integrations.js';
import { syncBindingSchema } from './protocol.js';

export function syncBinding(db: DatabaseSync, projectKey: string) {
  const row = db.prepare(`
    SELECT project_key AS projectKey, version, provider, base_origin AS baseOrigin, profile_id AS profileId,
      provider_repo_id AS repositoryId, repository_path AS repositoryPath, branch, subdir,
      expected_remote_oid AS expectedRemoteOid, last_commit_oid AS lastCommitOid, synced_revision AS syncedRevision, import_baseline AS importBaseline,
      initial_create AS initialCreate, synced_owned_digest AS syncedOwnedDigest
    FROM git_bindings WHERE project_key = ?
  `).get(projectKey);
  return row ? syncBindingSchema.parse({ ...row, initialCreate: row.initialCreate === 1,
    importBaseline: JSON.parse(String(row.importBaseline)) as unknown }) : null;
}

export function pendingSource(db: DatabaseSync, projectKey: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM source_intents
    WHERE project_key = ? AND state IN ('prepared', 'needs_reconciliation')
    UNION ALL SELECT 1 FROM git_jobs WHERE project_key = ? AND state <> 'synced' LIMIT 1`).get(projectKey, projectKey));
}

export function gitStatus(db: DatabaseSync, projectKey: string, lastCommitOid: unknown) {
  const pending = Number(db.prepare("SELECT count(*) AS count FROM git_jobs WHERE project_key = ? AND state <> 'synced'").get(projectKey)?.count);
  const job = db.prepare(`SELECT state, error_code AS errorCode FROM git_jobs
    WHERE project_key = ? AND state <> 'synced' ORDER BY priority, sequence LIMIT 1`).get(projectKey);
  const reconciliation = db.prepare("SELECT 1 FROM source_intents WHERE project_key = ? AND state = 'needs_reconciliation'").get(projectKey);
  if (reconciliation) return { sync: 'blocked', errorCode: 'git_source_reconciliation', pending };
  const errorCode = gitSyncErrorSchema.safeParse(job?.errorCode).data ?? null;
  const binding = db.prepare('SELECT import_pending, initial_create, sync_status, last_error_code FROM git_bindings WHERE project_key = ?').get(projectKey);
  if (!job && binding?.sync_status === 'conflict' && binding.last_error_code === 'git_non_fast_forward_conflict') {
    return { sync: 'blocked', errorCode: binding.last_error_code, pending };
  }
  const initializing = binding?.import_pending === 1 || binding?.initial_create === 1 && lastCommitOid === null;
  const sync = job?.state === 'running' ? 'syncing' : job?.state === 'blocked' ? 'blocked'
    : job || initializing ? 'saved' : lastCommitOid ? 'synced' : 'waiting';
  return { sync, pending, errorCode };
}
