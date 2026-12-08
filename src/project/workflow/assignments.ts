import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { ArtboardApprovalItem } from '../../contracts/artboard-approval.js';
import { DesignError, idSchema } from '../../contracts/common.js';
import { workflowReviewSchema, workflowVersionSchema, type WorkflowStatus } from '../../contracts/workflow.js';
import { appendProjectEvent } from './events.js';
import type { Assignment } from './records.js';
import { approvalVersion, checkApprovalVersion, supersededApprovalDetails } from '../approval-version.js';
import { ownProperty } from '../../shared/own-property.js';
import { checkRevision, operationReceipt, recordReceipt, type MutationContext } from './receipts.js';
import { projectApproval, projectAssignments, putAssignment, readLegacyBaseline, requireWorkflowState, statusById, statusSnapshot } from './state.js';

export const assignmentResultSchema = z.strictObject({ review: workflowReviewSchema, changed: z.boolean() });
export interface AssignmentChange {
  artboardIds: string[];
  statusId: string | null;
  expectedRevision: string;
  expectedReviewRevision: string;
  expectedArtboardApprovalVersion?: string;
  expectedWorkflowVersion?: number;
  reviewOnly: boolean;
  note?: string | null;
  attachmentIds?: string[];
}

export function snapshotReview(items: ArtboardApprovalItem[], state: ReturnType<typeof requireWorkflowState>, contentRevision: string) {
  const { reviewRevision, reviewSequence, visibilityVersion, workflowVersion } = state;
  const { items: projected, countsByCategory, countsByStatus } = projectAssignments(items, state);
  return { contentRevision, reviewRevision, reviewSequence, visibilityVersion, workflowVersion, items: projected, countsByCategory, countsByStatus };
}

export function checkReviewRevision(current: string, expected?: string, absentOperationId?: string) {
  if (current !== expected) throw new DesignError(expected === undefined ? 'precondition_required' : 'review_conflict',
    'A current review revision is required.', { currentReviewRevision: current, ...supersededApprovalDetails(absentOperationId) });
}

export function checkWorkflowVersion(current: number, expected: number) {
  if (current !== expected) throw new DesignError('workflow_conflict', 'Project workflow changed.', { currentWorkflowVersion: current });
}

export type AssignmentTransition = { next: Assignment; previousStatus: WorkflowStatus; previousExplicit: boolean; nextStatus: WorkflowStatus; statusChanged: boolean };

export function commitAssignments(db: DatabaseSync, ctx: MutationContext, changes: AssignmentTransition[]) {
  if (!changes.length) return;
  const sequence = Number(db.prepare('UPDATE projects SET review_seq = review_seq + 1 WHERE project_key = ? RETURNING review_seq')
    .get(ctx.projectKey)?.review_seq);
  for (const { next, previousStatus, previousExplicit, nextStatus, statusChanged } of changes) {
    putAssignment(db, ctx, sequence, next);
    appendProjectEvent(db, ctx, ctx.actor, ctx.now, { entityId: next.artboardId, entityKind: 'artboard',
      action: statusChanged ? 'artboard_status_changed' : 'approval_note_changed', operationId: ctx.operationId,
      contentRevision: ctx.contentRevision, correlationId: ctx.operationId,
      from: statusSnapshot(previousStatus, previousExplicit), to: statusSnapshot(nextStatus, next.statusId !== null) });
  }
}

function nextAssignment(ctx: MutationContext, change: AssignmentChange, artboardId: string): Assignment {
  const { statusId, note, attachmentIds } = change;
  return { artboardId, statusId, note: statusId === null ? null : note?.trim() || null,
    attachmentIds: statusId === null || !attachmentIds?.length ? null : [...new Set(attachmentIds)],
    updatedById: ctx.actor.actorId, updatedBy: ctx.actor.actorDisplay, updatedAt: new Date(ctx.now).toISOString() };
}

function assignmentReceipt(db: DatabaseSync, ctx: MutationContext) {
  const prior = operationReceipt(db, ctx, assignmentResultSchema);
  if (prior) return prior;
  const imported = readLegacyBaseline(db, ctx);
  if (ownProperty(imported?.state.receipts, ctx.operationId)) {
    throw new DesignError('operation_conflict', 'The V1 approval receipt has no stored response and its operation ID is reserved.');
  }
}

function verifiedApproval(row: Assignment | undefined, statuses: ReadonlyMap<string, WorkflowStatus>, expected: string, operationId: string) {
  const approval = projectApproval(row, statuses);
  checkApprovalVersion(expected, approvalVersion(approval, row?.sequence), operationId);
  return approval;
}

