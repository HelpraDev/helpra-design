export const externalGitSyncMigration = { version: 8, sql: `
  ALTER TABLE git_bindings ADD COLUMN last_commit_oid TEXT;
  ALTER TABLE git_bindings ADD COLUMN synced_revision TEXT;

  CREATE TABLE source_intents (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    project_key TEXT NOT NULL REFERENCES projects(project_key),
    wc_id TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES users(id),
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
    CHECK ((manifest_of_paths IS NULL) = (manifest_hash IS NULL)),
    CHECK (state <> 'applied' OR (manifest_hash IS NOT NULL AND result_revision IS NOT NULL))
  ) STRICT;
  CREATE INDEX source_intents_copy ON source_intents(project_key, wc_id);
  CREATE INDEX source_intents_actor ON source_intents(actor_id);
  CREATE INDEX source_intents_open ON source_intents(project_key, state, sequence)
    WHERE state IN ('prepared', 'needs_reconciliation');

  CREATE TABLE git_jobs (
    intent_id TEXT PRIMARY KEY REFERENCES source_intents(id),
    project_key TEXT NOT NULL REFERENCES projects(project_key),
    sequence INTEGER NOT NULL UNIQUE REFERENCES source_intents(sequence),
    binding_version INTEGER NOT NULL CHECK (binding_version > 1),
    base_oid TEXT,
    commit_oid TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'blocked', 'synced')),
    priority INTEGER NOT NULL DEFAULT 1 CHECK (priority IN (0, 1)),
    attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    next_at INTEGER NOT NULL CHECK (next_at >= 0),
    error_code TEXT,
    UNIQUE(binding_version, intent_id),
    CHECK (state <> 'synced' OR commit_oid IS NOT NULL)
  ) STRICT;
  CREATE INDEX git_jobs_project_fifo ON git_jobs(project_key, priority, sequence) WHERE state <> 'synced';
  CREATE INDEX git_jobs_ready ON git_jobs(state, next_at, sequence);
` } as const;
