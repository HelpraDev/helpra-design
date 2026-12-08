import type { DatabaseSync } from 'node:sqlite';
import type { ArtboardApproval } from '../../contracts/artboard-approval.js';
import type { ProjectTopology } from '../../contracts/project.js';
import { type LegacyApprovalState, approvalRevision } from '../approval-state.js';
import { appendProjectEvent } from './events.js';
import { importPortableStatuses, type PortableWorkflow } from './portable.js';
import type { WorkflowScope } from './records.js';
import { putAssignment, readLegacyBaseline, requireWorkflowState } from './state.js';

interface ImportPayload {
  state: LegacyApprovalState;
  approvals: Record<string, ArtboardApproval | null>;
  contentRevision: string;
  reviewDigest: string;
  portable?: PortableWorkflow;
}

export function importPayload(state: LegacyApprovalState, topology: ProjectTopology, contentRevision: string, portable?: PortableWorkflow): ImportPayload {
  const approvals: Record<string, ArtboardApproval | null> = { ...state.approvals };
  for (const { value } of topology.artboards) {
    if (!Object.hasOwn(approvals, value.id) && value.approval) Object.defineProperty(approvals, value.id, { value: value.approval, enumerable: true });
  }
  const reviewDigest = approvalRevision(state, topology);
  // An older editor can update the v1 JSON after the archive has been restored.
  const matched = portable?.contentRevision === contentRevision && portable.reviewDigest === reviewDigest ? portable : undefined;
  return { state, approvals, contentRevision, reviewDigest, portable: matched };
}

export function importLegacyWorkflow(db: DatabaseSync, scope: WorkflowScope, value: ImportPayload, now: number) {
  if (!readLegacyBaseline(db, scope)) {
    const { state, approvals, contentRevision, reviewDigest, portable } = value;
    if (portable) importPortableStatuses(db, scope.projectKey, portable, approvals);
    db.prepare(`INSERT INTO workflow_imports (project_key, wc_id, source_revision, review_digest, legacy_state, imported_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(scope.projectKey, scope.workingCopyId, contentRevision, reviewDigest, JSON.stringify(state), now);
    for (const [artboardId, approval] of Object.entries(approvals)) {
      const statusId = portable && Object.hasOwn(portable.assignments, artboardId) ? portable.assignments[artboardId] : approval?.status;
      putAssignment(db, scope, state.sequence, { artboardId, statusId: statusId ?? null, note: approval?.note ?? null,
        attachmentIds: approval?.attachmentIds ?? null, updatedById: null, updatedBy: approval?.updatedBy ?? null, updatedAt: approval?.updatedAt ?? null });
    }
    db.prepare('UPDATE projects SET review_seq = max(review_seq, ?) WHERE project_key = ?').run(state.sequence, scope.projectKey);
    appendProjectEvent(db, scope, { actorId: null, actorDisplay: 'Legacy workflow', actorKind: 'legacy', channel: 'legacy', credentialId: null }, now,
      { entityId: scope.workingCopyId, entityKind: 'project', action: 'imported_baseline', operationId: null, contentRevision,
        to: { importedSequence: state.sequence, assignments: Object.keys(approvals).length, sourceDigest: contentRevision, reviewDigest } });
  }
  return requireWorkflowState(db, scope);
}
