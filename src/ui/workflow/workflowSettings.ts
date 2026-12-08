import type { ManageWorkflowStatuses, WorkflowCatalog, WorkflowStatus } from "../../contracts/workflow.js";

export function reorderWithinCategory(statuses: readonly WorkflowStatus[], status: WorkflowStatus, direction: -1 | 1): string[] | undefined {
  const ids = statuses.filter(item => item.category === status.category && !item.archivedAt)
    .toSorted((a, b) => a.sortKey - b.sortKey).map(item => item.statusId);
  const index = ids.indexOf(status.statusId);
  const neighbor = ids[index + direction];
  if (index < 0 || neighbor === undefined) return;
  ids[index] = neighbor;
  ids[index + direction] = status.statusId;
  return ids;
}

export function archiveStatusCommand(workingCopyId: string, catalog: WorkflowCatalog, status: WorkflowStatus,
  operationId: string): ManageWorkflowStatuses {
  return {
    workingCopyId, operationId, expectedWorkflowVersion: catalog.workflowVersion, action: "archive",
    statusId: status.statusId, replacementStatusId: status.category, expectedReviewRevision: catalog.usage?.reviewRevision,
  };
}
