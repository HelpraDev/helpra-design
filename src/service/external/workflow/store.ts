import type { DatabaseSync } from 'node:sqlite';
import { DesignError, revisionSchema } from '../../../contracts/common.js';
import { approvalImagesToStage, assignmentResultSchema, setAssignments } from '../../../project/workflow/assignments.js';
import { readProjectEvents } from '../../../project/workflow/events.js';
import { importLegacyWorkflow } from '../../../project/workflow/import-v1.js';
import { workflowCheckpointRevisions } from '../../../project/workflow/history-references.js';
import { readWorkflowState } from '../../../project/workflow/state.js';
import { operationReceipt } from '../../../project/workflow/receipts.js';
import { changeWorkflowStatus } from '../../../project/workflow/statuses.js';
import { deleteEntities, describeOpenTrash, openTrash, restoreEntities, trashMutationSchema } from '../../../project/workflow/trash.js';
import { inTransaction } from '../auth-store.js';
import { workflowFailureSchema, type WorkflowCommand } from './protocol.js';

export function workflowStore(db: DatabaseSync, input: WorkflowCommand): unknown {
  try { return { value: execute(db, input) }; }
  catch (error) {
    if (!(error instanceof DesignError)) throw error;
    return { problem: workflowFailureSchema.parse({ code: error.code, message: error.message, details: error.details }) };
  }
}

function execute(db: DatabaseSync, input: WorkflowCommand) {
  switch (input.action) {
    case 'visibility': {
      const target = db.prepare(`SELECT p.project_key AS projectKey, p.visibility_version AS visibilityVersion
        FROM projects p JOIN project_copies c USING(project_key) WHERE c.wc_id = ? AND c.retired_at IS NULL`)
        .get(input.workingCopyId);
      if (!target || typeof target.projectKey !== 'string') return null;
      const scope = { projectKey: target.projectKey, workingCopyId: input.workingCopyId };
      return { ...scope, visibilityVersion: target.visibilityVersion,
        hidden: db.prepare(`SELECT entity_kind AS entityKind, entity_id AS entityId FROM trash_entries
          WHERE wc_id = ? AND restored_event IS NULL`).all(input.workingCopyId) };
    }
    case 'read': return readWorkflowState(db, input);
    case 'checkpointRevisions': {
      const revisions = new Set(workflowCheckpointRevisions(db, input));
      const intents = db.prepare(`
        SELECT base_revision, result_revision, initial_snapshot_revision
        FROM source_intents WHERE project_key = ? AND wc_id = ?
        AND (state IN ('prepared', 'needs_reconciliation') OR response_json IS NULL AND state = 'applied')
      `).all(input.projectKey, input.workingCopyId);
      const binding = db.prepare('SELECT synced_revision FROM git_bindings WHERE project_key = ?').get(input.projectKey);
      for (const row of [...intents, binding]) {
        if (row) for (const value of Object.values(row)) {
          const parsed = revisionSchema.safeParse(value);
          if (parsed.success) revisions.add(parsed.data);
        }
      }
      return [...revisions];
    }
    case 'importV1': return inTransaction(db, () => importLegacyWorkflow(db, input, input.value, input.now));
    case 'assign': return inTransaction(db, () => setAssignments(db, input, input.items, input.input));
    case 'manage': return inTransaction(db, () => changeWorkflowStatus(db, input, input.input, input.canMoveCategory));
    case 'approvalReceipt': return operationReceipt(db, input, assignmentResultSchema) ?? null;
    case 'approvalImagesToStage': return inTransaction(db, () =>
      approvalImagesToStage(db, input, input.artboardId, input.approvalVersion, input.attachmentIds));
    case 'events': return readProjectEvents(db, input, input.filter, input.limit, input.watermark, input.after);
    case 'trash': return input.includeDetails ? describeOpenTrash(db, input) : openTrash(db, input);
    case 'sourceDeletionReceipt': return operationReceipt(db, input, trashMutationSchema, { ignoreConflict: true }) ?? null;
    case 'delete': return inTransaction(db, () => deleteEntities(db, input, input));
    case 'restore': return inTransaction(db, () => restoreEntities(db, input, input));
    case 'prepareReset':
      db.prepare(`INSERT INTO source_workflow_resets (intent_id, payload) VALUES (?, ?)
        ON CONFLICT(intent_id) DO UPDATE SET payload = excluded.payload`)
        .run(input.intentId, JSON.stringify({ actor: input.actor, reset: input.reset }));
      return null;
  }
}
