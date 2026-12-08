import type { CSSProperties } from "react";
import type { ArtboardApprovalItem, ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import { workflowDefaults, type WorkflowCatalog, type WorkflowStatus, type WorkflowStatusSnapshot } from "../../contracts/workflow.js";
import type { SelectOption } from "../CustomSelect.js";
import type { WorkflowText } from "./workflowCopy.js";

type StatusChoice = Pick<WorkflowStatus, "category" | "statusId">;
export type ApprovalChoice = ArtboardApprovalStatus | StatusChoice | null;
export type ApprovalRowItem = ArtboardApprovalItem & { statusDetails?: WorkflowStatusSnapshot };

export function choiceStatusId(choice: ApprovalChoice): string | null {
  return typeof choice === "string" ? choice : choice?.statusId ?? null;
}

export function choiceCategory(choice: ApprovalChoice): ArtboardApprovalStatus | null {
  return typeof choice === "string" ? choice : choice?.category ?? null;
}

export function canAssignCategory(category: ArtboardApprovalStatus | null, canEditCanvas: boolean): boolean {
  return canEditCanvas || category === "approved" || category === "needs_rework";
}

export function workflowStatusName(status: Pick<WorkflowStatus, "statusId" | "category" | "name">, text: WorkflowText): string {
  return status.statusId === status.category && status.name === workflowDefaults[status.category].name
    ? text(status.category)
    : status.name;
}

const colorTokens: Record<string, string> = {
  muted: "var(--text-muted)", amber: "var(--amber)", red: "var(--red)", green: "var(--editor-success)",
  copper: "var(--text-copper)", blue: "var(--note-label-blue-dot)", purple: "var(--note-label-violet-dot)",
};

export function workflowColorStyle(color: string): CSSProperties {
  return { "--workflow-color": Object.hasOwn(colorTokens, color) ? colorTokens[color] : color } as CSSProperties;
}

export function activeStatuses(catalog: WorkflowCatalog): WorkflowStatus[] {
  return catalog.statuses.filter(status => !status.archivedAt).toSorted((a, b) =>
    catalog.categories.indexOf(a.category) - catalog.categories.indexOf(b.category) || a.sortKey - b.sortKey);
}

export function statusOptions(statuses: readonly WorkflowStatus[], text: WorkflowText): SelectOption[] {
  return statuses.map(status => ({ value: status.statusId, label: workflowStatusName(status, text), description: text(status.category) }));
}

export function groupApprovalItems(items: ApprovalRowItem[], statuses: readonly WorkflowStatus[]) {
  const byStatus = new Map<string, ApprovalRowItem[]>();
  for (const item of items) {
    const key = item.statusDetails?.statusId ?? item.status;
    const group = byStatus.get(key) ?? [];
    group.push(item);
    byStatus.set(key, group);
  }
  const ordered = statuses.flatMap(status => {
    const list = byStatus.get(status.statusId);
    if (!list) return [];
    byStatus.delete(status.statusId);
    return [{ status, items: list }];
  });
  return [...ordered, ...Array.from(byStatus.values(), list => ({ status: undefined, items: list }))];
}
