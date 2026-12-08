import type { DatabaseSync } from 'node:sqlite';
import { gitSystemBindingSchema } from '../../../contracts/external-integrations.js';
import { inTransaction } from '../auth-store.js';
import type { IntegrationAction } from './protocol.js';

export function readSystemGitBinding(db: DatabaseSync, { systemId }: IntegrationAction<'readSystemGitBinding'>) {
  const row = db.prepare(`SELECT version, profile_id AS profileId, repository_id AS repositoryId, repository_path AS repositoryPath,
    branch, subdir FROM git_system_sources WHERE system_id = ?`).get(systemId);
  if (!row) return null;
  const { version, ...source } = row;
  return gitSystemBindingSchema.parse({ version, source });
}

const pending = `SELECT s.system_id AS systemId, s.version, s.unlink_registration AS registration,
  s.repository_path AS repositoryPath, p.base_origin AS baseOrigin
  FROM git_system_sources s JOIN git_profiles p ON p.id = s.profile_id WHERE s.unlink_pending = 1 AND s.initial_prepared_oid IS NULL`;

export function prepareSystemGitUnlink(db: DatabaseSync, { systemId, expectedVersion, registration }: IntegrationAction<'prepareSystemGitUnlink'>) {
  return inTransaction(db, () => {
    db.prepare(`UPDATE git_system_sources SET unlink_pending = 1, unlink_registration = ?
      WHERE system_id = ? AND version = ? AND unlink_pending = 0 AND initial_prepared_oid IS NULL AND ui_requires_git_repo = 0 AND ui_dependency_registration = ?
      AND NOT EXISTS (SELECT 1 FROM git_ui_binding_edits e WHERE e.system_id = git_system_sources.system_id)
      AND NOT EXISTS (SELECT 1 FROM git_system_incoming r WHERE r.system_id = git_system_sources.system_id)`)
      .run(registration, systemId, expectedVersion, registration);
    return db.prepare(pending + ' AND s.system_id = ? AND s.version = ? AND s.unlink_registration = ?')
      .get(systemId, expectedVersion, registration) ?? null;
  });
}

export function pendingSystemGitUnlinks(db: DatabaseSync) {
  return db.prepare(pending).all();
}

const unlinkIntent = 'system_id = ? AND version = ? AND unlink_registration IS ? AND unlink_pending = 1 AND initial_prepared_oid IS NULL';

export function cancelSystemGitUnlink(db: DatabaseSync, { systemId, version, registration, required }: IntegrationAction<'cancelSystemGitUnlink'>) {
  return db.prepare(`UPDATE git_system_sources SET unlink_pending = 0, unlink_registration = NULL,
    ui_requires_git_repo = coalesce(?, ui_requires_git_repo),
    ui_dependency_registration = coalesce(?, ui_dependency_registration)
    WHERE ${unlinkIntent}`).run(required ? 1 : null, required ? registration : null, systemId, version, registration).changes === 1;
}

export function finishSystemGitUnlink(db: DatabaseSync, { systemId, version, registration }: IntegrationAction<'finishSystemGitUnlink'>) {
  return db.prepare(`DELETE FROM git_system_sources WHERE ${unlinkIntent}
    AND ui_dependency_registration = unlink_registration AND ui_requires_git_repo = 0`)
    .run(systemId, version, registration).changes === 1;
}
