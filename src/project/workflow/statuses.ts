import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DesignError } from '../../contracts/common.js';
import { workflowCatalogSchema, type ManageWorkflowStatuses, type WorkflowStatus } from '../../contracts/workflow.js';
import { checkReviewRevision, checkWorkflowVersion, commitAssignments } from './assignments.js';
import { appendProjectEvent } from './events.js';
import { normalizeWorkflowName } from './portable.js';
import { categories } from './records.js';
import { operationReceipt, recordReceipt, type MutationContext } from './receipts.js';
import { assignmentRows, requireWorkflowState, statusById, statusSnapshot } from './state.js';

export function workflowCatalog({ workflowVersion, statuses, assignments, reviewRevision }: ReturnType<typeof requireWorkflowState>,
  includeUsage = false) {
  const catalog = { workflowVersion, categories: [...categories], statuses };
  if (!includeUsage) return catalog;
  const counts = new Map<string, number>();
  for (const { statusId } of assignments) {
    if (statusId !== null) counts.set(statusId, (counts.get(statusId) ?? 0) + 1);
  }
  return { ...catalog, usage: { reviewRevision, countsByStatus: Object.fromEntries(counts) } };
}

const active = (status: WorkflowStatus) => {
  if (status.archivedAt) throw new DesignError('workflow_conflict', 'Workflow status is archived.');
  return status;
};

function checkName(statuses: WorkflowStatus[], name: string, category: WorkflowStatus['category'], except?: string) {
  const key = normalizeWorkflowName(name);
  if (statuses.some(status => !status.archivedAt && status.category === category && status.statusId !== except && normalizeWorkflowName(status.name) === key)) {
    throw new DesignError('workflow_conflict', 'An active status in this category already has that name.');
  }
  return key;
}

function appendPosition(statuses: WorkflowStatus[], category: WorkflowStatus['category']) {
  return Math.max(-1, ...statuses.filter(status => status.category === category && !status.archivedAt).map(status => status.sortKey)) + 1;
}

