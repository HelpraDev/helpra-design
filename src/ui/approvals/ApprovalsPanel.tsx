import { localized } from "../localizedCopy.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ArtboardApprovalItem, ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import type { DesignClient } from "../api.js";
import { Icon } from "../primitives.js";
import { ApprovalActions, type SetApprovalStatus } from "./ApprovalActions.js";
import { QuickReworkPopover } from "./QuickReworkPopover.js";
import { ApprovalStatusGlyph } from "./ApprovalStatusGlyph.js";
import {
  APPROVAL_SECTION_TITLES,
  approvalSubtitle,
  formatRelativeTime,
  type ApprovalSections,
} from "./approvalUtils.js";

interface Props {
  client?: DesignClient;
  workingCopyId?: string;
  sections: ApprovalSections;
  selectedId: string;
  canEdit: boolean;
  busy: boolean;
  error: string;
  onFocusArtboard: (artboardId: string) => void;
  onSetStatus: SetApprovalStatus;
  onClose: () => void;
}

const EMPTY_SECTION_LABELS: Record<ArtboardApprovalStatus, string> = {
  get pending_approval() { return localized("Все макеты просмотрены"); },
  get in_progress() { return localized("Нет макетов в работе"); },
  get needs_rework() { return localized("Нет макетов на переделку"); },
  get approved() { return localized("Пока нет одобренных макетов"); },
};

function ApprovalRow({
  item,
  selected,
  canEdit,
  nowMs,
  onSelect,
  onQuickApprove,
  onQuickRework,
  reworkOpen,
}: {
  item: ArtboardApprovalItem;
  selected: boolean;
  canEdit: boolean;
  nowMs: number;
  onSelect: (id: string) => void;
  onQuickApprove: (id: string) => void;
  onQuickRework: (id: string, anchor: HTMLButtonElement) => void;
  reworkOpen: boolean;
}) {
  const subtitle = approvalSubtitle(item);
  const relativeTime = formatRelativeTime(item.updatedAt, nowMs);
  return (
    <li>
      <div
        className="approval-row"
        data-approval-item={item.artboardId}
        aria-current={selected || undefined}
      >
        <button
          type="button"
          className="approval-row-main"
          onClick={() => onSelect(item.artboardId)}
        >
          <ApprovalStatusGlyph status={item.status} size={15} className="approval-row-glyph" />
          <span className="approval-row-body">
            <span className="approval-row-top">
              <span className="approval-row-title" data-tooltip={item.title}>{item.title}</span>
              {relativeTime && (
                <time className="approval-row-time" dateTime={item.updatedAt ?? undefined}>{relativeTime}</time>
              )}
            </span>
            <span className="approval-row-sub" data-tooltip={subtitle}>{subtitle}</span>
          </span>
        </button>
        {canEdit && (
          <span className="approval-row-quick-actions">
            {item.status !== "approved" && (
              <button
                type="button"
                className="approval-quick-btn approve"
                data-testid={`approval-quick-approve-${item.artboardId}`}
                aria-label={localized("Быстро одобрить")}
                data-tooltip={localized("Одобрить")}
                onClick={(event) => {
                  event.stopPropagation();
                  onQuickApprove(item.artboardId);
                }}
              >
                <Icon name="check" size={13} />
              </button>
            )}
            {item.status !== "needs_rework" && (
              <button
                type="button"
                className="approval-quick-btn rework"
                data-testid={`approval-quick-rework-${item.artboardId}`}
                aria-label={localized("Быстро вернуть на переделку")}
                aria-expanded={reworkOpen}
                data-tooltip={localized("На переделку")}
                onClick={(event) => {
                  event.stopPropagation();
                  onQuickRework(item.artboardId, event.currentTarget);
                }}
              >
                <Icon name="undo" size={13} />
              </button>
            )}
          </span>
        )}
      </div>
    </li>
  );
}

