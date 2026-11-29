import type { SyntheticEvent } from "react";
import type { ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import type { Artboard } from "../../contracts/project.js";
import { ApprovalStatusGlyph } from "./ApprovalStatusGlyph.js";
import { frameApproval } from "./approvalUtils.js";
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
  labelScale: number;
  menu: InlineApproval;
  disabled?: boolean;
}) {
  const { t } = useWorkbenchLanguage();
  const approval = frameApproval(artboard, menu.controls.optimisticApprovals);
  const status = approval?.status ?? null;
  const label = status === "pending_approval"
    ? t("forApproval")
    : status
      ? t(STATUS_TITLE_KEY[status])
      : t("statusLabel");
  const title = status ? t(STATUS_TITLE_KEY[status]) : t("approvalStatusLabel");
  const chip = {
    className: "artboard-approval-chip",
    "data-approval-status": status ?? undefined,
    "data-tooltip": approval?.note ? `${title}: ${approval.note}` : title,
  };
  const content = <>
    <ApprovalStatusGlyph status={status} size={Math.round(13 * labelScale)} />
    <span className="artboard-approval-label">{label}</span>
  </>;

  if (disabled || !menu.controls.canEdit) return status && <span {...chip} aria-label={title}>{content}</span>;
  const opened = menu.anchor?.artboardId === artboard.id;
  return <button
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
  >{content}</button>;
}
