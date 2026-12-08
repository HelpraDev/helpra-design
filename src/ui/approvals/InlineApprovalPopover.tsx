import { Button as UiButton, HelpraContextMenuProvider, useAnchoredOverlay, useOverlayDismissal } from "@helpra/ui/primitives";
import { useCanvasSurface } from '../external/canvas-surface.js';
import { isTypingTarget } from "../keyboardTarget.js";
import { localized } from "../localizedCopy.js";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ARTBOARD_APPROVAL_STATUSES } from "../../contracts/artboard-approval.js";
import type { Artboard } from "../../contracts/project.js";
import { buildTextInputMenu, isEditableElement } from "../contextMenuEditable.js";
import { ownsNestedPopover } from "../usePopover.js";
import { Icon } from "../primitives.js";
import { publicSandbox } from "../publicSandbox.js";
import { ApprovalStatusGlyph } from "./ApprovalStatusGlyph.js";
import { ApprovalDeliveryHistory } from "./ApprovalDeliveryHistory.js";
import { RevisionComposer } from "./RevisionComposer.js";
import { approvalStatusLabel } from "./approvalUtils.js";
import { pendingApprovalFor, useApprovalDelivery } from "./useApprovalDelivery.js";
import type { InlineApproval } from "./useInlineApproval.js";
import { StatusPicker } from "../workflow/StatusPicker.js";
import { canAssignCategory, choiceCategory, choiceStatusId, type ApprovalChoice } from "../workflow/workflowPresentation.js";
import "./inline-approvals.css";

function ownsComposerMenu(panel: HTMLElement, target: Node): boolean {
  if (ownsNestedPopover(panel, target)) return true;
  const element = target instanceof Element ? target : target.parentElement;
  if (element?.closest(".inline-approval-text-menu")) return true;
  const menu = element?.closest<HTMLElement>("[data-helpra-floating-menu][id]");
  return Boolean(menu && Array.from(panel.querySelectorAll('[aria-haspopup="menu"][aria-expanded="true"]'))
    .some(trigger => trigger.getAttribute("aria-controls") === menu.id));
}

