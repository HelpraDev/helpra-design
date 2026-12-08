export const externalBridgeMigration = { version: 9, sql: `
  CREATE TABLE bridge_installations (
    owner_id TEXT NOT NULL REFERENCES users(id),
    install_id TEXT NOT NULL,
    issuer TEXT NOT NULL,
    public_proof_key TEXT NOT NULL,
    credential_ref TEXT NOT NULL,
    device_label TEXT NOT NULL,
    PRIMARY KEY (owner_id, install_id)
  ) STRICT;

  CREATE TABLE bridge_sessions (
    owner_id TEXT NOT NULL,
    install_id TEXT NOT NULL,
    session_id TEXT NOT NULL UNIQUE,
    generation INTEGER NOT NULL CHECK (generation > 0),
    credential_digest TEXT NOT NULL,
    lease_expires INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (owner_id, install_id),
    FOREIGN KEY (owner_id, install_id) REFERENCES bridge_installations(owner_id, install_id)
  ) STRICT;
  CREATE INDEX bridge_owner_lease ON bridge_sessions(owner_id, lease_expires);

  CREATE TABLE bridge_targets (
    owner_id TEXT NOT NULL,
    install_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('orca', 't3code')),
    instance TEXT NOT NULL,
    target_ref TEXT NOT NULL,
    project_scope TEXT NOT NULL,
    project_key TEXT,
    wc_id TEXT,
    identity_digest TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    target_json TEXT NOT NULL CHECK (json_valid(target_json)),
    PRIMARY KEY (owner_id, install_id, provider, instance, target_ref, project_scope),
    FOREIGN KEY (owner_id, install_id) REFERENCES bridge_sessions(owner_id, install_id),
    FOREIGN KEY (project_key, wc_id) REFERENCES project_copies(project_key, wc_id),
    CHECK (project_scope = coalesce(project_key, '') AND (project_key IS NULL) = (wc_id IS NULL)),
    CHECK (provider <> 't3code' OR project_key IS NOT NULL)
  ) STRICT;
  CREATE INDEX bridge_targets_copy ON bridge_targets(project_key, wc_id);

  CREATE TABLE target_selections (
    owner_id TEXT NOT NULL REFERENCES users(id),
    ui_session TEXT NOT NULL,
    project_key TEXT NOT NULL,
    wc_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    selection_json TEXT NOT NULL CHECK (json_valid(selection_json)),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, ui_session, project_key, wc_id),
    FOREIGN KEY (project_key, wc_id) REFERENCES project_copies(project_key, wc_id)
  ) STRICT;
  CREATE INDEX target_selections_copy ON target_selections(project_key, wc_id);

  CREATE TABLE dispatch_receipts (
    owner_id TEXT NOT NULL,
    install_id TEXT NOT NULL,
    credential_ref TEXT NOT NULL,
    project_key TEXT NOT NULL,
    wc_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    destination_json TEXT NOT NULL CHECK (json_valid(destination_json)),
    payload_hash TEXT NOT NULL,
    snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
    message_hash TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt > 0),
    generation INTEGER NOT NULL CHECK (generation >= 0),
    started_generation INTEGER CHECK (started_generation > 0),
    state TEXT NOT NULL CHECK (state IN ('prepared', 'started', 'unknown', 'settled')),
    external_receipt TEXT CHECK (json_valid(external_receipt)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, wc_id, thread_id, message_id),
    FOREIGN KEY (owner_id, install_id) REFERENCES bridge_installations(owner_id, install_id),
    FOREIGN KEY (project_key, wc_id) REFERENCES project_copies(project_key, wc_id)
  ) STRICT;
  CREATE INDEX dispatch_receipts_copy ON dispatch_receipts(project_key, wc_id);
  CREATE INDEX dispatch_receipts_work ON dispatch_receipts(owner_id, install_id, state, created_at);
` } as const;

export const externalCanvasTaskFenceMigration = { version: 12, sql: `
  CREATE TABLE canvas_task_fences (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_key TEXT NOT NULL,
    wc_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (owner_id, project_key, wc_id, thread_id, message_id),
    FOREIGN KEY (project_key, wc_id) REFERENCES project_copies(project_key, wc_id) ON DELETE CASCADE
  ) STRICT;
` } as const;
