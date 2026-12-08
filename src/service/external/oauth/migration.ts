export const externalCredentialMigration = { version: 7, sql: `
  CREATE TABLE device_grants (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    issuer TEXT NOT NULL,
    client_id TEXT NOT NULL,
    flow TEXT NOT NULL CHECK (flow IN ('browser', 'device')),
    label TEXT NOT NULL,
    scopes TEXT NOT NULL,
    resources TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
  ) STRICT;
  CREATE INDEX device_grants_owner ON device_grants (owner_id, revoked_at, created_at DESC);
  CREATE INDEX device_grants_expiry ON device_grants (expires_at);

  CREATE TABLE oauth_requests (
    id TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    state TEXT NOT NULL,
    scopes TEXT NOT NULL,
    resources TEXT NOT NULL,
    label TEXT NOT NULL,
    consent_nonce TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
    session_digest TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id),
    epoch INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    UNIQUE (issuer, client_id, state)
  ) STRICT;
  CREATE INDEX oauth_requests_expiry ON oauth_requests (expires_at);
  CREATE INDEX oauth_requests_owner ON oauth_requests (owner_id);

  CREATE TABLE oauth_codes (
    digest TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE REFERENCES oauth_requests(id) ON DELETE CASCADE,
    grant_id TEXT REFERENCES device_grants(id),
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  ) STRICT;
  CREATE INDEX oauth_codes_grant ON oauth_codes (grant_id);
  CREATE INDEX oauth_codes_expiry ON oauth_codes (expires_at);

  CREATE TABLE device_codes (
    id TEXT PRIMARY KEY,
    device_digest TEXT NOT NULL UNIQUE,
    user_code_hmac TEXT NOT NULL UNIQUE,
    issuer TEXT NOT NULL,
    client_id TEXT NOT NULL,
    scopes TEXT NOT NULL,
    resources TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
    session_digest TEXT,
    owner_id TEXT REFERENCES users(id),
    epoch INTEGER,
    consent_nonce TEXT,
    poll_interval INTEGER NOT NULL CHECK (poll_interval >= 5),
    last_poll_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX device_codes_expiry ON device_codes (expires_at);
  CREATE INDEX device_codes_owner ON device_codes (owner_id);

  CREATE TABLE oauth_tokens (
    id TEXT PRIMARY KEY,
    digest TEXT NOT NULL UNIQUE,
    grant_id TEXT NOT NULL REFERENCES device_grants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    audience TEXT CHECK ((kind = 'access' AND audience IS NOT NULL) OR (kind = 'refresh' AND audience IS NULL)),
    family_id TEXT NOT NULL,
    parent_id TEXT REFERENCES oauth_tokens(id) ON DELETE SET NULL,
    generation INTEGER NOT NULL CHECK (generation >= 0),
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    revoked_at INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX oauth_tokens_refresh_generation ON oauth_tokens (family_id, generation) WHERE kind = 'refresh';
  CREATE INDEX oauth_tokens_family ON oauth_tokens (family_id);
  CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id, expires_at);
  CREATE INDEX oauth_tokens_parent ON oauth_tokens (parent_id);
  CREATE INDEX oauth_tokens_expiry ON oauth_tokens (kind, expires_at);

  CREATE TABLE personal_tokens (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    issuer TEXT NOT NULL,
    label TEXT NOT NULL,
    display_prefix TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL,
    resources TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    creation_key TEXT NOT NULL,
    UNIQUE (owner_id, issuer, creation_key)
  ) STRICT;
  CREATE INDEX personal_tokens_owner ON personal_tokens (owner_id, revoked_at, created_at DESC);
  CREATE INDEX personal_tokens_expiry ON personal_tokens (expires_at);
` };
