import type { SyntheticEvent } from "react";
import { Badge, Button } from "@helpra/ui/primitives";
import type { ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import type { Artboard } from "../../contracts/project.js";
import { ApprovalStatusGlyph } from "./ApprovalStatusGlyph.js";
import { workflowColorStyle, workflowStatusName } from "../workflow/workflowPresentation.js";
import { useWorkflowText } from "../workflow/workflowCopy.js";
import type { InlineApproval } from "./useInlineApproval.js";
import { useWorkbenchLanguage, type Message } from "../workbenchI18n.js";

function stopCanvasInput(event: SyntheticEvent) {
  event.stopPropagation();
}

const STATUS_TITLE_KEY: Record<ArtboardApprovalStatus, Message> = {
  pending_approval: "statusPendingApproval",
  in_progress: "statusInProgress",
  needs_rework: "statusNeedsRework",
  approved: "statusApproved",
};

export function ArtboardApprovalChip({ artboard, labelScale, menu, disabled = false }: {
  artboard: Artboard;
  labelScale?: number;
  menu: InlineApproval;
  disabled?: boolean;
}) {
  const { t } = useWorkbenchLanguage();
  const text = useWorkflowText();
  const item = menu.controls.displayItems.get(artboard.id);
  const approval = item ? item.approval : artboard.approval;
  const details = item?.statusDetails?.explicit ? item.statusDetails : undefined;
  const status = approval?.status ?? null;
  const customName = details && workflowStatusName(details, text);
  const category = details && details.statusId !== details.category ? text(details.category) : undefined;
  const label = customName ?? (status === "pending_approval"
    ? t("forApproval")
    : status
      ? t(STATUS_TITLE_KEY[status])
      : t("statusLabel"));
  const title = customName ?? (status ? t(STATUS_TITLE_KEY[status]) : t("approvalStatusLabel"));
  const tooltip = category ? `${title} · ${category}` : title;
  const chip = {
    className: "artboard-approval-chip",
    "data-approval-status": status ?? undefined,
    "data-workflow-status": details?.statusId,
    "data-tooltip": approval?.note ? `${tooltip}: ${approval.note}` : tooltip,
    "aria-description": category,
  };
  const glyphSize = labelScale !== undefined ? Math.round(13 * labelScale) : "var(--artboard-glyph-size, var(--approval-glyph-size, 13px))";
  const content = <>
    <ApprovalStatusGlyph status={status} color={details?.color} size={glyphSize} />
    <span className="artboard-approval-label">{label}</span>
  </>;

  const opened = menu.anchor?.artboardId === artboard.id;
  const control = disabled || !menu.controls.canEdit
    ? (status || menu.controls.canEdit) && (
      <Badge size="sm" {...chip} role={status ? "status" : undefined} aria-label={status ? title : undefined}
        aria-hidden={!status || undefined}>
        {content}
      </Badge>
    )
    : <Button variant="ghost" size="sm"
        {...chip}
        type="button"
        aria-label={title}
        aria-haspopup="dialog"
        aria-controls={opened ? menu.id : undefined}
        aria-expanded={opened}
        onPointerDown={stopCanvasInput}
        onMouseDown={stopCanvasInput}
        onClick={(event) => {
          stopCanvasInput(event);
          menu.toggle(artboard.id, event.currentTarget);
        }}
      >{content}</Button>;
  return details ? <span className="artboard-workflow-color" style={workflowColorStyle(details.color)}>{control}</span> : control;
}
