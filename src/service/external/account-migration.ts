export const externalAccountMigration = { version: 4, sql: `
  ALTER TABLE roles ADD COLUMN retired_at INTEGER;
  ALTER TABLE users ADD COLUMN recovery_required INTEGER NOT NULL DEFAULT 0 CHECK (recovery_required IN (0, 1));
  CREATE INDEX users_active_admin ON users(id) WHERE global_role = 'Admin' AND state = 'active';
  CREATE TRIGGER users_keep_active_admin BEFORE UPDATE OF state, global_role, recovery_required ON users
    WHEN OLD.global_role = 'Admin' AND OLD.state = 'active' AND OLD.recovery_required = 0
    AND (NEW.global_role <> 'Admin' OR NEW.state <> 'active' OR NEW.recovery_required <> 0)
    AND NOT EXISTS (SELECT 1 FROM users WHERE global_role = 'Admin' AND state = 'active' AND recovery_required = 0 AND id <> OLD.id)
    BEGIN SELECT RAISE(ABORT, 'Last active Admin'); END;

  CREATE TABLE invitations (
    id TEXT PRIMARY KEY, token_digest TEXT NOT NULL UNIQUE,
    creator_id TEXT NOT NULL REFERENCES users(id), bound_email_key TEXT, bound_email_display TEXT,
    global_role TEXT NOT NULL CHECK (global_role IN ('Admin', 'Member')),
    default_role TEXT REFERENCES roles(role_id),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    used_at INTEGER, used_by TEXT REFERENCES users(id), revoked_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    CHECK ((global_role = 'Admin') = (default_role IS NULL)),
    CHECK ((bound_email_key IS NULL) = (bound_email_display IS NULL)),
    CHECK ((used_at IS NULL) = (used_by IS NULL)),
    CHECK (used_at IS NULL OR revoked_at IS NULL)
  ) STRICT;
  CREATE INDEX invitations_active ON invitations(expires_at) WHERE used_at IS NULL AND revoked_at IS NULL;
  CREATE INDEX invitations_default_role ON invitations(default_role);
  CREATE INDEX invitations_email ON invitations(bound_email_key);
  CREATE INDEX invitations_creator ON invitations(creator_id);
  CREATE INDEX invitations_used_by ON invitations(used_by);

  CREATE TABLE email_changes (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
    auth_epoch INTEGER NOT NULL, old_email_key TEXT NOT NULL, old_email_display TEXT NOT NULL,
    new_email_key TEXT NOT NULL, new_email_display TEXT NOT NULL,
    old_code_hmac TEXT, new_link_digest TEXT UNIQUE, old_verified_at INTEGER,
    flow TEXT NOT NULL CHECK (flow IN ('change', 'recovery')),
    state TEXT NOT NULL CHECK (state IN ('old', 'new', 'completed', 'cancelled')),
    expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
  ) STRICT;
  CREATE UNIQUE INDEX email_changes_active_user ON email_changes(user_id) WHERE state IN ('old', 'new');
  CREATE INDEX email_changes_by_user ON email_changes(user_id);
  CREATE INDEX email_changes_expiry ON email_changes(expires_at);

  CREATE TABLE mail_outbox (
    id TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK (purpose IN ('invitation', 'email_code', 'email_link', 'email_changed')),
    subject_ref TEXT NOT NULL, recipient TEXT NOT NULL, envelope TEXT,
    message_key TEXT NOT NULL UNIQUE, transport_version INTEGER NOT NULL CHECK (transport_version > 0),
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'sent', 'failed', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_error_code TEXT,
    CHECK ((state IN ('queued', 'sending')) = (envelope IS NOT NULL))
  ) STRICT;
  CREATE INDEX mail_outbox_ready ON mail_outbox(state, next_at);
  CREATE INDEX mail_outbox_subject ON mail_outbox(subject_ref, purpose, transport_version);
  CREATE INDEX mail_outbox_expiry ON mail_outbox(expires_at);
` } as const;
