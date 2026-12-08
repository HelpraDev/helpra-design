import type { ProjectEvent, ProjectEventsInput } from "../../contracts/project-events.js";
import type { Topology } from "../models.js";
import type { WorkflowText } from "./workflowCopy.js";

export const eventFilters = {
  statusEvents: ["artboard_status_changed", "approval_note_changed"],
  lifecycleEvents: ["entity_deleted", "entity_restored"],
  configEvents: ["workflow_status_created", "workflow_status_updated", "workflow_status_archived", "workflow_statuses_reordered", "imported_baseline"],
  sourceEvents: ["project_sources_saved", "git_sources_imported"],
} as const satisfies Record<string, readonly ProjectEvent["action"][]>;
export type EventFilter = "" | keyof typeof eventFilters;
export type ObjectFilter = "" | "selected" | "artboard" | "page" | "canvas";

export function historyFilters(eventFilter: EventFilter, object: ObjectFilter, selectedId: string):
  Pick<ProjectEventsInput, "actions" | "entityKind" | "entityId"> {
  const actions = eventFilter ? [...eventFilters[eventFilter]] : undefined;
  if (object === "selected" && selectedId) return { actions, entityKind: "artboard", entityId: selectedId };
  return { actions, entityKind: object && object !== "selected" ? object : undefined };
}

export function entityNames(topology: Topology): Map<string, string> {
  return new Map([...topology.canvases, ...topology.pages, ...topology.artboards].map(({ value }) => [value.id, value.name]));
}

export function originalLocation(event: ProjectEvent): { parentId: string | null; parentIndex: number } | undefined {
  const snapshot = event.action === "entity_deleted" ? event.from : event.to;
  return snapshot && "parentId" in snapshot ? snapshot : undefined;
}

export function historyObjectName(event: ProjectEvent, names: ReadonlyMap<string, string>, projectName: string, text: WorkflowText): string {
  if (event.entityKind === "project") return projectName;
  if (event.entityKind === "workflow_status" && event.action === "workflow_statuses_reordered") {
    const category = event.entityId;
    if (category === "in_progress" || category === "pending_approval" || category === "needs_rework" || category === "approved") return text(category);
  }
  return event.displayName ?? names.get(event.entityId) ??
    [text(event.entityKind), event.entityKind !== "workflow_status" ? event.entityId : ""].filter(Boolean).join(" · ");
}
