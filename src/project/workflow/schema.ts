import { workflowDefaults as defaults } from '../../contracts/workflow.js';

const defaultRows = Object.entries(defaults).map(([id, { name, color }]) => [id, name, color]);
const sqlDefaults = defaultRows.map(([id, name, color]) => `('${id}','${name}','${color}')`).join(',');
const categories = defaultRows.map(([id]) => `'${id}'`).join(',');

export const workflowTables = `
  CREATE TABLE workflow_statuses (
    project_key TEXT NOT NULL REFERENCES projects(project_key),
    status_id TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN (${categories})),
    name TEXT NOT NULL, name_key TEXT NOT NULL, color TEXT NOT NULL, sort_key INTEGER NOT NULL,
    is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)), archived_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    CHECK (is_default = 0 OR (status_id = category AND archived_at IS NULL)),
    PRIMARY KEY (project_key, status_id)
  ) STRICT;
  CREATE UNIQUE INDEX workflow_default_category ON workflow_statuses (project_key, category)
    WHERE is_default = 1 AND archived_at IS NULL;
  CREATE UNIQUE INDEX workflow_active_name ON workflow_statuses (project_key, category, name_key) WHERE archived_at IS NULL;
  CREATE INDEX workflow_status_order ON workflow_statuses (project_key, category, sort_key, status_id);
  WITH defaults(category, name, color) AS (VALUES ${sqlDefaults})
    INSERT INTO workflow_statuses(project_key,status_id,category,name,name_key,color,sort_key,is_default)
    SELECT projects.project_key,defaults.category,defaults.category,defaults.name,defaults.name,defaults.color,0,1 FROM projects CROSS JOIN defaults;
  CREATE TRIGGER workflow_seed_project AFTER INSERT ON projects BEGIN
    INSERT INTO workflow_statuses (project_key,status_id,category,name,name_key,color,sort_key,is_default) VALUES
      ${defaultRows.map(([id, name, color]) => `(NEW.project_key,'${id}','${id}','${name}','${name}', '${color}',0,1)`).join(',')};
  END;

  CREATE TABLE artboard_states (
    project_key TEXT NOT NULL, wc_id TEXT NOT NULL, artboard_id TEXT NOT NULL, status_id TEXT,
    explicit INTEGER NOT NULL CHECK (explicit IN (0, 1)),
    note TEXT, attachment_ids TEXT CHECK (json_valid(attachment_ids) AND json_type(attachment_ids) = 'array'),
    updated_by TEXT, updated_by_display TEXT, updated_at TEXT,
    seq INTEGER NOT NULL CHECK (seq >= 0), version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    CHECK ((status_id IS NOT NULL) = explicit),
    PRIMARY KEY (project_key, wc_id, artboard_id),
    FOREIGN KEY (project_key, wc_id) REFERENCES project_copies(project_key, wc_id),
    FOREIGN KEY (project_key, status_id) REFERENCES workflow_statuses(project_key, status_id)
  ) STRICT;
  CREATE INDEX artboard_states_status ON artboard_states (project_key, status_id, artboard_id);

  CREATE TABLE operation_receipts (
    project_key TEXT NOT NULL REFERENCES projects(project_key), principal_key TEXT NOT NULL, operation_id TEXT NOT NULL,
    operation TEXT NOT NULL, fingerprint TEXT NOT NULL, committed_seq INTEGER NOT NULL, response_json TEXT NOT NULL CHECK (json_valid(response_json)),
    PRIMARY KEY (project_key, principal_key, operation_id)
  ) STRICT;

  CREATE TABLE workflow_imports (
    project_key TEXT NOT NULL, wc_id TEXT NOT NULL, source_revision TEXT NOT NULL,
    review_digest TEXT NOT NULL, legacy_state TEXT NOT NULL CHECK (json_valid(legacy_state)), imported_at INTEGER NOT NULL,
    PRIMARY KEY (project_key, wc_id),
    FOREIGN KEY (project_key, wc_id) REFERENCES project_copies(project_key, wc_id)
  ) STRICT;

  CREATE TABLE trash_entries (
    id TEXT PRIMARY KEY, project_key TEXT NOT NULL, wc_id TEXT NOT NULL,
    entity_kind TEXT NOT NULL CHECK (entity_kind IN ('canvas', 'page', 'artboard')),
    entity_id TEXT NOT NULL, parent_id TEXT, parent_index INTEGER NOT NULL CHECK (parent_index >= 0),
    before_revision TEXT NOT NULL, preserved_descriptor_hash TEXT NOT NULL, descriptor_json TEXT NOT NULL CHECK (json_valid(descriptor_json)),
    cascade_id TEXT NOT NULL, deleted_event TEXT NOT NULL REFERENCES project_events(event_id),
    restored_event TEXT REFERENCES project_events(event_id), version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    FOREIGN KEY (project_key, wc_id) REFERENCES project_copies(project_key, wc_id)
  ) STRICT;
  CREATE UNIQUE INDEX trash_open_entity ON trash_entries(wc_id, entity_kind, entity_id) WHERE restored_event IS NULL;
  CREATE INDEX trash_parent ON trash_entries(project_key, wc_id, parent_id);
  CREATE INDEX trash_cascade ON trash_entries(project_key, wc_id, cascade_id);
  CREATE INDEX trash_deleted_event ON trash_entries(deleted_event);
  CREATE INDEX trash_restored_event ON trash_entries(restored_event);
`;
