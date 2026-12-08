import type { DatabaseSync } from 'node:sqlite';
import { revisionSchema } from '../../contracts/common.js';
import type { WorkflowScope } from './records.js';

export function workflowCheckpointRevisions(db: DatabaseSync, scope: WorkflowScope): string[] {
  const rows = db.prepare(`
    SELECT COALESCE((
      SELECT content_revision FROM project_events e
      WHERE e.project_key = a.project_key AND e.wc_id = a.wc_id AND e.entity_id = a.artboard_id
        AND e.entity_kind = 'artboard' AND e.action IN ('artboard_status_changed', 'approval_note_changed')
      ORDER BY e.seq DESC LIMIT 1
    ), (SELECT source_revision FROM workflow_imports i
        WHERE i.project_key = a.project_key AND i.wc_id = a.wc_id)) AS revision
    FROM artboard_states a WHERE a.project_key = ? AND a.wc_id = ? AND a.explicit = 1
    UNION
    SELECT before_revision FROM trash_entries WHERE project_key = ? AND wc_id = ? AND restored_event IS NULL
  `).all(scope.projectKey, scope.workingCopyId, scope.projectKey, scope.workingCopyId);
  return rows.flatMap(({ revision }) => revision === null ? [] : [revisionSchema.parse(revision)]);
}
