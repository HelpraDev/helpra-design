import { persistUiBinding } from '../git/auto-sync-store.js';
import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../auth-store.js';
import { registerCopyRow } from '../project-store.js';
import { saveBindingRow } from './bindings.js';
import { readGitProfile } from './git-profiles.js';
import { saveImportReceipt } from './import-receipts.js';
import type { IntegrationAction } from './protocol.js';
import { hasGitOverlap } from './source-overlap.js';

export function registerGitProject(db: DatabaseSync, input: IntegrationAction<'registerGitProject'>) {
  // A conflicting binding must roll back both the project and its working copy.
  const rejected = new Error('Git registration rejected');
  let conflict: 'conflict' | 'overlap' = 'conflict';
  try {
    return inTransaction(db, () => {
      const projectKey = registerCopyRow(db, { ...input, action: 'registerCopy' }, input.importId);
      const profile = readGitProfile(db, input.binding.profileId);
      if (input.seeded && profile && hasGitOverlap(db, profile, input.binding, projectKey, true)) {
        conflict = 'overlap';
        throw rejected;
      }
      const result = saveBindingRow(db, { ...input, action: 'saveBinding', projectKey, version: 1 });
      if (result.state !== 'saved') {
        if (result.state === 'overlap') conflict = 'overlap';
        throw rejected;
      }
      db.prepare(`UPDATE git_bindings SET last_commit_oid = ?, synced_revision = ?, import_baseline = ?, import_pending = ?, initial_create = ?,
        synced_owned_digest = ?
        WHERE project_key = ?`).run(input.seeded ? null : input.oid, input.seeded ? null : input.revision,
        JSON.stringify(input.importBaseline), Number(input.initializeTopology), Number(input.seeded === true),
        input.seeded ? null : input.ownedDigest ?? null, projectKey);
      saveImportReceipt(db, input.receipt, 'project', input.workingCopyId);
      return 'saved';
    });
  } catch (error) {
    if (error === rejected) return conflict;
    throw error;
  }
}

export function registerGitSystem(db: DatabaseSync, input: IntegrationAction<'registerGitSystem'>) {
  const rejected = new Error();
  try { return inTransaction(db, () => {
    const { binding, profileVersion, systemId, userId, oid, importId, name } = input;
    const reserved = db.prepare('SELECT owner FROM design_system_reservations WHERE system_id = ?').get(systemId);
    if (reserved && reserved.owner !== importId) return 'conflict';
    const profile = readGitProfile(db, binding.profileId);
    if (profile?.version !== profileVersion || profile.verification !== 'verified') return 'conflict';
    if (input.seeded && hasGitOverlap(db, profile, binding, null, true)) return 'overlap';
    if (db.prepare('SELECT 1 FROM git_system_sources WHERE system_id = ?').get(systemId)) return 'conflict';
    if (userId && db.prepare('SELECT 1 FROM design_systems WHERE system_id = ?').get(systemId)) return 'conflict';
    if (userId) db.prepare('INSERT INTO design_systems(system_id, created_by_user_id) VALUES (?, ?)').run(systemId, userId);
    db.prepare(`INSERT INTO git_system_sources(system_id, profile_id, repository_id, repository_path, branch, subdir, oid, import_id, name, initial_create, synced_revision, ui_cached_oid, ui_requires_git_repo, ui_dependency_registration)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(systemId, binding.profileId, binding.repositoryId, binding.repositoryPath, binding.branch, binding.subdir, oid, importId, name, Number(input.seeded === true), input.revision ?? null, input.uiCacheOid ?? null,
        input.uiRequiresGitRepo === undefined ? null : Number(input.uiRequiresGitRepo), input.uiDependencyRegistration ?? null);
    if (input.uiBinding) {
      const expectedVersion = Number(db.prepare('SELECT version FROM system_ui_library_versions WHERE system_id = ?').get(systemId)?.version ?? 0);
      if (!persistUiBinding(db, { ...input.uiBinding, action: 'setUiBinding', systemId, expectedVersion })) throw rejected;
    }
    saveImportReceipt(db, input.receipt, 'system', systemId);
    return 'saved';
  }); } catch (error) {
    if (error === rejected) return 'conflict';
    throw error;
  }
}

export function readImportProject(db: DatabaseSync, id: string) {
  return db.prepare('SELECT wc_id AS workingCopyId FROM project_copies WHERE project_key = ?').get(id) ?? null;
}

export function hasImportSystem(db: DatabaseSync, id: string, systemId: string) {
  return Boolean(db.prepare('SELECT 1 FROM git_system_sources WHERE system_id = ? AND import_id = ?').get(systemId, id));
}

export function finishImportProject(db: DatabaseSync, id: string) {
  return db.prepare('UPDATE git_bindings SET import_pending = 0 WHERE project_key = ?').run(id).changes === 1;
}

export function removeLocalGitProject(db: DatabaseSync, workingCopyId: string) {
  return inTransaction(db, () => {
    const copy = db.prepare('SELECT project_key AS projectKey FROM project_copies WHERE wc_id = ? AND retired_at IS NULL').get(workingCopyId);
    if (typeof copy?.projectKey !== 'string') return false;
    db.prepare('DELETE FROM git_bindings WHERE project_key = ?').run(copy.projectKey);
    db.prepare('UPDATE project_copies SET retired_at = ? WHERE wc_id = ?').run(Date.now(), workingCopyId);
    db.prepare("UPDATE projects SET lifecycle = 'purged' WHERE project_key = ?").run(copy.projectKey);
    return true;
  });
}

export function detachGitSystem(db: DatabaseSync, { systemId, archiveId }: IntegrationAction<'detachGitSystem'>) {
  return inTransaction(db, () => {
    if (archiveId && !db.prepare('SELECT 1 FROM design_systems WHERE system_id = ? AND archive_id = ?').get(systemId, archiveId)) return false;
    if (db.prepare('SELECT 1 FROM git_system_sources WHERE system_id = ? AND initial_prepared_oid IS NOT NULL').get(systemId)) return false;
    db.prepare('DELETE FROM git_system_sources WHERE system_id = ?').run(systemId);
    db.prepare('DELETE FROM git_ui_library_sources WHERE system_id = ?').run(systemId);
    db.prepare('DELETE FROM system_ui_library_versions WHERE system_id = ?').run(systemId);
    return true;
  });
}
