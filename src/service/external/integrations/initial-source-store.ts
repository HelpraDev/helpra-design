import type { DatabaseSync } from 'node:sqlite';
import type { GitSourceKind } from '../../../contracts/external-integrations.js';
import { initialSourceSchema, type InitialSource, type IntegrationAction } from './protocol.js';

// Recover interrupted unlinks from builds that could prepare an unlink before
// the publication outcome was known.
const systemSyncAvailable = '(unlink_pending = 0 OR initial_prepared_oid IS NOT NULL)';

export function readInitialSource(db: DatabaseSync, { kind, targetId }: IntegrationAction<'readInitialSource'>) {
  const row = kind === 'project' ? db.prepare(`
    SELECT b.profile_id AS profileId, b.provider_repo_id AS repositoryId, b.repository_path AS repositoryPath, b.branch, b.subdir,
      b.expected_remote_oid AS expectedRemoteOid, b.last_commit_oid AS lastCommitOid, b.initial_prepared_oid AS preparedOid, NULL AS pushState
    FROM git_bindings b JOIN project_copies c USING (project_key)
    WHERE c.wc_id = ? AND c.retired_at IS NULL AND b.initial_create = 1
  `).get(targetId) : db.prepare(`
    SELECT profile_id AS profileId, repository_id AS repositoryId, repository_path AS repositoryPath, branch, subdir,
      oid AS expectedRemoteOid, last_commit_oid AS lastCommitOid, initial_prepared_oid AS preparedOid, initial_push_state AS pushState
    FROM git_system_sources WHERE system_id = ? AND initial_create = 1 AND ${systemSyncAvailable}
  `).get(targetId);
  if (!row) return null;
  const { expectedRemoteOid, lastCommitOid, preparedOid, pushState, ...binding } = row;
  return initialSourceSchema.parse({ binding, expectedRemoteOid, lastCommitOid, preparedOid, pushState });
}

function updateInitialSource(db: DatabaseSync, kind: GitSourceKind, updates: (baseColumn: string) => string,
  pushState?: NonNullable<InitialSource['pushState']>) {
  const target = kind === 'project'
    ? { table: 'git_bindings', oid: 'expected_remote_oid', version: '', key: 'project_key IN (SELECT project_key FROM project_copies WHERE wc_id = ? AND retired_at IS NULL)' }
    : { table: 'git_system_sources', oid: 'oid', version: ', version = version + 1, unlink_pending = 0',
      key: 'system_id = ? AND ' + systemSyncAvailable };
  return db.prepare(`UPDATE ${target.table} SET ${updates(target.oid)}${target.version} WHERE ${target.key}
    AND initial_create = 1 AND last_commit_oid IS ? AND initial_prepared_oid IS ? AND ${target.oid} = ?
    ${pushState ? 'AND initial_push_state = ?' : ''}`);
}

export function advanceInitialSource(db: DatabaseSync, input: IntegrationAction<'advanceInitialSource'>) {
  return updateInitialSource(db, input.kind, base => `${base} = ?, initial_prepared_oid = NULL${systemPushState(input.kind, 'NULL')}${input.kind === 'system' ? ', initial_prepared_revision = NULL' : ''}`)
    .run(input.newOid, input.targetId, input.lastCommitOid, input.previous, input.oldOid).changes === 1;
}

function systemPushState(kind: GitSourceKind, state: "NULL" | "'single'") {
  return kind === 'system' ? `, initial_push_state = ${state}` : '';
}

export function prepareInitialSource(db: DatabaseSync, { kind, targetId, previous, oid, base, revision }: IntegrationAction<'prepareInitialSource'>) {
  const system = kind === 'system';
  return updateInitialSource(db, kind, () => 'initial_prepared_oid = ?' + systemPushState(kind, "'single'") + (system ? ', initial_prepared_revision = ?' : ''))
    .run(oid, ...(system ? [revision ?? null] : []), targetId, null, previous, base).changes === 1;
}

export function finishInitialSource(db: DatabaseSync, { kind, targetId, oid, base: expected }: IntegrationAction<'finishInitialSource'>) {
  const system = kind === 'system';
  return updateInitialSource(db, kind, base => `${base} = ?, last_commit_oid = ?, initial_prepared_oid = NULL${systemPushState(kind, 'NULL')}${system ? ', synced_revision = initial_prepared_revision, initial_prepared_revision = NULL' : ''}`,
    system ? 'single' : undefined).run(oid, oid, targetId, null, oid, expected, ...(system ? ['single'] : [])).changes === 1;
}

export function rejectInitialSystemPush(db: DatabaseSync, { targetId, oid, base, replay }: IntegrationAction<'rejectInitialSystemPush'>) {
  const state = replay ? 'overlapping' : 'single';
  const update = replay ? "initial_push_state = 'legacy'" : 'initial_prepared_oid = NULL, initial_push_state = NULL, initial_prepared_revision = NULL';
  return updateInitialSource(db, 'system', () => update, state).run(targetId, null, oid, base, state).changes === 1;
}

export function markLegacySystemReplay(db: DatabaseSync, { targetId, oid, base }: IntegrationAction<'markLegacySystemReplay'>) {
  return updateInitialSource(db, 'system', () => "initial_push_state = 'overlapping'", 'legacy')
    .run(targetId, null, oid, base, 'legacy').changes === 1;
}
