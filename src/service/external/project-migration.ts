export const externalProjectMigration = { version: 3, rebuildForeignKeys: true, sql: `
  CREATE TABLE roles (
    role_id TEXT PRIMARY KEY, name TEXT NOT NULL,
    is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
    permissions_json TEXT NOT NULL CHECK (json_valid(permissions_json) AND json_type(permissions_json) = 'array'),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  ) STRICT;
  INSERT INTO roles VALUES
    ('designer', 'Дизайнер', 1, '["canvas.edit","comments.read","comments.write","drawing.annotate","approvals.set_status","design_systems.manage"]', 1, unixepoch() * 1000, unixepoch() * 1000),
    ('client', 'Заказчик', 1, '["comments.read","comments.write","drawing.annotate","approvals.set_status"]', 1, unixepoch() * 1000, unixepoch() * 1000),
    ('developer', 'Разработчик', 1, '["comments.read","comments.write"]', 1, unixepoch() * 1000, unixepoch() * 1000);

  CREATE TABLE users_with_roles (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email_display TEXT NOT NULL, email_key TEXT NOT NULL UNIQUE,
    password_record TEXT NOT NULL, global_role TEXT NOT NULL CHECK (global_role IN ('Admin', 'Member')),
    default_project_role TEXT REFERENCES roles(role_id),
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled')),
    auth_epoch INTEGER NOT NULL DEFAULT 1 CHECK (auth_epoch >= 1),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    CHECK ((global_role = 'Admin') = (default_project_role IS NULL))
  ) STRICT;
  INSERT INTO users_with_roles SELECT id, name, email_display, email_key, password_record, global_role,
    lower(default_project_role), state, auth_epoch, version, created_at FROM users;
  DROP TABLE users;
  ALTER TABLE users_with_roles RENAME TO users;
  CREATE INDEX users_default_role ON users(default_project_role);

  CREATE TABLE projects (
    project_key TEXT PRIMARY KEY, name TEXT NOT NULL,
    lifecycle TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active', 'archived', 'purged')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    acl_version INTEGER NOT NULL DEFAULT 1 CHECK (acl_version > 0),
    workflow_version INTEGER NOT NULL DEFAULT 1 CHECK (workflow_version > 0),
    review_seq INTEGER NOT NULL DEFAULT 0 CHECK (review_seq >= 0),
    visibility_version INTEGER NOT NULL DEFAULT 1 CHECK (visibility_version > 0),
    trash_id TEXT UNIQUE, archived_at INTEGER
  ) STRICT;

  CREATE TABLE project_copies (
    wc_id TEXT PRIMARY KEY, project_key TEXT NOT NULL REFERENCES projects(project_key),
    portable_project_id TEXT NOT NULL, managed_locator TEXT NOT NULL UNIQUE,
    is_primary INTEGER NOT NULL DEFAULT 1 CHECK (is_primary IN (0, 1)),
    retired_at INTEGER,
    UNIQUE(project_key, wc_id)
  ) STRICT;
  CREATE INDEX project_copies_by_project ON project_copies(project_key);
  CREATE UNIQUE INDEX project_primary_copy ON project_copies(project_key) WHERE is_primary = 1 AND retired_at IS NULL;

  CREATE TABLE project_members (
    project_key TEXT NOT NULL REFERENCES projects(project_key),
    user_id TEXT NOT NULL REFERENCES users(id),
    joined_role TEXT NOT NULL REFERENCES roles(role_id),
    override_role TEXT REFERENCES roles(role_id),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    PRIMARY KEY (project_key, user_id)
  ) STRICT;
  CREATE INDEX project_members_by_user ON project_members(user_id, project_key);
  CREATE INDEX project_members_joined_role ON project_members(joined_role);
  CREATE INDEX project_members_override_role ON project_members(override_role);
  CREATE TRIGGER project_members_insert_guard BEFORE INSERT ON project_members
    WHEN EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND global_role = 'Admin')
    BEGIN SELECT RAISE(ABORT, 'Admin cannot have a project membership'); END;
  CREATE TRIGGER project_members_update_guard BEFORE UPDATE OF user_id ON project_members
    WHEN EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND global_role = 'Admin')
    BEGIN SELECT RAISE(ABORT, 'Admin cannot have a project membership'); END;
  CREATE TRIGGER project_admin_promotion AFTER UPDATE OF global_role ON users WHEN NEW.global_role = 'Admin'
    BEGIN DELETE FROM project_members WHERE user_id = NEW.id; END;
  CREATE TRIGGER project_member_added AFTER INSERT ON project_members
    BEGIN UPDATE projects SET acl_version = acl_version + 1 WHERE project_key = NEW.project_key; END;
  CREATE TRIGGER project_member_changed AFTER UPDATE ON project_members
    BEGIN UPDATE projects SET acl_version = acl_version + 1 WHERE project_key IN (NEW.project_key, OLD.project_key); END;
  CREATE TRIGGER project_member_removed AFTER DELETE ON project_members
    BEGIN UPDATE projects SET acl_version = acl_version + 1 WHERE project_key = OLD.project_key; END;
  CREATE TRIGGER project_role_permissions AFTER UPDATE OF permissions_json ON roles
    WHEN NEW.permissions_json <> OLD.permissions_json
    BEGIN UPDATE projects SET acl_version = acl_version + 1 WHERE project_key IN (
      SELECT project_key FROM project_members WHERE COALESCE(override_role, joined_role) = NEW.role_id
    ); END;

  CREATE TABLE design_systems (
    system_id TEXT PRIMARY KEY, created_by_user_id TEXT NOT NULL REFERENCES users(id),
    archive_id TEXT UNIQUE, version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
  ) STRICT;
  CREATE INDEX design_systems_creator ON design_systems(created_by_user_id);

  CREATE TABLE resource_grants (
    digest TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), credential_ref TEXT NOT NULL,
    credential_kind TEXT NOT NULL CHECK (credential_kind IN ('browser', 'bearer')),
    audience TEXT NOT NULL CHECK (audience IN ('http', 'mcp')),
    auth_epoch INTEGER NOT NULL, project_key TEXT, wc_id TEXT,
    acl_version INTEGER, access_kind TEXT NOT NULL CHECK (access_kind IN ('render', 'system', 'capture-preview',
      'resource', 'download', 'export-job', 'staged-attachment', 'purge')),
    resource_id TEXT NOT NULL, operation TEXT NOT NULL, system_id TEXT REFERENCES design_systems(system_id),
    revision TEXT NOT NULL, expires_at INTEGER NOT NULL,
    CHECK ((project_key IS NULL) = (wc_id IS NULL) AND (project_key IS NULL) = (acl_version IS NULL)),
    FOREIGN KEY (project_key, wc_id) REFERENCES project_copies(project_key, wc_id)
  ) STRICT;
  CREATE INDEX grants_project ON resource_grants(project_key, wc_id);
  CREATE INDEX grants_resource ON resource_grants(access_kind, resource_id);
  CREATE INDEX grants_system ON resource_grants(system_id);
  CREATE INDEX grants_credential ON resource_grants(owner_id, credential_ref);
  CREATE INDEX grants_expiry ON resource_grants(expires_at);

  CREATE TABLE user_recents (
    user_id TEXT NOT NULL REFERENCES users(id), scope TEXT NOT NULL, target TEXT NOT NULL,
    value TEXT NOT NULL, opened_at INTEGER NOT NULL, PRIMARY KEY(user_id, scope, target)
  ) STRICT;
  CREATE INDEX user_recents_by_time ON user_recents(user_id, opened_at DESC);
  CREATE TABLE ui_state (
    user_id TEXT NOT NULL REFERENCES users(id), tab_key TEXT NOT NULL,
    wc_id TEXT NOT NULL REFERENCES project_copies(wc_id), value TEXT NOT NULL,
    PRIMARY KEY(user_id, tab_key, wc_id)
  ) STRICT;
  CREATE INDEX ui_state_by_copy ON ui_state(wc_id);
` } as const;
