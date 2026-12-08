import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { externalError } from '../../contracts/external.js';
import { replaceFile } from '../../project/paths.js';
import { readInstance } from './instance.js';
import { externalAccountMigration } from './account-migration.js';
import { externalGitImportReceiptMigration, externalGitlabScopeMigration, externalGitSystemUnlinkMigration, externalIntegrationMigration } from './integrations/migration.js';
import { externalAuthMigration } from './auth-migration.js';
import { externalProjectMigration } from './project-migration.js';
import { externalGitAutoSyncMigration, externalGitRecoveryMigration, gitPublicationRecoveryMigration, seedReservationMigration } from './git/auto-sync-migration.js';
import { externalGitSyncMigration } from './git/migration.js';
import { externalCredentialMigration } from './oauth/migration.js';
import { externalBridgeMigration, externalCanvasTaskFenceMigration } from './bridge/migration.js';
import { externalWorkflowMigration } from './workflow/migration.js';
import { createPrivateFile, ensurePrivateDirectory, inspectPrivateFile, syncDirectory } from './private-storage.js';

interface Migration { version: number; sql: string; rebuildForeignKeys?: true }
interface AppliedMigration { version: number; checksum: string }

export const migrations: readonly Migration[] = [
  { version: 1, sql: `
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY CHECK (version > 0),
      checksum TEXT NOT NULL CHECK (length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*'),
      applied_at INTEGER NOT NULL CHECK (applied_at >= 0)
    ) STRICT;

    CREATE TABLE instance (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      instance_id TEXT NOT NULL UNIQUE,
      control_origin TEXT,
      preview_origin TEXT,
      tls_mode TEXT,
      admin_bootstrapped_at INTEGER CHECK (admin_bootstrapped_at >= 0),
      config_version INTEGER NOT NULL DEFAULT 1 CHECK (config_version > 0),
      CHECK ((control_origin IS NULL) = (preview_origin IS NULL)),
      CHECK (control_origin <> preview_origin)
    ) STRICT;
  ` },
  externalAuthMigration,
  externalProjectMigration,
  externalAccountMigration,
  externalIntegrationMigration,
  externalGitlabScopeMigration,
  externalCredentialMigration,
  externalGitSyncMigration,
  externalBridgeMigration,
  externalWorkflowMigration,
  { version: 11, sql: `ALTER TABLE roles ADD COLUMN description TEXT NOT NULL DEFAULT '';` },
  externalCanvasTaskFenceMigration,
  // Preserve distinct locations until the catalog can validate their current topology.
  { version: 13, sql: `
    DELETE FROM user_recents WHERE NOT json_valid(value);
    UPDATE user_recents AS r
      SET value = json_set(r.value, '$.projectId', c.portable_project_id)
      FROM project_copies AS c
      WHERE json_extract(r.value, '$.kind') = 'canvas'
        AND json_type(r.value, '$.projectId') IS NULL
        AND c.wc_id = json_extract(r.value, '$.workingCopyId');
  ` },
  { version: 14, sql: `
    ALTER TABLE git_bindings ADD COLUMN import_baseline TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(import_baseline));
    CREATE TABLE git_system_sources (
      system_id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES git_profiles(id) ON DELETE RESTRICT,
      repository_id TEXT NOT NULL,
      repository_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      subdir TEXT NOT NULL,
      oid TEXT NOT NULL
    ) STRICT;
    CREATE INDEX git_system_sources_by_profile ON git_system_sources(profile_id);
  ` },
  { version: 15, sql: `
    ALTER TABLE git_bindings ADD COLUMN import_pending INTEGER NOT NULL DEFAULT 0 CHECK (import_pending IN (0, 1));
    ALTER TABLE git_system_sources ADD COLUMN import_id TEXT;
    ALTER TABLE git_system_sources ADD COLUMN name TEXT;
  ` },
  { version: 16, sql: `
    ALTER TABLE git_bindings ADD COLUMN initial_create INTEGER NOT NULL DEFAULT 0 CHECK (initial_create IN (0, 1));
    ALTER TABLE git_bindings ADD COLUMN initial_prepared_oid TEXT;
    ALTER TABLE git_system_sources ADD COLUMN initial_create INTEGER NOT NULL DEFAULT 0 CHECK (initial_create IN (0, 1));
    ALTER TABLE git_system_sources ADD COLUMN initial_prepared_oid TEXT;
    ALTER TABLE git_system_sources ADD COLUMN last_commit_oid TEXT;
  ` },
  externalGitImportReceiptMigration,
  externalGitSystemUnlinkMigration,
  { version: 19, sql: `
    ALTER TABLE git_system_sources ADD COLUMN initial_push_state TEXT
      CHECK (initial_push_state IN ('single', 'legacy', 'overlapping'));
    UPDATE git_system_sources SET initial_push_state = 'legacy' WHERE initial_prepared_oid IS NOT NULL;
  ` },
  externalGitAutoSyncMigration, externalGitRecoveryMigration, gitPublicationRecoveryMigration, seedReservationMigration,
  { version: 24, sql: `
    ALTER TABLE git_system_sources ADD COLUMN ui_requires_git_repo INTEGER CHECK (ui_requires_git_repo IN (0, 1));
    ALTER TABLE git_system_incoming ADD COLUMN ui_requires_git_repo INTEGER CHECK (ui_requires_git_repo IN (0, 1));
  ` },
  { version: 25, sql: `
    ALTER TABLE git_system_sources ADD COLUMN ui_dependency_registration TEXT;
    ALTER TABLE git_system_incoming ADD COLUMN ui_dependency_registration TEXT;
  ` },
  { version: 26, sql: 'ALTER TABLE git_system_sources ADD COLUMN unlink_registration TEXT;' },
  { version: 27, sql: `
    ALTER TABLE mail_outbox ADD COLUMN resend_envelope TEXT
      CHECK (resend_envelope IS NULL OR (state = 'sent' AND purpose = 'invitation'));
    CREATE UNIQUE INDEX mail_outbox_resend_link ON mail_outbox(subject_ref) WHERE resend_envelope IS NOT NULL;
  ` },
  { version: 28, sql: `
    ALTER TABLE invitations ADD COLUMN link_version INTEGER NOT NULL DEFAULT 1 CHECK (link_version > 0);
  ` },
  { version: 29, sql: `
    ALTER TABLE mail_outbox ADD COLUMN message_id TEXT;
    UPDATE mail_outbox SET message_id = message_key
      WHERE attempts > 0 AND message_key = '<' || id || '@helpra-design.local>';
    UPDATE invitations AS i SET revoked_at = CAST(unixepoch('subsec') * 1000 AS INTEGER), version = version + 1
      WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > unixepoch('subsec') * 1000
        AND EXISTS (SELECT 1 FROM users WHERE email_key = i.bound_email_key);
    UPDATE mail_outbox SET state = 'cancelled', envelope = NULL
      WHERE purpose = 'invitation' AND state IN ('queued', 'sending')
        AND subject_ref IN (SELECT id FROM invitations WHERE revoked_at IS NOT NULL);
    UPDATE mail_outbox SET resend_envelope = NULL
      WHERE resend_envelope IS NOT NULL
        AND subject_ref IN (SELECT id FROM invitations WHERE revoked_at IS NOT NULL);
  ` },
  { version: 30, sql: `ALTER TABLE source_intents ADD COLUMN incoming_baseline TEXT
    CHECK (json_valid(incoming_baseline) AND json_type(incoming_baseline) = 'array' OR incoming_baseline IS NULL);` },
  { version: 31, sql: `
    ALTER TABLE git_bindings ADD COLUMN synced_owned_digest TEXT;
    ALTER TABLE source_intents ADD COLUMN selects_design_system INTEGER NOT NULL DEFAULT 0 CHECK (selects_design_system IN (0, 1));
  ` },
  { version: 32, sql: `
    CREATE TABLE preview_asset_leases (
      lease_id TEXT PRIMARY KEY,
      display_digest TEXT NOT NULL,
      grant_digest TEXT NOT NULL,
      credential_id TEXT NOT NULL,
      working_copy_id TEXT NOT NULL,
      render_id TEXT NOT NULL,
      grant_json TEXT NOT NULL CHECK (json_valid(grant_json)),
      document_expires_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      opened INTEGER NOT NULL DEFAULT 0 CHECK (opened IN (0, 1))
    ) STRICT;
    CREATE INDEX preview_asset_leases_expiry ON preview_asset_leases(expires_at, document_expires_at);
  ` },
  { version: 33, sql: `
    ALTER TABLE preview_asset_leases ADD COLUMN recover_until INTEGER NOT NULL DEFAULT 0;
    UPDATE preview_asset_leases SET recover_until = expires_at WHERE opened = 1;
    CREATE TABLE preview_lease_clock (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      boot TEXT NOT NULL,
      wall INTEGER NOT NULL,
      uptime INTEGER NOT NULL,
      wall_offset INTEGER NOT NULL,
      uptime_origin INTEGER NOT NULL,
      logical INTEGER NOT NULL
    ) STRICT;
  ` },
  { version: 34, sql: `
    ALTER TABLE preview_lease_clock DROP COLUMN wall_offset;
    ALTER TABLE preview_lease_clock DROP COLUMN uptime_origin;
    DELETE FROM preview_lease_clock;
    UPDATE preview_asset_leases SET expires_at = 0, recover_until = 0, document_expires_at = 0;
    ALTER TABLE resource_grants ADD COLUMN preview_deadline INTEGER;
    ALTER TABLE resource_grants ADD COLUMN preview_retired_at INTEGER;
    UPDATE resource_grants SET preview_deadline = 0 WHERE access_kind IN ('render', 'capture-preview', 'system');
    CREATE INDEX preview_grants_deadline ON resource_grants(preview_deadline) WHERE preview_deadline IS NOT NULL AND preview_retired_at IS NULL;
    CREATE INDEX preview_grants_retired ON resource_grants(preview_retired_at) WHERE preview_retired_at IS NOT NULL;
  ` },
];

