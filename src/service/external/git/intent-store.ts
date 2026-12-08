import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { autoResetSchema, resetAssignments } from '../../../project/workflow/assignments.js';
import { workflowActorSchema } from '../../../project/workflow/records.js';
import { inTransaction } from '../auth-store.js';
import { syncBinding } from './binding-state.js';
import type { SyncAction } from './protocol.js';

const intentSelect = `SELECT id, project_key AS projectKey, wc_id AS workingCopyId, actor_id AS actorId,
  actor_name AS actorName, actor_kind AS actorKind, channel, op_id AS opId, request_hash AS requestHash, base_revision AS baseRevision,
  result_revision AS resultRevision, manifest_hash AS manifestHash, binding_version AS bindingVersion,
  incoming_oid AS incomingOid, initial_snapshot_revision AS initialSnapshotRevision, state, response_json AS response, created_at AS now,
  selects_design_system AS selectsDesignSystem FROM source_intents`;
const resetPlan = z.strictObject({ actor: workflowActorSchema, reset: autoResetSchema });

export function intentById(db: DatabaseSync, id: string) {
  return readIntentRow(db.prepare(intentSelect + ' WHERE id = ?').get(id));
}

export function readIntent(db: DatabaseSync, { projectKey, opId }: SyncAction<'readIntent'>) {
  return readIntentRow(db.prepare(intentSelect + ' WHERE project_key = ? AND op_id = ?').get(projectKey, opId));
}

function readIntentRow(row: Record<string, unknown> | undefined) {
  if (!row) return null;
  return { ...row, selectsDesignSystem: row.selectsDesignSystem === 1,
    response: typeof row.response === 'string' ? JSON.parse(row.response) as unknown : null };
}

export function prepareIntent(db: DatabaseSync, input: SyncAction<'prepareIntent'>) {
  return inTransaction(db, () => {
    const { id, projectKey, workingCopyId, actorId, actorName, actorKind, channel, opId, requestHash, baseRevision, incomingOid, initialSnapshotRevision, now } = input;
    const target = db.prepare(`SELECT 1 FROM project_copies c JOIN projects p USING (project_key)
      WHERE c.project_key = ? AND c.wc_id = ? AND c.retired_at IS NULL AND p.lifecycle = 'active'
      AND ((? IS NULL AND ? IS NOT NULL) OR EXISTS(SELECT 1 FROM users u WHERE u.id = ? AND u.state = 'active'))`)
      .get(projectKey, workingCopyId, actorId, incomingOid ?? null, actorId);
    if (!target || db.prepare(`SELECT 1 FROM source_intents WHERE project_key = ?
      AND state IN ('prepared', 'needs_reconciliation') LIMIT 1`).get(projectKey)) return null;
    const binding = syncBinding(db, projectKey);
    if (incomingOid && (!binding || db.prepare("SELECT 1 FROM git_jobs WHERE project_key = ? AND state <> 'synced'").get(projectKey))) return null;
    const saved = db.prepare(`
      INSERT INTO source_intents(id, project_key, wc_id, actor_id, actor_name, actor_kind, channel, op_id, request_hash,
        base_revision, binding_version, incoming_oid, initial_snapshot_revision, incoming_baseline, state, created_at, selects_design_system)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?)
      ON CONFLICT(project_key, op_id) DO UPDATE SET state = 'prepared', actor_name = excluded.actor_name, actor_kind = excluded.actor_kind, channel = excluded.channel,
        binding_version = excluded.binding_version, incoming_baseline = excluded.incoming_baseline,
        manifest_of_paths = NULL, manifest_hash = NULL, result_revision = NULL
      WHERE source_intents.state = 'aborted' AND source_intents.wc_id = excluded.wc_id
        AND source_intents.actor_id IS excluded.actor_id AND source_intents.request_hash = excluded.request_hash
        AND source_intents.base_revision = excluded.base_revision AND source_intents.incoming_oid IS excluded.incoming_oid
        AND source_intents.initial_snapshot_revision IS excluded.initial_snapshot_revision
    `).run(id, projectKey, workingCopyId, actorId, actorName, actorKind, channel, opId, requestHash, baseRevision, binding?.version ?? null,
      incomingOid ?? null, initialSnapshotRevision ?? null, input.incomingBaseline ? JSON.stringify(input.incomingBaseline) : null,
      now, Number(input.selectsDesignSystem === true));
    return saved.changes === 1 ? readIntent(db, { action: 'readIntent', projectKey, opId }) : null;
  });
}

export function sealIntent(db: DatabaseSync, { id, manifest, manifestHash, resultRevision }: SyncAction<'sealIntent'>): boolean {
  return db.prepare(`UPDATE source_intents SET manifest_of_paths = ?, manifest_hash = ?, result_revision = ?
    WHERE id = ? AND state = 'prepared' AND manifest_hash IS NULL`)
    .run(JSON.stringify(manifest), manifestHash, resultRevision, id).changes === 1;
}

