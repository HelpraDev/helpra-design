import { workflowTables } from '../../../project/workflow/schema.js';

export const externalWorkflowMigration = { version: 10, sql: `
  ALTER TABLE project_events ADD COLUMN wc_id TEXT;
  ALTER TABLE resource_grants ADD COLUMN visibility_version INTEGER;
  DELETE FROM resource_grants WHERE project_key IS NOT NULL;
  ${workflowTables}
  CREATE TABLE source_workflow_resets (
    intent_id TEXT PRIMARY KEY REFERENCES source_intents(id),
    payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
` } as const;
