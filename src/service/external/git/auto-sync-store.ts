import type { DatabaseSync } from 'node:sqlite';
import { requiresSameRepoUi } from '../../../contracts/system-ui-library.js';
import { parseSystemJson } from '../../../project/design-system-transaction.js';
import { inTransaction } from '../auth-store.js';
import type { IntegrationAction } from '../integrations/protocol.js';
import { syncCommands } from './auto-sync-protocol.js';

import { seedReservationStore } from './seed-reservation.js';

const sources = {
  project: { table: 'git_bindings', id: 'project_key', oid: 'expected_remote_oid' },
  system: { table: 'git_system_sources', id: 'system_id', oid: 'oid' },
  ui: { table: 'git_ui_library_sources', id: 'system_id', oid: 'last_synced_oid' },
} as const;
const statusFields = 'sync_status AS status, last_checked_at AS lastCheckedAt, last_synced_at AS lastSyncedAt, last_error_code AS lastErrorCode';
const projectConflict = `EXISTS (SELECT 1 FROM git_jobs j WHERE j.project_key = b.project_key
  AND j.state <> 'synced' AND j.state = 'blocked' AND j.error_code = 'git_non_fast_forward_conflict')`;
const projectStatusFields = `CASE WHEN ${projectConflict} THEN 'conflict' ELSE b.sync_status END AS status,
  b.last_checked_at AS lastCheckedAt, b.last_synced_at AS lastSyncedAt,
  CASE WHEN ${projectConflict} THEN 'git_non_fast_forward_conflict' ELSE b.last_error_code END AS lastErrorCode`;
const gitFields = 'profile_id AS profileId, repository_path AS repositoryPath, branch, subdir';
const library = `SELECT system_id AS systemId, source_id AS sourceId, package_name AS packageName,
  version, ${gitFields}, repository_id AS repositoryId, last_synced_oid AS oid, previous_oid AS previousOid FROM git_ui_library_sources`;

const pendingUiCaches = `
      SELECT receipt ->> '$.binding.binding.profileId' AS profileId,
        receipt ->> '$.binding.binding.repositoryPath' AS repositoryPath,
        receipt ->> '$.binding.binding.branch' AS branch, receipt ->> '$.binding.binding.subdir' AS subdir,
        receipt ->> '$.binding.binding.repositoryId' AS repositoryId,
        receipt ->> '$.binding.binding.oid' AS oid, 0 AS sameRepo
        FROM git_ui_binding_edits WHERE receipt ->> '$.binding.binding.oid' IS NOT NULL
      UNION ALL
      SELECT ${gitFields}, repository_id, e.receipt ->> '$.oid', 1
        FROM git_ui_binding_edits e JOIN git_system_sources s USING (system_id) WHERE e.receipt ->> '$.oid' IS NOT NULL
      UNION ALL
      SELECT ${gitFields}, repository_id, r.ui_cached_oid, 1
        FROM git_system_incoming r JOIN git_system_sources s USING (system_id) WHERE r.ui_cached_oid IS NOT NULL
`;

function targets(db: DatabaseSync) {
  return db.prepare(`
    SELECT 'project' AS kind, b.project_key AS targetId, b.version, ${gitFields}, provider_repo_id AS repositoryId,
      expected_remote_oid AS oid, NULL AS previousOid, next_retry_at AS nextRetryAt,
      EXISTS (SELECT 1 FROM git_jobs j WHERE j.project_key = b.project_key AND j.state IN ('queued','running','blocked')) AS busy
      FROM git_bindings b JOIN projects p ON b.project_key = p.project_key WHERE p.lifecycle = 'active' AND b.import_pending = 0
      AND (b.initial_create = 0 OR b.last_commit_oid IS NOT NULL)
    UNION ALL
    SELECT 'system', s.system_id, s.version, ${gitFields}, repository_id, oid, ui_previous_oid, next_retry_at, 0
      FROM git_system_sources s WHERE unlink_pending = 0 AND initial_prepared_oid IS NULL AND
      (initial_create = 0 OR last_commit_oid IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM design_systems d WHERE d.system_id = s.system_id AND d.archive_id IS NOT NULL)
    UNION ALL
    SELECT 'ui', s.system_id, s.version, ${gitFields}, repository_id, last_synced_oid, previous_oid, next_retry_at, 0
      FROM git_ui_library_sources s
      WHERE NOT EXISTS (SELECT 1 FROM design_systems d WHERE d.system_id = s.system_id AND d.archive_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM design_system_reservations r WHERE r.system_id = s.system_id)
  `).all().map(({ busy, ...value }) => ({ ...value, busy: busy === 1 }));
}

