import type { ArtboardApproval } from '../contracts/artboard-approval.js';
import { DesignError } from '../contracts/common.js';
import { hashBytes } from './paths.js';

export function approvalVersion(approval?: ArtboardApproval | null, sequence = 0): string {
  // Include the per-artboard sequence so even identical notes written in the same millisecond have distinct versions.
  return hashBytes(JSON.stringify([sequence, approval?.status, approval?.updatedAt, approval?.updatedBy,
    approval?.note, approval?.attachmentIds]));
}

export function supersededApprovalDetails(operationId?: string) {
  return operationId === undefined ? undefined : { supersededApprovalOperationId: operationId };
}

export function checkApprovalVersion(expected: string, current: string, absentOperationId?: string) {
  if (expected !== current) throw new DesignError('review_conflict', 'This artboard approval changed while it was being edited.',
    supersededApprovalDetails(absentOperationId));
}