export function finishIntent(db: DatabaseSync, { id, manifestHash, resultRevision, response, now, ownedDigest }: SyncAction<'finishIntent'>) {
  return inTransaction(db, () => {
    const intent = db.prepare(`SELECT project_key, sequence, binding_version, incoming_oid, initial_snapshot_revision, incoming_baseline,
      json_array_length(manifest_of_paths) AS changed, state, wc_id, base_revision, actor_id, actor_name, actor_kind, channel, op_id FROM source_intents
      WHERE id = ? AND manifest_hash = ? AND result_revision = ?`).get(id, manifestHash, resultRevision);
    if (!intent) return false;
    if (intent.state === 'applied') return true;
    if (intent.state !== 'prepared' || typeof intent.project_key !== 'string' || typeof intent.sequence !== 'number') return false;
    const binding = syncBinding(db, intent.project_key);
    if ((binding?.version ?? null) !== intent.binding_version) return false;
    if (typeof intent.incoming_oid === 'string' && binding) {
      db.prepare(`UPDATE git_bindings SET expected_remote_oid = ?, last_commit_oid = ?, synced_revision = ?,
        import_baseline = coalesce(?, import_baseline), synced_owned_digest = ?, sync_status = 'synced',
        last_error_code = NULL, last_checked_at = ?, last_synced_at = ?, error_streak = 0, next_retry_at = NULL
        WHERE project_key = ? AND version = ?`).run(intent.incoming_oid, intent.incoming_oid, resultRevision,
        intent.incoming_baseline ?? null, ownedDigest ?? null, now, now, binding.projectKey, binding.version);
    } else if (binding && typeof intent.changed === 'number' && intent.changed > 0) {
      db.prepare(`INSERT INTO git_jobs(intent_id, project_key, sequence, binding_version, state, priority, next_at)
        VALUES (?, ?, ?, ?, 'queued', ?, ?)`).run(id, binding.projectKey, intent.sequence, binding.version, intent.initial_snapshot_revision ? 0 : 1, now);
    }
    if (typeof intent.changed === 'number' && intent.changed > 0 && intent.base_revision !== resultRevision) {
      db.prepare(`INSERT INTO project_events (event_id, project_key, seq, entity_kind, entity_id, action, actor_id,
        actor_display, actor_kind, channel, at, operation_id, content_revision, correlation_id)
        SELECT ?, ?, coalesce(max(seq), 0) + 1, 'project', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM project_events WHERE project_key = ?`).run(id, intent.project_key, intent.wc_id ?? null,
        intent.incoming_oid ? 'git_sources_imported' : 'project_sources_saved', intent.actor_id ?? null, intent.actor_name ?? '',
        intent.actor_kind ?? '', intent.channel ?? '', now, intent.op_id ?? null, resultRevision, id, intent.project_key);
    }
    const review = db.prepare('SELECT payload FROM source_workflow_resets WHERE intent_id = ?').get(id);
    if (review && intent.base_revision !== resultRevision && typeof intent.wc_id === 'string' && typeof intent.op_id === 'string') {
      const { actor, reset } = resetPlan.parse(JSON.parse(String(review.payload)));
      resetAssignments(db, { projectKey: intent.project_key, workingCopyId: intent.wc_id, actor, contentRevision: resultRevision,
        operation: 'source_approval_reset', operationId: intent.op_id, fingerprint: manifestHash, now }, reset);
    }
    db.prepare('DELETE FROM source_workflow_resets WHERE intent_id = ?').run(id);
    db.prepare("UPDATE source_intents SET state = 'applied', response_json = ? WHERE id = ?").run(
      response === null ? null : JSON.stringify(response), id);
    return true;
  });
}

export function settleIntent(db: DatabaseSync, { id, state }: SyncAction<'settleIntent'>): boolean {
  return inTransaction(db, () => {
    const changed = db.prepare("UPDATE source_intents SET state = ? WHERE id = ? AND state = 'prepared'").run(state, id).changes === 1;
    if (changed && state === 'aborted') db.prepare('DELETE FROM source_workflow_resets WHERE intent_id = ?').run(id);
    return changed;
  });
}

export function preparedIntents(db: DatabaseSync, { after, incomingProjectKey }: SyncAction<'preparedIntents'>) {
  return db.prepare(`SELECT id, project_key AS projectKey, op_id AS opId, sequence FROM source_intents
    WHERE state = 'prepared' AND sequence > ? AND (? IS NULL OR project_key = ? AND incoming_oid IS NOT NULL)
    ORDER BY sequence LIMIT 100`).all(after, incomingProjectKey ?? null, incomingProjectKey ?? null);
}
