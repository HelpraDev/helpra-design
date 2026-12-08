import { Icon } from "../primitives.js";
import { ActionMenu, type ActionMenuItem, type ActionMenuSection, Button as UiButton } from "@helpra/ui/primitives";
import { useCanvasSurface } from "../external/canvas-surface.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { useWorkflowText } from "../workflow/workflowCopy.js";
import { statusOptions } from "../workflow/workflowPresentation.js";
import type { WorkflowStatus } from "../../contracts/workflow.js";
import type { ReviewPanelView } from "./reviewPanelView.js";

export function ReviewMenu({ view, canReadTrash, onView, onSettings, onBatch, inBatch, statuses, filter, onFilter }: {
  view: ReviewPanelView;
  canReadTrash: boolean;
  onView(view: ReviewPanelView): void;
  onSettings?: () => void;
  onBatch?: () => void;
  inBatch: boolean;
  statuses?: readonly WorkflowStatus[];
  filter: string;
  onFilter(id: string): void;
}) {
  const { t } = useWorkbenchLanguage();
  const text = useWorkflowText();
  const { portal } = useCanvasSurface();
  const actions: ActionMenuItem[] = [];
  if (view !== "review") actions.push({ id: "review", label: text("review"), onSelect: () => onView("review") });
  if (view !== "history") actions.push({ id: "history", label: text("history"), onSelect: () => onView("history") });
  if (canReadTrash && view !== "trash") actions.push({ id: "trash", label: text("trash"), onSelect: () => onView("trash") });
  if (onSettings) actions.push({ id: "settings", label: text("settings"), onSelect: onSettings });
  if (onBatch) actions.push({ id: "batch", label: text("selectArtboards"), checked: inBatch, onSelect: onBatch });
  const sections: ActionMenuSection[] = [{ id: "actions", items: actions }];
  if (view === "review" && statuses) {
    sections.push({
      id: "statuses",
      label: text("statusFilter"),
      items: [{ value: "", label: text("allStatuses") }, ...statusOptions(statuses, text)].map(option => ({
        id: option.value || "all",
        label: option.label,
        checked: filter === option.value,
        onSelect: () => onFilter(option.value),
      })),
    });
  }
  return <ActionMenu sections={sections} portalContainer={portal} triggerAppearance="plain" popupClassName="approvals-review-menu"
    triggerLabel={t("reviewActions")} renderTrigger={({ title: _title, style: _style, ...buttonProps }) => <UiButton variant="ghost" size="sm" {...buttonProps}
      className="approvals-icon-btn approvals-more-btn" data-tooltip={t("reviewActions")}><Icon name="more" /></UiButton>} />;
}
