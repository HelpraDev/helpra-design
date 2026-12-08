export const externalIntegrationMigration = { version: 5, sql: `
  CREATE TABLE secret_values (
    id TEXT PRIMARY KEY,
    purpose TEXT NOT NULL CHECK (purpose IN ('git_profile', 'smtp')),
    kid TEXT NOT NULL,
    nonce BLOB NOT NULL CHECK (length(nonce) = 12),
    ciphertext BLOB NOT NULL CHECK (length(ciphertext) > 0),
    auth_tag BLOB NOT NULL CHECK (length(auth_tag) = 16),
    version INTEGER NOT NULL CHECK (version > 0),
    UNIQUE (kid, nonce)
  ) STRICT;

  CREATE TABLE git_profiles (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL COLLATE NOCASE UNIQUE,
    provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab')),
    base_origin TEXT NOT NULL,
    secret_id TEXT NOT NULL UNIQUE REFERENCES secret_values(id) ON DELETE RESTRICT CHECK (secret_id = id),
    verification_state TEXT NOT NULL CHECK (verification_state IN ('verified', 'credentials', 'permission', 'rate_limited', 'network', 'destination')),
    verified_at INTEGER,
    account TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
  ) STRICT;

  ALTER TABLE projects ADD COLUMN git_binding_version INTEGER NOT NULL DEFAULT 1 CHECK (git_binding_version > 0);
  CREATE TABLE git_bindings (
    project_key TEXT PRIMARY KEY REFERENCES projects(project_key) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES git_profiles(id) ON DELETE RESTRICT,
    provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab')),
    base_origin TEXT NOT NULL,
    provider_repo_id TEXT NOT NULL,
    repository_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    subdir TEXT NOT NULL,
    expected_remote_oid TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 1),
    UNIQUE (provider, base_origin, provider_repo_id, branch, subdir)
  ) STRICT;
  CREATE INDEX git_bindings_by_profile ON git_bindings(profile_id);

  CREATE TABLE smtp_config (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    host TEXT,
    port INTEGER CHECK (port BETWEEN 1 AND 65535),
    tls_policy TEXT CHECK (tls_policy IN ('starttls', 'implicit')),
    login TEXT,
    sender TEXT,
    secret_id TEXT UNIQUE REFERENCES secret_values(id) ON DELETE RESTRICT CHECK (secret_id = 'smtp'),
    verified_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    CHECK ((host IS NULL) = (port IS NULL) AND (host IS NULL) = (tls_policy IS NULL)
      AND (host IS NULL) = (login IS NULL) AND (host IS NULL) = (sender IS NULL)),
    CHECK (enabled = 0 OR (host IS NOT NULL AND verified_at IS NOT NULL)),
    CHECK (enabled = 0 OR (login = '') = (secret_id IS NULL))
  ) STRICT;
  INSERT INTO smtp_config (singleton) VALUES (1);
  CREATE UNIQUE INDEX mail_outbox_nonce
    ON mail_outbox(json_extract(envelope, '$.kid'), json_extract(envelope, '$.nonce'))
    WHERE envelope IS NOT NULL;
  CREATE TRIGGER git_bindings_release_purged_project AFTER UPDATE OF lifecycle ON projects
    WHEN NEW.lifecycle = 'purged' AND OLD.lifecycle <> 'purged'
    BEGIN DELETE FROM git_bindings WHERE project_key = NEW.project_key; END;
` } as const;

export const externalGitlabScopeMigration = { version: 6, sql: `
  ALTER TABLE git_profiles ADD COLUMN token_permission TEXT CHECK (token_permission IN ('read', 'write'));
` } as const;

export const externalGitImportReceiptMigration = { version: 17, sql: `
  ALTER TABLE git_system_sources ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0);
  UPDATE git_system_sources SET oid = last_commit_oid WHERE initial_create = 1 AND last_commit_oid IS NOT NULL;
  UPDATE git_bindings SET expected_remote_oid = last_commit_oid
    WHERE initial_create = 1 AND last_commit_oid IS NOT NULL AND synced_revision IS NULL;
  CREATE TABLE git_import_receipts (
    actor TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('project', 'system')),
    target_id TEXT NOT NULL,
    PRIMARY KEY (actor, request_id)
  ) STRICT;
` } as const;

export const externalGitSystemUnlinkMigration = { version: 18, sql: `
  ALTER TABLE git_system_sources ADD COLUMN unlink_pending INTEGER NOT NULL DEFAULT 0 CHECK (unlink_pending IN (0, 1));
` } as const;