function update(db: DatabaseSync, input: IntegrationAction<'updateAutoSync'>) {
  const { table, id, oid } = sources[input.kind];
  const key = `${id} = ? AND version = ? AND ${oid} IS ?`;
  const where = [input.targetId, input.version, input.oldOid];
  const previous = db.prepare(`SELECT ${statusFields}, error_streak AS streak FROM ${table} WHERE ${key}`).get(...where);
  if (!previous) return false;
  if (input.outcome === 'reset') {
    db.prepare(`UPDATE ${table} SET error_streak = 0, next_retry_at = NULL WHERE ${key}`).run(...where);
    return false;
  }
  const failed = input.outcome === 'error' || input.outcome === 'conflict';
  const streak = failed && input.errorCode === previous.lastErrorCode ? Number(previous.streak) + 1 : Number(failed);
  const delay = [60_000, 120_000, 300_000, 600_000][Math.min(3, Math.max(0, streak - 1))] ?? 600_000;
  const status = failed ? input.outcome : 'synced';
  const syncedAt = failed ? previous.lastSyncedAt ?? null : input.outcome === 'synced' || previous.status !== 'synced' ? input.checkedAt : previous.lastSyncedAt ?? input.checkedAt;
  db.prepare(`UPDATE ${table} SET sync_status = ?, last_error_code = ?, last_checked_at = ?,
    last_synced_at = ?, error_streak = ?, next_retry_at = ? WHERE ${key}`).run(status, input.errorCode, input.checkedAt,
    syncedAt, streak, failed ? input.checkedAt + delay : null, ...where);
  return status !== previous.status || input.errorCode !== previous.lastErrorCode;
}

export function persistUiBinding(db: DatabaseSync, input: IntegrationAction<'setUiBinding'>) {
  const { systemId, expectedVersion, localPath, binding, profileVersion } = input;
  const current = db.prepare('SELECT version FROM system_ui_library_versions WHERE system_id = ?').get(systemId);
  if ((current?.version ?? 0) !== expectedVersion) return false;
  if (binding && !db.prepare('SELECT 1 FROM git_profiles WHERE id = ? AND version = ?').get(binding.profileId, profileVersion ?? null)) return false;
  const version = expectedVersion + 1;
  db.prepare(`INSERT INTO system_ui_library_versions (system_id, version, local_path, explicit_none) VALUES (?, ?, ?, ?)
    ON CONFLICT(system_id) DO UPDATE SET version = excluded.version, local_path = excluded.local_path,
      explicit_none = excluded.explicit_none`).run(systemId, version, localPath, Number(input.explicitNone === true));
  db.prepare('DELETE FROM git_ui_library_sources WHERE system_id = ?').run(systemId);
  if (input.sameRepo !== true) {
    db.prepare('UPDATE git_system_sources SET ui_cached_oid = NULL, ui_previous_oid = NULL WHERE system_id = ?').run(systemId);
  }
  if (binding) {
    const now = Date.now();
    db.prepare(`INSERT INTO git_ui_library_sources (system_id, source_id, version, profile_id, repository_id,
      repository_path, branch, subdir, package_name, last_synced_oid, sync_status, last_checked_at, last_synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?)`).run(systemId, binding.sourceId, version, binding.profileId,
        binding.repositoryId, binding.repositoryPath, binding.branch, binding.subdir, binding.packageName, binding.oid, now, now);
  }
  return true;
}