export function InlineApprovalPopover({ artboard, trigger, menu }: {
  artboard: Artboard;
  trigger: HTMLButtonElement;
  menu: InlineApproval;
}) {
  const { portal, visible } = useCanvasSurface();
  const { client, workingCopyId, busy, error, clearError, setStatus, saveNoteWithDelivery, displayItems, statuses,
    canManageQueue, cancelAdvanceForInlineDraft, trackInlineDraft, approvalWriteFor, pool } = menu.controls;
  const { dismiss } = menu;
  const item = displayItems.get(artboard.id);
  const approval = item ? item.approval : artboard.approval;
  const status = approval?.status ?? null;
  const choice = item?.statusDetails?.explicit ? item.statusDetails : status;
  const statusId = choiceStatusId(choice);
  const [draft, setDraft] = useState<{ choice: ApprovalChoice; text: string; ready: boolean } | null>(null);
  const note = draft?.ready && choiceStatusId(draft.choice) === statusId && canAssignCategory(status, canManageQueue) ? draft : null;
  const history = useApprovalDelivery(client, workingCopyId);
  const rework = status === "needs_rework";
  const pending = note && rework ? pendingApprovalFor(history, artboard.id) : undefined;
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useMemo(() => ({ current: trigger }), [trigger]);
  const { container, modalOwner } = useAnchoredOverlay({
    open: visible, anchorRef: anchor, popupRef: panel, portalContainer: portal, align: "start", gap: 6,
  });
  const draftOpen = Boolean(draft);
  useLayoutEffect(() => {
    if (!draftOpen) return;
    trackInlineDraft(true);
    return () => trackInlineDraft(false);
  }, [draftOpen, trackInlineDraft]);

  function closeAndFocus() {
    dismiss();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  useOverlayDismissal({
    document: container?.ownerDocument ?? null,
    contains: target => trigger.contains(target) || Boolean(panel.current &&
      (panel.current.contains(target) || ownsComposerMenu(panel.current, target))),
    onDismiss: reason => { if (reason === "escape") closeAndFocus(); else dismiss(); },
  });

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element || !container) return;
    (element.querySelector<HTMLButtonElement>('button[aria-current="true"]') ??
      element.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? element).focus({ preventScroll: true });

    const document = container.ownerDocument;
    const outside = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof Node && !element.contains(target) && !trigger.contains(target) && !ownsComposerMenu(element, target)) dismiss();
    };

    document.addEventListener("focusin", outside, true);
    const onWindowBlur = () => {
      const active = document.activeElement;
      if (active && ownsComposerMenu(element, active)) return;
      if (!element.contains(active) || !(isTypingTarget(active) || active?.closest(".review-attach-btn"))) dismiss();
    };
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [container, trigger, dismiss]);

  function openDraft(next: ApprovalChoice) {
    const isCurrent = choiceStatusId(next) === statusId;
    if (draft && choiceStatusId(draft.choice) === choiceStatusId(next)) return;
    cancelAdvanceForInlineDraft(artboard.id);
    const write = isCurrent ? approvalWriteFor(artboard.id) : setStatus(artboard.id, next);
    const nextDraft = { choice: next, text: isCurrent ? (approval?.note ?? "") : "", ready: !write };
    setDraft(nextDraft);
    if (write) {
      // The chip can already show the pending status before its approval version is saved.
      void write.then(ok => {
        setDraft(current => current === nextDraft ? (ok ? { ...nextDraft, ready: true } : null) : current);
      });
    }
  }

  function choose(next: ApprovalChoice) {
    const isCurrent = choiceStatusId(next) === statusId;
    if (choiceCategory(next) === "needs_rework") {
      openDraft(next);
      return;
    }
    if (!isCurrent) void setStatus(artboard.id, next);
    if (panel.current) closeAndFocus();
  }

  return container && createPortal(
    <div ref={panel} id={menu.id} popover="manual" className="inline-approval-popover helpra-anchored-overlay" role="dialog"
      data-modal-portal={modalOwner} data-canvas-overlay=""
      aria-label={localized("Статус одобрения макета")} aria-busy={busy || undefined} tabIndex={-1}>
      {statuses ? <StatusPicker statuses={statuses} current={statusId} canEditCanvas={canManageQueue} onChoose={choose} /> :
        <div className="inline-approval-options">
        {ARTBOARD_APPROVAL_STATUSES.filter(option => canManageQueue || option === "approved" || option === "needs_rework").map((option) => (
          <UiButton variant="ghost" size="sm" key={option} type="button" aria-current={status === option || undefined}
            onClick={() => choose(option)}>
            <ApprovalStatusGlyph status={option} size={14} />
            {publicSandbox && option === "approved" && status !== option
              ? localized("Одобрить")
              : approvalStatusLabel(option)}
            {status === option && <span className="inline-approval-current"><Icon name="check" size={13} /></span>}
          </UiButton>
        ))}
        </div>}
      {note && <HelpraContextMenuProvider resolveItems={target => {
        if (!panel.current?.contains(target) || !isEditableElement(target)) return null;
        const actions = buildTextInputMenu(target).flatMap(entry => "onSelect" in entry
          ? [{ id: entry.id, label: entry.label, disabled: entry.disabled, shortcut: entry.shortcut, run: entry.onSelect }]
          : []);
        return { actions, className: "inline-approval-text-menu", title: localized("Текст") };
      }}>
        <RevisionComposer key={statusId} inline={rework ? "rework" : "note"}
          lightboxPortal={panel.current ?? undefined}
          client={client} workingCopyId={workingCopyId} pool={item?.canvasId ? pool : undefined}
          initialText={note.text} savedApproval={item ?? { artboardId: artboard.id, pageId: artboard.pageId, approval: approval ?? null }}
          pending={pending} error={error} busy={busy} onClearError={clearError} onClose={closeAndFocus}
          onSave={(text, attachmentIds, intent, context) => saveNoteWithDelivery(artboard.id, note.choice, text, attachmentIds,
            intent === "pool" ? (item?.canvasId ? { poolCanvasId: item.canvasId } : undefined) : intent, context).then(result => result.saved)} />
      </HelpraContextMenuProvider>}
      {error && !note && <p className="approvals-error" role="alert">{error}</p>}
      {!publicSandbox && <ApprovalDeliveryHistory client={client} workingCopyId={workingCopyId} artboardId={artboard.id}
        busy={busy} excludedOperationId={pending?.operationId} />}
      {status && canAssignCategory(status, canManageQueue) && (!note || canManageQueue) && (
        <div className="inline-approval-secondary">
          {!note && <UiButton variant="ghost" size="sm" type="button" disabled={draft?.ready === false}
            onClick={() => openDraft(choice)}>{localized("Заметка…")}</UiButton>}
          {canManageQueue && <UiButton variant="ghost" size="sm" type="button" onClick={() => choose(null)}>{localized("Снять статус")}</UiButton>}
        </div>
      )}
    </div>,
    container,
  );
}