export function ApprovalsPanel({
  client,
  workingCopyId,
  sections,
  selectedId,
  canEdit,
  busy,
  error,
  onFocusArtboard,
  onSetStatus,
  onClose,
}: Props) {
  const [expanded, setExpanded] = useState<Record<ArtboardApprovalStatus, boolean>>({
    pending_approval: true,
    in_progress: true,
    needs_rework: false,
    approved: false,
  });
  const [nowMs, setNowMs] = useState(Date.now);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [quickRework, setQuickRework] = useState<{ id: string; anchor: HTMLButtonElement }>();
  const closeQuickRework = useCallback(() => {
    setQuickRework(current => current === quickRework ? undefined : current);
    quickRework?.anchor.focus({ preventScroll: true });
  }, [quickRework]);
  const { pending, inProgress, rework, approved, items } = sections;
  const groups = [
    ["pending_approval", pending],
    ["in_progress", inProgress],
    ["needs_rework", rework],
    ["approved", approved],
  ] as const;
  const selectedItem = items.find((item) => item.artboardId === selectedId);
  const selectedStatus = selectedItem?.status;
  const selectedSectionExpanded = selectedStatus ? expanded[selectedStatus] : false;
  const pendingIndex = pending.findIndex((item) => item.artboardId === selectedId);
  const queuePosition = pending.length > 0 && pendingIndex === -1 ? "–" : pendingIndex + 1;
  const stepQueue = useCallback((direction: -1 | 1) => {
    if (pending.length === 0) return;
    const start = direction === 1 ? 0 : pending.length - 1;
    const index = pendingIndex < 0 ? start : (pendingIndex + direction + pending.length) % pending.length;
    const target = pending[index];
    if (!target) return;
    setExpanded((previous) => (previous.pending_approval ? previous : { ...previous, pending_approval: true }));
    onFocusArtboard(target.artboardId);
  }, [onFocusArtboard, pending, pendingIndex]);

  const handleSetStatus: SetApprovalStatus = useCallback((artboardId, status, note, attachmentIds) => {
    if (status === "approved" && pending.some((item) => item.artboardId !== artboardId)) {
      setExpanded((previous) => (previous.pending_approval ? previous : { ...previous, pending_approval: true }));
    }
    return onSetStatus(artboardId, status, note, attachmentIds);
  }, [onSetStatus, pending]);

  useEffect(() => {
    if (!selectedId || !selectedSectionExpanded) return;
    const container = scrollRef.current;
    if (!container) return;
    const row = Array.from(container.querySelectorAll<HTMLElement>("[data-approval-item]"))
      .find((element) => element.dataset.approvalItem === selectedId);
    row?.scrollIntoView({ block: "nearest" });
  }, [selectedId, selectedSectionExpanded]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey ||
        document.querySelector("dialog[open]") ||
        (event.target instanceof HTMLElement && (
          event.target.isContentEditable || event.target.matches("input, textarea, select")
        ))) return;

      if ((!event.altKey && event.key === "[") || (event.altKey && event.key === "ArrowLeft")) {
        event.preventDefault();
        stepQueue(-1);
      } else if ((!event.altKey && event.key === "]") || (event.altKey && event.key === "ArrowRight")) {
        event.preventDefault();
        stepQueue(1);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stepQueue]);

  return (
    <aside className="approvals-panel" aria-label={localized("Ревью макетов")} data-canvas-overlay>
      <header className="approvals-header">
        <div className="approvals-queue-nav" role="group" aria-label={localized("Очередь на одобрение")}>
          <button
            type="button"
            className="approvals-icon-btn approvals-step-previous"
            aria-label={localized("Предыдущий на одобрение")}
            aria-keyshortcuts="["
            data-tooltip={localized("Предыдущий на одобрение")}
            disabled={!pending.length}
            onClick={() => stepQueue(-1)}
          >
            <Icon name="arrow" size={14} />
          </button>
          <span className="approvals-queue-pos" data-testid="approvals-queue-position" aria-live="polite">
            {queuePosition} / {pending.length}
          </span>
          <button
            type="button"
            className="approvals-icon-btn"
            aria-label={localized("Следующий на одобрение")}
            aria-keyshortcuts="]"
            data-tooltip={localized("Следующий на одобрение")}
            disabled={!pending.length}
            onClick={() => stepQueue(1)}
          >
            <Icon name="arrow" size={14} />
          </button>
        </div>
        <button type="button" className="approvals-icon-btn" aria-label={localized("Закрыть панель ревью")} onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </header>

      <div ref={scrollRef} className="approvals-scroll">
        {groups.map(([status, list]) => (
          <section key={status} className="approvals-section" data-approval-section={status}>
            <button
              type="button"
              className="approvals-section-toggle"
              aria-expanded={expanded[status]}
              onClick={() => setExpanded((previous) => ({ ...previous, [status]: !previous[status] }))}
            >
              <span>{APPROVAL_SECTION_TITLES[status]} · {list.length}</span>
              <Icon name="arrow" size={13} />
            </button>
            {expanded[status] && (list.length ? (
              <ul className="approvals-list" role="list">
                {list.map((item) => (
                  <ApprovalRow
                    key={item.artboardId}
                    item={item}
                    selected={item.artboardId === selectedId}
                    canEdit={canEdit}
                    nowMs={nowMs}
                    onSelect={onFocusArtboard}
                    onQuickApprove={(id) => void handleSetStatus(id, "approved")}
                    reworkOpen={quickRework?.id === item.artboardId}
                    onQuickRework={(id, anchor) => setQuickRework(current => current?.id === id ? undefined : { id, anchor })}
                  />
                ))}
              </ul>
            ) : <p className="approvals-empty">{EMPTY_SECTION_LABELS[status]}</p>)}
          </section>
        ))}
      </div>

      {canEdit && quickRework && (
        <QuickReworkPopover key={`quick-rework:${quickRework.id}`} anchor={quickRework.anchor} client={client} workingCopyId={workingCopyId}
          busy={busy} error={error} onClose={closeQuickRework}
          onSave={(text, attachments) => handleSetStatus(quickRework.id, "needs_rework", text, attachments)}
        />
      )}
      {canEdit && selectedItem && (
        <ApprovalActions
          key={selectedItem.artboardId}
          client={client}
          workingCopyId={workingCopyId}
          item={selectedItem}
          busy={busy}
          error={error}
          onSetStatus={handleSetStatus}
        />
      )}
    </aside>
  );
}
