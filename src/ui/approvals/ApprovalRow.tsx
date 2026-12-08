import { Checkbox, Button as UiButton, Selectable } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import { IconButton, Icon } from "../primitives.js";
import { useWorkflowText } from "../workflow/workflowCopy.js";
import { workflowStatusName, type ApprovalRowItem } from "../workflow/workflowPresentation.js";
import { ApprovalStatusGlyph } from "./ApprovalStatusGlyph.js";
import { approvalSubtitle, formatRelativeTime } from "./approvalUtils.js";

export function ApprovalRow({
  item,
  selected,
  canEdit,
  nowMs,
  onSelect,
  onQuickApprove,
  onQuickRework,
  reworkOpen,
  marked,
  onMark,
  markDisabled,
}: {
  item: ApprovalRowItem;
  selected: boolean;
  canEdit: boolean;
  nowMs: number;
  onSelect: (id: string) => void;
  onQuickApprove: (id: string) => void;
  onQuickRework: (id: string, anchor: HTMLButtonElement) => void;
  reworkOpen: boolean;
  marked?: boolean;
  onMark?: () => void;
  markDisabled?: boolean;
}) {
  const text = useWorkflowText();
  const status = item.statusDetails;
  const subtitle = approvalSubtitle(item);
  const relativeTime = formatRelativeTime(item.updatedAt, nowMs);
  return (
    <li>
      <Selectable as="div" variant="block" selected={selected} ariaMode="none"
        className="approval-row"
        data-approval-item={item.artboardId}
        aria-current={selected || undefined}
      >
        {onMark && <Checkbox  checked={marked} aria-label={item.title} disabled={markDisabled} onChange={onMark} />}
        <UiButton variant="ghost" size="sm"
          type="button"
          className="approval-row-main"
          aria-description={status && (status.explicit ? workflowStatusName(status, text) : text("unset"))}
          onClick={() => onSelect(item.artboardId)}
        >
          <ApprovalStatusGlyph status={item.status} color={item.statusDetails?.color} size={15} className="approval-row-glyph" />
          <span className="approval-row-body">
            <span className="approval-row-top">
              <span className="approval-row-title" data-tooltip={item.title}>{item.title}</span>
              {relativeTime && (
                <time className="approval-row-time" dateTime={item.updatedAt ?? undefined}>{relativeTime}</time>
              )}
            </span>
            <span className="approval-row-sub" data-tooltip={subtitle}>{subtitle}</span>
          </span>
        </UiButton>
        {canEdit && (
          <span className="approval-row-quick-actions">
            {item.status !== "approved" && (
              <IconButton size="sm"
                type="button"
                className="approval-quick-btn approve"
                data-testid={`approval-quick-approve-${item.artboardId}`}
                aria-label={localized("Быстро одобрить")}
                data-tooltip={localized("Одобрить")}
                onClick={(event) => {
                  event.stopPropagation();
                  onQuickApprove(item.artboardId);
                }} icon={<Icon name="check" size={13} />} />
            )}
            {item.status !== "needs_rework" && (
              <IconButton size="sm"
                type="button"
                className="approval-quick-btn rework"
                data-testid={`approval-quick-rework-${item.artboardId}`}
                aria-label={localized("Быстро вернуть на переделку")}
                aria-expanded={reworkOpen}
                data-tooltip={localized("На переделку")}
                onClick={(event) => {
                  event.stopPropagation();
                  onQuickRework(item.artboardId, event.currentTarget);
                }} icon={<Icon name="undo" size={13} />} />
            )}
          </span>
        )}
      </Selectable>
    </li>
  );
}