export function approvalImagesToStage(db: DatabaseSync, ctx: MutationContext, artboardId: string, expected: string,
  attachmentIds: string[]) {
  if (assignmentReceipt(db, ctx)) return [];
  const state = requireWorkflowState(db, ctx);
  const row = state.assignments.find(item => item.artboardId === artboardId);
  const statuses = new Map(state.statuses.map(status => [status.statusId, status]));
  const approval = verifiedApproval(row, statuses, expected, ctx.operationId);
  const retained = new Set(approval?.attachmentIds);
  return attachmentIds.filter(id => !retained.has(id));
}

export function setAssignments(db: DatabaseSync, ctx: MutationContext, items: ArtboardApprovalItem[], change: AssignmentChange) {
  const ids = new Set(change.artboardIds);
  const visible = new Set(items.map(item => item.artboardId));
  if ([...ids].some(id => !visible.has(id))) throw new DesignError('missing_reference', 'Artboard target is unavailable.');
  const state = requireWorkflowState(db, ctx);
  const statuses = new Map(state.statuses.map(status => [status.statusId, status]));
  const status = statusById(statuses, change.statusId);
  const prior = assignmentReceipt(db, ctx);
  const requestedCategory = prior?.review.items[0]?.status ?? status.category;
  if (change.reviewOnly && !['needs_rework', 'approved'].includes(requestedCategory)) {
    throw new DesignError('forbidden', 'This credential can approve or request changes.');
  }
  if (prior) return { ...prior, changed: false };
  const current = new Map(state.assignments.map(row => [row.artboardId, row]));
  if (change.expectedArtboardApprovalVersion) {
    const [artboardId] = ids;
    if (!artboardId || ids.size !== 1) throw new DesignError('invalid_input', 'An approval version applies to one artboard.');
    verifiedApproval(current.get(artboardId), statuses, change.expectedArtboardApprovalVersion, ctx.operationId);
  }
  checkRevision(change.expectedRevision, ctx.contentRevision);
  checkReviewRevision(state.reviewRevision, change.expectedReviewRevision, ctx.operationId);
  if (change.expectedWorkflowVersion !== undefined) checkWorkflowVersion(state.workflowVersion, change.expectedWorkflowVersion);
  if (status.archivedAt) throw new DesignError('workflow_conflict', 'Choose an active workflow status.');
  if (change.statusId === null && (change.note?.trim() || change.attachmentIds?.length)) {
    throw new DesignError('invalid_input', 'Choose a status before adding a note or attachment.');
  }
  const changes: AssignmentTransition[] = [];
  for (const id of ids) {
    const previous = current.get(id);
    const next = nextAssignment(ctx, change, id);
    const previousId = previous?.statusId ?? null;
    const statusChanged = previousId !== next.statusId;
    if (!statusChanged && (previous?.note ?? null) === next.note &&
      JSON.stringify(previous?.attachmentIds ?? null) === JSON.stringify(next.attachmentIds)) continue;
    changes.push({ next, previousExplicit: previousId !== null, previousStatus: statusById(statuses, previousId), nextStatus: status, statusChanged });
  }
  commitAssignments(db, ctx, changes);
  const review = snapshotReview(items, requireWorkflowState(db, ctx), ctx.contentRevision);
  review.items = review.items.filter(item => ids.has(item.artboardId));
  return recordReceipt(db, ctx, { review, changed: changes.length > 0 });
}

export const autoResetSchema = z.strictObject({
  artboardIds: z.array(idSchema), visibilityVersion: workflowVersionSchema,
});

export function resetAssignments(db: DatabaseSync, ctx: MutationContext, request: z.infer<typeof autoResetSchema>) {
  if (!request.artboardIds.length) return;
  const state = requireWorkflowState(db, ctx);
  if (request.visibilityVersion !== state.visibilityVersion) throw new DesignError('visibility_conflict', 'Project visibility changed during the source edit.');
  const ids = new Set(request.artboardIds);
  const statuses = new Map(state.statuses.map(status => [status.statusId, status]));
  const nextStatus = statusById(statuses, 'in_progress');
  const current = new Map(state.assignments.map(row => [row.artboardId, row]));
  const changes = [...ids].flatMap((artboardId): AssignmentTransition[] => {
    const previous = current.get(artboardId);
    const previousStatus = statusById(statuses, previous?.statusId ?? null);
    if (previousStatus.category === 'in_progress') return [];
    const next: Assignment = {
      artboardId, statusId: nextStatus.statusId, note: previous?.note ?? null, attachmentIds: previous?.attachmentIds ?? null,
      updatedAt: new Date(ctx.now).toISOString(), updatedById: ctx.actor.actorId, updatedBy: ctx.actor.actorDisplay,
    };
    return [{ next, previousStatus, nextStatus, previousExplicit: Boolean(previous?.statusId), statusChanged: true }];
  });
  commitAssignments(db, ctx, changes);
}
