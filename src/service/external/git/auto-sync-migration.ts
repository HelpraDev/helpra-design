const syncColumns = (table: string) => `
  ALTER TABLE ${table} ADD COLUMN last_checked_at INTEGER;
  ALTER TABLE ${table} ADD COLUMN last_synced_at INTEGER;
  ALTER TABLE ${table} ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'idle'
    CHECK (sync_status IN ('idle','syncing','synced','error','conflict'));
  ALTER TABLE ${table} ADD COLUMN last_error_code TEXT;
  ALTER TABLE ${table} ADD COLUMN error_streak INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ${table} ADD COLUMN next_retry_at INTEGER;
`;

export const externalGitAutoSyncMigration = { version: 20, sql: `
  ${syncColumns('git_bindings')}
  ${syncColumns('git_system_sources')}
  CREATE TABLE git_ui_library_sources (
    system_id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    profile_id TEXT NOT NULL REFERENCES git_profiles(id) ON DELETE RESTRICT,
    repository_id TEXT NOT NULL,
    repository_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    subdir TEXT NOT NULL DEFAULT '',
    package_name TEXT NOT NULL,
    last_synced_oid TEXT,
    previous_oid TEXT
  ) STRICT;
  ${syncColumns('git_ui_library_sources')}
  CREATE INDEX git_ui_library_sources_by_profile ON git_ui_library_sources(profile_id);

  CREATE TABLE system_ui_library_versions (
    system_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version > 0),
    local_path TEXT
  ) STRICT;
  ALTER TABLE git_system_sources ADD COLUMN synced_revision TEXT;
  ALTER TABLE git_system_sources ADD COLUMN ui_cached_oid TEXT;
  ALTER TABLE git_system_sources ADD COLUMN ui_previous_oid TEXT;
` } as const;

export const externalGitRecoveryMigration = { version: 21, rebuildForeignKeys: true, sql: `
  CREATE TABLE incoming_capable_intents (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    project_key TEXT NOT NULL REFERENCES projects(project_key),
    wc_id TEXT NOT NULL,
    actor_id TEXT REFERENCES users(id),
    actor_name TEXT NOT NULL,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
    channel TEXT NOT NULL CHECK (channel IN ('http', 'mcp')),
    op_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    base_revision TEXT NOT NULL,
    result_revision TEXT,
    manifest_of_paths TEXT CHECK (json_valid(manifest_of_paths) AND json_type(manifest_of_paths) = 'array'),
    manifest_hash TEXT,
    binding_version INTEGER,
    incoming_oid TEXT,
    initial_snapshot_revision TEXT,
    state TEXT NOT NULL CHECK (state IN ('prepared', 'applied', 'aborted', 'needs_reconciliation')),
    response_json TEXT CHECK (json_valid(response_json)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    UNIQUE(project_key, op_id),
    FOREIGN KEY(project_key, wc_id) REFERENCES project_copies(project_key, wc_id),
    CHECK (actor_id IS NOT NULL OR incoming_oid IS NOT NULL),
    CHECK ((manifest_of_paths IS NULL) = (manifest_hash IS NULL)),
    CHECK (state <> 'applied' OR (manifest_hash IS NOT NULL AND result_revision IS NOT NULL))
  ) STRICT;
  INSERT INTO incoming_capable_intents SELECT * FROM source_intents;
  DROP TABLE source_intents;
  ALTER TABLE incoming_capable_intents RENAME TO source_intents;
  CREATE INDEX source_intents_copy ON source_intents(project_key, wc_id);
  CREATE INDEX source_intents_actor ON source_intents(actor_id);
  CREATE INDEX source_intents_open ON source_intents(project_key, state, sequence)
    WHERE state IN ('prepared', 'needs_reconciliation');

  ALTER TABLE git_system_sources ADD COLUMN initial_prepared_revision TEXT;
  ALTER TABLE system_ui_library_versions ADD COLUMN explicit_none INTEGER NOT NULL DEFAULT 0 CHECK (explicit_none IN (0, 1));
  CREATE TABLE git_system_incoming (
    system_id TEXT PRIMARY KEY REFERENCES git_system_sources(system_id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    old_oid TEXT NOT NULL,
    oid TEXT NOT NULL,
    base_revision TEXT NOT NULL,
    next_revision TEXT NOT NULL,
    ui_cached_oid TEXT
  ) STRICT;

  CREATE TABLE git_system_ui_exclusions (
    system_id TEXT NOT NULL,
    subdir TEXT NOT NULL,
    PRIMARY KEY (system_id, subdir)
  ) STRICT;

  CREATE TABLE git_ui_preview_pins (
    system_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    oid TEXT NOT NULL,
    same_repo INTEGER NOT NULL CHECK (same_repo IN (0, 1)),
    profile_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    repository_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    subdir TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (system_id, source_id, oid, same_repo, profile_id, repository_path, branch, subdir)
  ) STRICT;
` } as const;

export const gitPublicationRecoveryMigration = { version: 22, sql: `
  ALTER TABLE git_system_incoming ADD COLUMN ui_exclusions TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(ui_exclusions));
  ALTER TABLE git_system_incoming ADD COLUMN committed INTEGER NOT NULL DEFAULT 0 CHECK (committed IN (0, 1));
  CREATE TABLE git_ui_binding_edits (
    system_id TEXT PRIMARY KEY,
    receipt TEXT NOT NULL CHECK (json_valid(receipt)),
    committed INTEGER NOT NULL DEFAULT 0 CHECK (committed IN (0, 1))
  ) STRICT;
  CREATE TABLE design_system_reservations (
    system_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    destination TEXT UNIQUE
  ) STRICT;
` } as const;

export const seedReservationMigration = { version: 23, sql: `
  ALTER TABLE design_system_reservations ADD COLUMN managed_creator TEXT REFERENCES users(id);
  CREATE TABLE git_seed_reservations (
    key TEXT PRIMARY KEY,
    profiles TEXT NOT NULL CHECK (json_valid(profiles)),
    destination TEXT NOT NULL CHECK (json_valid(destination)),
    oid TEXT NOT NULL,
    same_repo INTEGER NOT NULL CHECK (same_repo IN (0, 1))
  ) STRICT;
` } as const;