function configure(db: DatabaseSync, ctx: MutationContext, input: ManageWorkflowStatuses,
  state: ReturnType<typeof requireWorkflowState>, canMoveCategory: boolean) {
  const { statuses } = state, { projectKey, operationId, contentRevision } = ctx;
  const add = (event: Parameters<typeof appendProjectEvent>[4]) => appendProjectEvent(db, ctx, ctx.actor, ctx.now, event);
  const metadata = { operationId, contentRevision, correlationId: operationId, entityKind: 'workflow_status' } as const;
  if (input.action === 'create') {
    const { name, color, category } = input;
    const key = checkName(statuses, name, category);
    if (statuses.filter(status => !status.archivedAt && status.category === category).length >= 200) {
      throw new DesignError('resource_limit', 'This workflow category is full.');
    }
    const status = { statusId: randomUUID(), category, name, color, sortKey: appendPosition(statuses, category), isDefault: false, archivedAt: null, version: 1 };
    db.prepare(`INSERT INTO workflow_statuses (project_key, status_id, category, name, name_key, color, sort_key, is_default)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)`).run(projectKey, status.statusId, category, name, key, color, status.sortKey);
    add({ ...metadata, action: 'workflow_status_created', entityId: status.statusId, to: statusSnapshot(status, true) });
    return true;
  }
  if (input.action === 'reorder') {
    const order = statuses.filter(status => !status.archivedAt && status.category === input.category);
    const before = order.map(status => status.statusId);
    const requested = new Set(input.statusIds);
    if (requested.size !== order.length || input.statusIds.length !== order.length || before.some(id => !requested.has(id))) {
      throw new DesignError('workflow_conflict', 'Submit the full order of active statuses in the category.');
    }
    if (before.every((id, index) => id === input.statusIds[index])) return false;
    const update = db.prepare('UPDATE workflow_statuses SET sort_key = ?, version = version + 1 WHERE project_key = ? AND status_id = ? AND sort_key <> ?');
    input.statusIds.forEach((id, index) => update.run(index, projectKey, id, index));
    add({ ...metadata, action: 'workflow_statuses_reordered', entityId: input.category,
      from: { statusIds: before }, to: { statusIds: input.statusIds } });
    return true;
  }

  const byId = new Map(statuses.map(status => [status.statusId, status]));
  const previous = active(statusById(byId, input.statusId));
  const from = statusSnapshot(previous, true);
  const assigned = assignmentRows(db, ctx, previous.statusId);
  if (input.action === 'archive') {
    if (previous.isDefault) throw new DesignError('workflow_conflict', 'The category default must remain active.');
    if (assigned.length && !input.replacementStatusId) throw new DesignError('workflow_conflict', 'Choose a replacement status in the same category.',
      { affectedCount: assigned.length, defaultStatusId: previous.category });
    if (assigned.length) checkReviewRevision(state.reviewRevision, input.expectedReviewRevision);
    const replacement = active(statusById(byId, input.replacementStatusId ?? previous.category));
    if (replacement.category !== previous.category || replacement.statusId === previous.statusId) {
      throw new DesignError('workflow_conflict', 'Choose another active status in the same category.');
    }
    applyStatusChange(db, ctx, previous, replacement, assigned);
    db.prepare('UPDATE workflow_statuses SET archived_at = ?, version = version + 1 WHERE project_key = ? AND status_id = ?')
      .run(ctx.now, projectKey, previous.statusId);
    add({ ...metadata, action: 'workflow_status_archived', entityId: previous.statusId, from, to: statusSnapshot(replacement, true) });
    return true;
  }

  const { category = previous.category, name = previous.name, color = previous.color } = input;
  const moved = category !== previous.category;
  if (moved && !canMoveCategory) throw new DesignError('forbidden', 'Changing a status category requires approvals.set_status.');
  if (!moved && name === previous.name && color === previous.color) return false;
  if (moved && previous.isDefault) throw new DesignError('workflow_conflict', 'The category default must stay in its category.');
  if (moved && statuses.filter(status => !status.archivedAt && status.category === category).length >= 200) {
    throw new DesignError('resource_limit', 'The destination workflow category is full.');
  }
  if (moved && assigned.length) {
    checkReviewRevision(state.reviewRevision, input.expectedReviewRevision);
    if (input.expectedAffectedCount !== assigned.length) throw new DesignError('workflow_conflict', 'Confirm the number of affected artboards.',
      { affectedCount: assigned.length });
  }
  const key = checkName(statuses, name, category, previous.statusId);
  const sortKey = moved ? appendPosition(statuses, category) : previous.sortKey;
  const next = { ...previous, name, color, category, sortKey };
  db.prepare(`UPDATE workflow_statuses SET name = ?, name_key = ?, color = ?, category = ?, sort_key = ?, version = version + 1
    WHERE project_key = ? AND status_id = ?`).run(name, key, color, category, sortKey, projectKey, previous.statusId);
  if (moved) applyStatusChange(db, ctx, previous, next, assigned);
  add({ ...metadata, action: 'workflow_status_updated', entityId: previous.statusId, from, to: statusSnapshot(next, true) });
  return true;
}

function applyStatusChange(db: DatabaseSync, ctx: MutationContext, previous: WorkflowStatus, next: WorkflowStatus,
  assigned: ReturnType<typeof assignmentRows>) {
  commitAssignments(db, ctx, assigned.map(row => ({ previousExplicit: true, previousStatus: previous, nextStatus: next, statusChanged: true,
    next: { ...row, statusId: next.statusId, updatedById: ctx.actor.actorId, updatedBy: ctx.actor.actorDisplay, updatedAt: new Date(ctx.now).toISOString() } })));
}

export function changeWorkflowStatus(db: DatabaseSync, ctx: MutationContext, input: ManageWorkflowStatuses, canMoveCategory: boolean) {
  const prior = operationReceipt(db, ctx, workflowCatalogSchema);
  if (prior) return { catalog: prior, changed: false };
  const state = requireWorkflowState(db, ctx);
  checkWorkflowVersion(state.workflowVersion, input.expectedWorkflowVersion);
  const changed = configure(db, ctx, input, state, canMoveCategory);
  if (changed) db.prepare('UPDATE projects SET workflow_version = workflow_version + 1 WHERE project_key = ?').run(ctx.projectKey);
  return { catalog: recordReceipt(db, ctx, workflowCatalog(requireWorkflowState(db, ctx))), changed };
}