function expectedMigrations(source: readonly Migration[]): AppliedMigration[] {
  return source.map(({ version, sql }, index) => {
    if (version !== index + 1) throw externalError('external_schema_incompatible');
    return { version, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

function readHistory(database: DatabaseSync, expected: readonly AppliedMigration[], requireInstance = false): AppliedMigration[] {
  const version = database.prepare('PRAGMA user_version').get()?.user_version;
  if (typeof version !== 'number' || version < 0 || version > expected.length) {
    throw externalError('external_schema_incompatible');
  }
  if (version === 0) {
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' LIMIT 1").get()) {
      throw externalError('external_schema_incompatible');
    }
    if (requireInstance) throw externalError('external_recovery_required');
    return [];
  }
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").get()) {
    throw externalError('external_schema_incompatible');
  }
  const saved = database.prepare('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version').all();
  const installed = expected.slice(0, version);
  if (saved.length !== version || installed.some((migration, index) => {
    const row = saved[index];
    return row?.version !== migration.version || row.checksum !== migration.checksum ||
      typeof row.applied_at !== 'number' || !Number.isSafeInteger(row.applied_at) || row.applied_at < 0;
  })) throw externalError('external_schema_incompatible');
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'instance'").get()) {
    throw externalError('external_recovery_required');
  }
  readInstance(database);
  return installed;
}

function verifyBackup(filename: string, installed: readonly AppliedMigration[]): void {
  const snapshot = new DatabaseSync(filename, { allowExtension: false });
  try {
    // Publish a self-contained file, regardless of the source journal mode.
    snapshot.exec('PRAGMA synchronous = FULL');
    if (snapshot.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete' ||
        snapshot.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
        snapshot.prepare('PRAGMA foreign_key_check').get()) throw externalError('external_backup_failed');
    if (readHistory(snapshot, installed).length !== installed.length) throw externalError('external_backup_failed');
  } finally { snapshot.close(); }
}

async function backupDatabase(filename: string, backupDir: string, installed: readonly AppliedMigration[]): Promise<void> {
  await ensurePrivateDirectory(backupDir);
  const name = `schema-${installed.length}-${randomUUID()}`;
  const temporary = path.join(backupDir, `.${name}.pending`);
  await ensurePrivateDirectory(temporary);
  try {
    const destination = path.join(temporary, path.basename(filename));
    await createPrivateFile(destination);
    // The migration connection owns the write reservation. Take the snapshot from a second connection.
    const source = new DatabaseSync(filename, { readOnly: true, allowExtension: false });
    try { await backup(source, destination); }
    finally { source.close(); }
    verifyBackup(destination, installed);
    if (!(await inspectPrivateFile(destination))) throw externalError('external_backup_failed');
    const handle = await open(destination, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(destination)) hash.update(bytes);
    await createPrivateFile(path.join(temporary, 'metadata.json'), JSON.stringify({
      schemaVersion: installed.length, migrations: installed, databaseChecksum: hash.digest('hex'),
    }) + '\n');
    await syncDirectory(temporary);
    await replaceFile(temporary, path.join(backupDir, name));
    await syncDirectory(backupDir);
  } catch {
    // A failed or interrupted snapshot cannot be mistaken for a published backup.
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
    throw externalError('external_backup_failed');
  }
}

export function configureDatabase(database: DatabaseSync, { source = migrations, requireInstance = false } = {}): void {
  database.exec('PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 750;');
  readHistory(database, expectedMigrations(source), requireInstance);
  if (database.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
    throw externalError('external_store_unavailable');
  }
}

export async function migrateDatabase(database: DatabaseSync, options: {
  filename: string; backupDir: string; requireInstance?: boolean; seed: () => void; configure: () => void;
}, source = migrations): Promise<void> {
  const expected = expectedMigrations(source);
  const history = readHistory(database, expected, options.requireInstance);
  const rebuild = source.slice(history.length).some(migration => migration.rebuildForeignKeys);
  if (rebuild) database.exec('PRAGMA foreign_keys = OFF');
  let began = false;
  try {
    database.exec('BEGIN IMMEDIATE');
    began = true;
    const installed = readHistory(database, expected, options.requireInstance);
    if (installed.length < expected.length) {
      if (installed.length > 0) await backupDatabase(options.filename, options.backupDir, installed);
      for (const [index, migration] of source.entries()) {
        const record = expected[index];
        if (!record || index < installed.length) continue;
        database.exec(migration.sql);
        database.prepare('INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)')
          .run(record.version, record.checksum, Date.now());
        database.exec(`PRAGMA user_version = ${record.version}`);
        if (record.version === 1) options.seed();
      }
    }
    options.configure();
    if (rebuild && database.prepare('PRAGMA foreign_key_check').get()) throw externalError('external_schema_incompatible');
    database.exec('COMMIT');
  } catch (error) {
    if (began) try { database.exec('ROLLBACK'); } catch { /* Some SQLite errors roll back automatically. */ }
    throw error;
  } finally {
    if (rebuild) database.exec('PRAGMA foreign_keys = ON');
  }
}
