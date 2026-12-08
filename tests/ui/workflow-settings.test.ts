import { describe, expect, test } from 'vitest';
import { manageWorkflowStatusesSchema, type WorkflowCatalog, type WorkflowStatus } from '../../src/contracts/workflow.js';
import { activeStatuses, canAssignCategory, workflowStatusName } from '../../src/ui/workflow/workflowPresentation.js';
import { archiveStatusCommand, reorderWithinCategory } from '../../src/ui/workflow/workflowSettings.js';

const base: WorkflowStatus = {
  statusId: 'pending_approval', category: 'pending_approval', name: 'На одобрении', color: 'amber',
  sortKey: 0, isDefault: true, archivedAt: null, version: 1,
};
const custom: WorkflowStatus = { ...base, statusId: 'copy-review', name: 'Copy review', sortKey: 2, isDefault: false };
const archived: WorkflowStatus = { ...custom, statusId: 'archive', archivedAt: '2026-11-01T12:00:00Z', sortKey: 1 };
const approved: WorkflowStatus = { ...base, statusId: 'approved', name: 'Одобрено', category: 'approved' };
const revision = 'sha256:' + 'a'.repeat(64);
const catalog: WorkflowCatalog = {
  statuses: [archived, approved, custom, base], categories: ['in_progress', 'pending_approval', 'needs_rework', 'approved'],
  workflowVersion: 4, usage: { countsByStatus: { 'copy-review': 3 }, reviewRevision: revision },
};

describe('workflow settings presentation', () => {
  test('reorders all active statuses of one category and preserves category defaults', () => {
    expect(activeStatuses(catalog)).toEqual([base, custom, approved]);
    expect(reorderWithinCategory(catalog.statuses, custom, -1)).toEqual([custom.statusId, base.statusId]);
    expect(reorderWithinCategory(catalog.statuses, base, -1)).toBeUndefined();
    expect(reorderWithinCategory(catalog.statuses, custom, 1)).toBeUndefined();
    expect(reorderWithinCategory(catalog.statuses, archived, 1)).toBeUndefined();
  });

  test('pins the workflow and review versions when replacing an archived status with its category default', () => {
    const request = archiveStatusCommand('copy', catalog, custom, 'archive-before-concurrent-edit');
    expect(manageWorkflowStatusesSchema.parse(request)).toEqual({
      workingCopyId: 'copy', action: 'archive', statusId: custom.statusId, replacementStatusId: 'pending_approval',
      expectedWorkflowVersion: 4, expectedReviewRevision: revision, operationId: 'archive-before-concurrent-edit',
    });
  });

  test('localizes untouched built-in labels and preserves edits and custom labels', () => {
    const text = () => 'In review';
    expect(workflowStatusName(base, text)).toBe('In review');
    expect(workflowStatusName({ ...base, name: 'Review queue' }, text)).toBe('Review queue');
    expect(workflowStatusName(custom, text)).toBe('Copy review');
    expect(canAssignCategory(custom.category, false)).toBe(false);
    expect(canAssignCategory(approved.category, false)).toBe(true);
    expect(canAssignCategory(null, false)).toBe(false);
  });
});
