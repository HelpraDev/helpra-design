export const externalAuthMigration = {
  version: 2,
  sql: `
    ALTER TABLE instance ADD COLUMN tls_config_json TEXT;

    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email_display TEXT NOT NULL,
      email_key TEXT NOT NULL UNIQUE,
      password_record TEXT NOT NULL,
      global_role TEXT NOT NULL CHECK (global_role IN ('Admin', 'Member')),
      default_project_role TEXT,
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled')),
      auth_epoch INTEGER NOT NULL DEFAULT 1 CHECK (auth_epoch >= 1),
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      CHECK ((global_role = 'Admin' AND default_project_role IS NULL) OR
             (global_role = 'Member' AND default_project_role IS NOT NULL AND
              default_project_role IN ('Designer', 'Client', 'Developer')))
    ) STRICT;

    CREATE TABLE browser_sessions (
      digest TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      epoch INTEGER NOT NULL CHECK (epoch >= 1),
      csrf_secret TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      idle_expires_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      CHECK (created_at <= last_used_at AND last_used_at <= idle_expires_at AND idle_expires_at <= expires_at)
    ) STRICT;
    CREATE INDEX browser_sessions_user ON browser_sessions (user_id);
    CREATE INDEX browser_sessions_expiry ON browser_sessions (expires_at);
    CREATE INDEX browser_sessions_idle_expiry ON browser_sessions (idle_expires_at);

    CREATE TABLE auth_limits (
      key TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL CHECK (attempts > 0),
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX auth_limits_expiry ON auth_limits (expires_at);

    CREATE TABLE project_events (
      event_id TEXT PRIMARY KEY,
      project_key TEXT,
      seq INTEGER,
      entity_kind TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor_id TEXT REFERENCES users(id),
      actor_display TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      channel TEXT NOT NULL,
      credential_id TEXT,
      at INTEGER NOT NULL,
      operation_id TEXT,
      from_json TEXT,
      to_json TEXT,
      content_revision TEXT,
      correlation_id TEXT,
      UNIQUE (project_key, seq),
      CHECK ((project_key IS NULL) = (seq IS NULL))
    ) STRICT;
    CREATE INDEX project_events_entity ON project_events (project_key, entity_kind, entity_id, seq DESC);
    CREATE INDEX project_events_action ON project_events (project_key, action, seq DESC);
    CREATE INDEX project_events_actor ON project_events (actor_id, at);
    CREATE UNIQUE INDEX project_events_instance_bootstrap ON project_events (entity_id)
      WHERE project_key IS NULL AND action = 'instance_bootstrapped';
  `,
};
