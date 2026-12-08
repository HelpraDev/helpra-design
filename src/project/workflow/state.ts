import type { DatabaseSync } from 'node:sqlite';
import type { ArtboardApproval, ArtboardApprovalItem } from '../../contracts/artboard-approval.js';
import { DesignError } from '../../contracts/common.js';
import { workflowStatusSchema, type WorkflowStatus } from '../../contracts/workflow.js';
import { legacyApprovalStateSchema, type LegacyApprovalState } from '../approval-state.js';
import { countArtboardApprovals } from '../artboard-approvals.js';
import { hashBytes } from '../paths.js';
import { assignmentSchema, categories, workflowStateSchema, type Assignment, type WorkflowScope, type WorkflowState } from './records.js';
import { approvalVersion } from '../approval-version.js';

export function readLegacyBaseline(db: DatabaseSync, scope: WorkflowScope) {
  const row = db.prepare(`SELECT review_digest AS digest, legacy_state AS state FROM workflow_imports
    WHERE project_key = ? AND wc_id = ?`).get(scope.projectKey, scope.workingCopyId);
  return row && { digest: String(row.digest), state: legacyApprovalStateSchema.parse(JSON.parse(String(row.state))) };
}

export function readVersions(db: DatabaseSync, scope: WorkflowScope) {
  const row = db.prepare(`SELECT p.workflow_version AS workflowVersion, p.review_seq AS reviewSequence,
    p.visibility_version AS visibilityVersion FROM projects p JOIN project_copies c USING(project_key)
    WHERE p.project_key = ? AND c.wc_id = ?`).get(scope.projectKey, scope.workingCopyId);
  if (!row) throw new DesignError('missing_reference', 'Workflow project is unavailable.');
  return { workflowVersion: Number(row.workflowVersion), reviewSequence: Number(row.reviewSequence), visibilityVersion: Number(row.visibilityVersion) };
}

export function readStatuses(db: DatabaseSync, projectKey: string): WorkflowStatus[] {
  const rows = db.prepare(`SELECT status_id AS statusId, category, name, color, sort_key AS sortKey,
    is_default AS isDefault, archived_at AS archivedAt, version
    FROM workflow_statuses WHERE project_key = ? ORDER BY sort_key, status_id`).all(projectKey);
  return rows.map(row => workflowStatusSchema.parse({
    ...row, isDefault: row.isDefault === 1, archivedAt: row.archivedAt === null ? null : new Date(Number(row.archivedAt)).toISOString(),
  })).sort((left, right) => categories.indexOf(left.category) - categories.indexOf(right.category));
}

export function assignmentRows(db: DatabaseSync, scope: WorkflowScope, statusId?: string): Assignment[] {
  return db.prepare(`SELECT artboard_id AS artboardId, status_id AS statusId, note, attachment_ids AS attachmentIds,
    updated_by AS updatedById, updated_by_display AS updatedBy, updated_at AS updatedAt, seq AS sequence FROM artboard_states
    WHERE project_key = ? AND wc_id = ? ${statusId ? 'AND status_id = ?' : ''} ORDER BY rowid`)
    .all(scope.projectKey, scope.workingCopyId, ...(statusId ? [statusId] : []))
    .map(row => assignmentSchema.parse({ ...row, attachmentIds: row.attachmentIds === null ? null : JSON.parse(String(row.attachmentIds)) }));
}

export function putAssignment(db: DatabaseSync, scope: WorkflowScope, sequence: number, state: Assignment) {
  db.prepare(`INSERT INTO artboard_states (project_key, wc_id, artboard_id, status_id, explicit, note, attachment_ids,
    updated_by, updated_by_display, updated_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_key, wc_id, artboard_id) DO UPDATE SET status_id = excluded.status_id, explicit = excluded.explicit,
      note = excluded.note, attachment_ids = excluded.attachment_ids, updated_by = excluded.updated_by,
      updated_by_display = excluded.updated_by_display, updated_at = excluded.updated_at, seq = excluded.seq, version = version + 1`)
    .run(scope.projectKey, scope.workingCopyId, state.artboardId, state.statusId, Number(state.statusId !== null),
      state.note, state.attachmentIds === null ? null : JSON.stringify(state.attachmentIds),
      state.updatedById, state.updatedBy, state.updatedAt, sequence);
}