export function gitAutoSyncStore(db: DatabaseSync, input: { [K in keyof typeof syncCommands]: IntegrationAction<K> }[keyof typeof syncCommands]): unknown {
  switch (input.action) {
    case 'pinSeed': case 'unpinSeed': case 'listSeedPins': case 'readSeedPin': return seedReservationStore(db, input);
    case 'reserveSystem': return db.prepare(`INSERT OR IGNORE INTO design_system_reservations (system_id, owner, destination, managed_creator)
      SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM design_systems WHERE system_id = ?)
      AND NOT EXISTS (SELECT 1 FROM git_system_sources WHERE system_id = ?)`)
      .run(input.systemId, input.owner, input.destination, input.managedCreator ?? null, input.systemId, input.systemId).changes === 1 ||
      Boolean(db.prepare('SELECT 1 FROM design_system_reservations WHERE system_id = ? AND owner = ? AND destination = ? AND managed_creator IS ?')
        .get(input.systemId, input.owner, input.destination, input.managedCreator ?? null));
    case 'checkSystemReservation': return Boolean(db.prepare('SELECT 1 FROM design_system_reservations WHERE system_id = ? AND owner = ? AND destination = ?')
      .get(input.systemId, input.owner, input.destination));
    case 'hasSystemReservation': return Boolean(db.prepare('SELECT 1 FROM design_system_reservations WHERE system_id = ?').get(input.systemId));
    case 'listManagedSystemReservations': return db.prepare(`SELECT system_id AS systemId, owner, destination, managed_creator AS managedCreator
      FROM design_system_reservations WHERE managed_creator IS NOT NULL`).all();
    case 'releaseSystem': return db.prepare('DELETE FROM design_system_reservations WHERE system_id = ? AND owner = ?')
      .run(input.systemId, input.owner).changes === 1;
    case 'listAutoSync': return targets(db);
    case 'listAutoSyncStatuses': return db.prepare(`
      SELECT 'project' target, project_key targetId, wc_id copyId, b.version, ${projectStatusFields}
      FROM git_bindings b JOIN projects USING (project_key) JOIN project_copies USING (project_key)
      WHERE lifecycle = 'active' AND is_primary = 1 AND retired_at IS NULL
      UNION ALL
      SELECT 'system', system_id, NULL, version, ${statusFields} FROM git_system_sources WHERE unlink_pending = 0
      UNION ALL
      SELECT 'ui', system_id, NULL, version, ${statusFields} FROM git_ui_library_sources
    `).all().map(({ target, targetId, copyId, ...view }) => ({
      type: 'git-sync-state', target, targetId, copyId: copyId ?? undefined, view,
    }));
    case 'readAutoSyncBusy': {
      const ref = [input.profileId, input.repositoryId, input.repositoryPath, input.branch];
      return Boolean(db.prepare(`SELECT 1 FROM git_bindings b JOIN projects p USING (project_key)
        WHERE b.profile_id = ? AND b.provider_repo_id = ? AND b.repository_path = ? AND b.branch = ? AND p.lifecycle = 'active'
          AND (b.import_pending = 1 OR (b.initial_create = 1 AND b.last_commit_oid IS NULL) OR EXISTS (
            SELECT 1 FROM git_jobs j WHERE j.project_key = b.project_key AND j.state IN ('queued','running','blocked')
          ))
        UNION ALL
        SELECT 1 FROM git_system_sources s WHERE profile_id = ? AND repository_id = ? AND repository_path = ? AND branch = ?
          AND NOT EXISTS (SELECT 1 FROM design_systems d WHERE d.system_id = s.system_id AND d.archive_id IS NOT NULL)
          AND (initial_prepared_oid IS NOT NULL OR unlink_pending = 1 OR (initial_create = 1 AND last_commit_oid IS NULL))
        LIMIT 1`).get(...ref, ...ref));
    }
    case 'readIncomingBaseline': {
      if (input.kind === 'ui') return null;
      if (input.kind === 'system') {
        const row = db.prepare(`SELECT synced_revision AS revision FROM git_system_sources
          WHERE system_id = ? AND version = ? AND unlink_pending = 0 AND initial_prepared_oid IS NULL
          AND NOT EXISTS (SELECT 1 FROM design_systems d WHERE d.system_id = ? AND d.archive_id IS NOT NULL)`)
          .get(input.targetId, input.version, input.targetId);
        return row ? { ...row, workingCopyId: null, busy: false } : null;
      }
      const row = db.prepare(`SELECT b.synced_revision AS revision, c.wc_id AS workingCopyId,
        EXISTS (SELECT 1 FROM git_jobs j WHERE j.project_key = b.project_key AND j.state <> 'synced') OR
        EXISTS (SELECT 1 FROM source_intents i WHERE i.project_key = b.project_key AND i.state IN ('prepared','needs_reconciliation')) AS busy
        FROM git_bindings b JOIN projects p USING (project_key) JOIN project_copies c USING (project_key)
        WHERE b.project_key = ? AND b.version = ? AND p.lifecycle = 'active' AND c.is_primary = 1 AND c.retired_at IS NULL`)
        .get(input.targetId, input.version);
      return row ? { ...row, busy: row.busy === 1 } : null;
    }
    case 'advanceAutoSource': {
      if (input.kind === 'ui') return false;
      const { table, id, oid } = sources[input.kind];
      return db.prepare(`UPDATE ${table} SET ${oid} = ?, last_commit_oid = ?, synced_revision = ?
        WHERE ${id} = ? AND version = ? AND ${oid} = ?`)
        .run(input.oid, input.oid, input.revision, input.targetId, input.version, input.oldOid).changes === 1;
    }
    case 'readAutoSyncStatus': {
      const { kind: target, targetId } = input;
      const { table, id } = sources[target];
      if (target === 'project') {
        const row = db.prepare(`SELECT (SELECT c.wc_id FROM project_copies c JOIN projects p USING (project_key)
          WHERE c.project_key = key AND p.lifecycle = 'active' AND c.is_primary = 1 AND c.retired_at IS NULL) AS copyId,
          b.version, ${projectStatusFields} FROM (SELECT ? AS key) LEFT JOIN git_bindings b ON b.project_key = key`).get(targetId);
        const { copyId, ...view } = row ?? {};
        return { type: 'git-sync-state', target, targetId, copyId: copyId ?? undefined, view: view.version ? view : null };
      }
      const view = db.prepare(`SELECT version, ${statusFields} FROM ${table} WHERE ${id} = ?`).get(targetId) ?? null;
      return { type: 'git-sync-state', target, targetId, view };
    }
    case 'readAutoSync': {
      const { table, id } = sources[input.kind];
      const fields = input.kind === 'project' ? projectStatusFields : statusFields;
      return db.prepare(`SELECT version, ${fields} FROM ${table} b WHERE ${id} = ?`).get(input.targetId) ?? null;
    }
    case 'updateAutoSync': return inTransaction(db, () => update(db, input));
    case 'readUiBinding': return db.prepare(library + ' WHERE system_id = ?').get(input.systemId) ?? null;
    case 'listPendingUiCaches': return db.prepare(pendingUiCaches).all().map(({ sameRepo, ...row }) => ({ ...row, sameRepo: sameRepo === 1 }));
    case 'listUiCacheReferences': return db.prepare(`
      WITH refs AS (
        ${pendingUiCaches}
        UNION ALL SELECT ${gitFields}, repository_id, last_synced_oid, 0 FROM git_ui_library_sources
        UNION ALL SELECT ${gitFields}, repository_id, previous_oid, 0 FROM git_ui_library_sources
        UNION ALL SELECT ${gitFields}, repository_id, ui_cached_oid, 1 FROM git_system_sources
        UNION ALL SELECT ${gitFields}, repository_id, ui_previous_oid, 1 FROM git_system_sources
        UNION ALL SELECT ${gitFields}, repository_id, oid, same_repo FROM git_ui_preview_pins WHERE expires_at > ?
        UNION ALL SELECT destination ->> '$.profileId', destination ->> '$.repositoryPath', destination ->> '$.branch',
          destination ->> '$.subdir', destination ->> '$.repositoryId', oid, same_repo FROM git_seed_reservations
      )
      SELECT DISTINCT oid FROM refs WHERE profileId = ? AND repositoryPath = ? AND branch = ?
        AND sameRepo = ? AND (sameRepo = 1 OR subdir = ?) AND oid IS NOT NULL
    `).all(input.now, input.profileId, input.repositoryPath, input.branch, Number(input.sameRepo), input.subdir).map(row => row.oid);
    case 'readUiVersion': {
      const row = db.prepare('SELECT version, local_path AS localPath, explicit_none AS explicitNone FROM system_ui_library_versions WHERE system_id = ?').get(input.systemId);
      return row ? { ...row, explicitNone: row.explicitNone === 1 } : { version: 0, localPath: null, explicitNone: false };
    }
    case 'setUiBinding': return inTransaction(db, () => persistUiBinding(db, input));
    case 'listUiEdits': return db.prepare('SELECT system_id FROM git_ui_binding_edits').all().map(row => row.system_id);
    case 'readUiEdit': {
      const row = db.prepare('SELECT receipt, committed FROM git_ui_binding_edits WHERE system_id = ?').get(input.systemId);
      return typeof row?.receipt === 'string' ? { ...JSON.parse(row.receipt), committed: row.committed === 1 } : null;
    }
    case 'prepareUiEdit': {
      const { systemId, expectedVersion, binding, profileVersion } = input.receipt.binding;
      if (!input.receipt.registration) return false;
      return db.prepare(`INSERT OR IGNORE INTO git_ui_binding_edits (system_id, receipt)
        SELECT ?, ? WHERE coalesce((SELECT version FROM system_ui_library_versions WHERE system_id = ?), 0) = ?
        AND (? IS NULL OR EXISTS (SELECT 1 FROM git_profiles WHERE id = ? AND version = ?))
        AND NOT EXISTS (SELECT 1 FROM git_system_incoming WHERE system_id = ?)`).run(systemId, JSON.stringify(input.receipt),
        systemId, expectedVersion, binding?.profileId ?? null, binding?.profileId ?? null, profileVersion ?? null, systemId).changes === 1;
    }
    case 'finishUiEdit': return inTransaction(db, () => {
      const { binding, before, after, oid, exclusions, registration } = input.receipt;
      if (!registration) return false;
      const { systemId } = binding;
      const receipt = db.prepare('SELECT receipt, committed FROM git_ui_binding_edits WHERE system_id = ?').get(systemId);
      if (receipt?.receipt !== JSON.stringify(input.receipt) || receipt.committed !== 0 || !persistUiBinding(db, binding)) return false;
      db.prepare(`UPDATE git_system_sources SET
        ui_previous_oid = CASE WHEN ? IS NOT NULL AND ui_cached_oid IS NOT ? THEN ui_cached_oid ELSE ui_previous_oid END,
        ui_cached_oid = coalesce(?, ui_cached_oid), ui_requires_git_repo = ?, ui_dependency_registration = ?,
        synced_revision = CASE WHEN synced_revision = ? THEN ? ELSE synced_revision END
        WHERE system_id = ? AND unlink_pending = 0 AND initial_prepared_oid IS NULL`)
        .run(oid, oid, oid, Number(requiresSameRepoUi(parseSystemJson(input.receipt.descriptor).uiLibrary)),
          registration, before, after, systemId);
      const add = db.prepare(`INSERT OR IGNORE INTO git_system_ui_exclusions (system_id, subdir)
        SELECT system_id, ? FROM git_system_sources WHERE system_id = ?`);
      for (const folder of exclusions) add.run(folder, systemId);
      db.prepare('UPDATE git_ui_binding_edits SET committed = 1 WHERE system_id = ?').run(systemId);
      return true;
    });
    case 'clearUiEdit': return db.prepare('DELETE FROM git_ui_binding_edits WHERE system_id = ? AND committed = ? AND receipt = ?')
      .run(input.receipt.binding.systemId, Number(input.committed), JSON.stringify(input.receipt)).changes === 1;
    case 'readSystemUiCache': return db.prepare('SELECT ui_cached_oid AS oid, ui_previous_oid AS previousOid FROM git_system_sources WHERE system_id = ?')
      .get(input.systemId) ?? null;
    case 'pinUiPreview': return db.prepare(`INSERT INTO git_ui_preview_pins VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET expires_at = max(expires_at, excluded.expires_at)`).run(
      input.systemId, input.sourceId, input.oid, Number(input.sameRepo), input.profileId, input.repositoryId,
      input.repositoryPath, input.branch, input.subdir, input.expiresAt).changes === 1;
    case 'listUiPreviewPins': return db.prepare(`SELECT system_id AS systemId, source_id AS sourceId, oid, same_repo AS sameRepo,
      ${gitFields}, repository_id AS repositoryId, expires_at AS expiresAt FROM git_ui_preview_pins`).all()
      .map(row => ({ ...row, sameRepo: row.sameRepo === 1 }));
    case 'removeExpiredUiPreviewPins': return db.prepare('DELETE FROM git_ui_preview_pins WHERE expires_at <= ?').run(input.now).changes > 0;
    case 'readSystemIncoming': {
      const row = db.prepare(`SELECT system_id AS systemId, version, old_oid AS oldOid, oid,
        base_revision AS baseRevision, next_revision AS nextRevision, ui_cached_oid AS uiCachedOid, ui_requires_git_repo AS uiRequiresGitRepo,
        ui_dependency_registration AS uiDependencyRegistration, ui_exclusions, committed
        FROM git_system_incoming WHERE system_id = ?`).get(input.systemId);
      return row && typeof row.ui_exclusions === 'string' ? { systemId: row.systemId, version: row.version, oldOid: row.oldOid,
        oid: row.oid, baseRevision: row.baseRevision, nextRevision: row.nextRevision, uiCachedOid: row.uiCachedOid,
        uiExclusions: JSON.parse(row.ui_exclusions), uiRequiresGitRepo: row.uiRequiresGitRepo == null ? undefined : row.uiRequiresGitRepo === 1,
        uiDependencyRegistration: row.uiDependencyRegistration ?? undefined, committed: row.committed === 1 } : null;
    }
    case 'prepareSystemIncoming': return db.prepare(`INSERT INTO git_system_incoming(system_id, version, old_oid, oid, base_revision, next_revision, ui_cached_oid, ui_exclusions, ui_requires_git_repo, ui_dependency_registration)
      SELECT system_id, version, oid, ?, ?, ?, ?, ?, ?, ? FROM git_system_sources
      WHERE system_id = ? AND version = ? AND oid = ? AND synced_revision IS ?
        AND unlink_pending = 0 AND initial_prepared_oid IS NULL
        AND NOT EXISTS (SELECT 1 FROM design_systems WHERE system_id = ? AND archive_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM git_ui_binding_edits WHERE system_id = ?)
      ON CONFLICT(system_id) DO NOTHING`).run(input.oid, input.baseRevision, input.nextRevision, input.uiCachedOid, JSON.stringify(input.uiExclusions),
      input.uiRequiresGitRepo === undefined ? null : Number(input.uiRequiresGitRepo), input.uiDependencyRegistration ?? null,
      input.systemId, input.version, input.oldOid, input.baseline, input.systemId, input.systemId).changes === 1;
    case 'finishSystemIncoming': return inTransaction(db, () => {
      const saved = db.prepare(`UPDATE git_system_sources SET oid = ?, last_commit_oid = ?, synced_revision = ?,
        ui_previous_oid = CASE WHEN ui_cached_oid IS NOT ? THEN ui_cached_oid ELSE ui_previous_oid END, ui_cached_oid = ?,
        ui_requires_git_repo = ?, ui_dependency_registration = ?
        WHERE system_id = ? AND version = ? AND oid = ? AND unlink_pending = 0
        AND EXISTS (SELECT 1 FROM git_system_incoming WHERE system_id = ? AND oid = ? AND next_revision = ?)`).run(
        input.oid, input.oid, input.nextRevision, input.uiCachedOid, input.uiCachedOid, input.uiRequiresGitRepo === undefined ? null : Number(input.uiRequiresGitRepo),
        input.uiDependencyRegistration ?? null, input.systemId, input.version, input.oldOid, input.systemId, input.oid, input.nextRevision).changes === 1;
      if (saved) {
        const add = db.prepare('INSERT OR IGNORE INTO git_system_ui_exclusions (system_id, subdir) VALUES (?, ?)');
        for (const subdir of input.uiExclusions) add.run(input.systemId, subdir);
        db.prepare('UPDATE git_system_incoming SET committed = 1 WHERE system_id = ?').run(input.systemId);
      }
      return saved;
    });
    case 'discardSystemIncoming':
    case 'completeSystemIncoming': return db.prepare('DELETE FROM git_system_incoming WHERE system_id = ? AND oid = ? AND committed = ?')
      .run(input.systemId, input.oid, Number(input.action === 'completeSystemIncoming')).changes === 1;
    case 'listUiExclusions': return db.prepare('SELECT subdir FROM git_system_ui_exclusions WHERE system_id = ?')
      .all(input.systemId).map(row => row.subdir);
    case 'trackUiExclusions': return inTransaction(db, () => {
      if (!db.prepare('SELECT 1 FROM git_system_sources WHERE system_id = ?').get(input.systemId)) return false;
      const add = db.prepare('INSERT OR IGNORE INTO git_system_ui_exclusions (system_id, subdir) VALUES (?, ?)');
      for (const subdir of input.subdirs) add.run(input.systemId, subdir);
      return true;
    });
    case 'advanceUiCache': return db.prepare(`UPDATE git_ui_library_sources SET previous_oid = last_synced_oid, last_synced_oid = ?
      WHERE system_id = ? AND version = ? AND last_synced_oid IS ?`).run(input.oid, input.systemId, input.version, input.oldOid).changes === 1;
  }
}