export function readWorkflowState(db: DatabaseSync, scope: WorkflowScope): WorkflowState | null {
  const baseline = readLegacyBaseline(db, scope);
  if (!baseline) return null;
  const versions = readVersions(db, scope);
  const reviewRevision = versions.reviewSequence === baseline.state.sequence ? baseline.digest
    : hashBytes(JSON.stringify([scope.projectKey, scope.workingCopyId, versions.reviewSequence]));
  return workflowStateSchema.parse({ ...versions, reviewRevision, statuses: readStatuses(db, scope.projectKey), assignments: assignmentRows(db, scope) });
}

export function requireWorkflowState(db: DatabaseSync, scope: WorkflowScope): WorkflowState {
  const state = readWorkflowState(db, scope);
  if (!state) throw new DesignError('review_unavailable', 'Workflow import is required.');
  return state;
}

export function statusById(statuses: ReadonlyMap<string, WorkflowStatus>, id: string | null): WorkflowStatus {
  const status = statuses.get(id ?? 'in_progress');
  if (!status) throw new DesignError('missing_reference', 'Workflow status is unavailable.');
  return status;
}

export function statusSnapshot(status: WorkflowStatus, explicit: boolean) {
  const { statusId, category, name, color } = status;
  return { statusId, category, name, color, explicit };
}

export function approvalProjection(state: WorkflowState): LegacyApprovalState {
  const statuses = new Map(state.statuses.map(status => [status.statusId, status]));
  const approvals = Object.fromEntries(state.assignments.map(row => [row.artboardId, projectApproval(row, statuses)]));
  const approvalVersions = Object.fromEntries(state.assignments.map(row => [row.artboardId, row.sequence ?? 0]));
  return { version: 1, sequence: state.reviewSequence, approvals, approvalVersions, receipts: {} };
}

export function projectApproval(row: Assignment | undefined, statuses: ReadonlyMap<string, WorkflowStatus>): ArtboardApproval | null {
  if (!row?.statusId || !row.updatedAt) return null;
  return { status: statusById(statuses, row.statusId).category, updatedAt: row.updatedAt,
    ...(row.updatedBy === null ? {} : { updatedBy: row.updatedBy }),
    ...(row.note === null ? {} : { note: row.note }),
    ...(row.attachmentIds === null ? {} : { attachmentIds: row.attachmentIds }) };
}

export function projectAssignments(items: ArtboardApprovalItem[], state: WorkflowState) {
  const assignments = new Map(state.assignments.map(row => [row.artboardId, row]));
  const statuses = new Map(state.statuses.map(status => [status.statusId, status]));
  const countsByStatus = Object.fromEntries(state.statuses.filter(status => !status.archivedAt).map(status => [status.statusId, 0]));
  const projected = items.map(item => {
    const row = assignments.get(item.artboardId);
    const explicitStatusId = row?.statusId ?? null;
    const status = statusById(statuses, explicitStatusId);
    const approval = projectApproval(row, statuses);
    countsByStatus[status.statusId] = (countsByStatus[status.statusId] ?? 0) + 1;
    const legacy: ArtboardApprovalItem = { ...item, approval, status: status.category, explicitStatus: approval?.status ?? null,
      comment: approval?.note ?? null, updatedAt: approval?.updatedAt ?? null, updatedBy: approval?.updatedBy ?? null,
      approvalVersion: approvalVersion(approval, row?.sequence) };
    return { legacy, v2: { ...legacy, statusId: status.statusId, explicitStatusId, statusDetails: statusSnapshot(status, explicitStatusId !== null),
      updatedById: row?.updatedById ?? null } };
  });
  const legacyItems = projected.map(item => item.legacy);
  return { legacyItems, items: projected.map(item => item.v2), countsByStatus, countsByCategory: countArtboardApprovals(legacyItems) };
}
