import { Button as UiButton, useAnchoredOverlay, useOverlayDismissal } from "@helpra/ui/primitives";
import { useCanvasSurface } from '../external/canvas-surface.js';
import { isTypingTarget } from "../keyboardTarget.js";
import { localized } from "../localizedCopy.js";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ARTBOARD_APPROVAL_STATUSES } from "../../contracts/artboard-approval.js";
import type { Artboard } from "../../contracts/project.js";
import { CommentTextarea } from "../CommentTextarea.js";
import { AgentDeliveryControl } from "../AgentDeliveryControl.js";
import { useAgentDelivery } from "../agentDelivery.js";
import { ownsNestedPopover } from "../usePopover.js";
import { Icon } from "../primitives.js";
import { publicSandbox } from "../publicSandbox.js";
import { submitCommentOnEnter } from "../submitCommentOnEnter.js";
import {
  AttachmentComposerStrip,
  useReviewAttachments,
} from "../ReviewAttachments.js";
import { ApprovalStatusGlyph } from "./ApprovalStatusGlyph.js";
import { ApprovalDeliveryHistory } from "./ApprovalDeliveryHistory.js";
import { approvalStatusLabel } from "./approvalUtils.js";
import type { InlineApproval } from "./useInlineApproval.js";
import { StatusPicker } from "../workflow/StatusPicker.js";
import { canAssignCategory, choiceCategory, choiceStatusId, type ApprovalChoice } from "../workflow/workflowPresentation.js";
import "./inline-approvals.css";

export function InlineApprovalPopover({ artboard, trigger, menu }: {
  artboard: Artboard;
  trigger: HTMLButtonElement;
  menu: InlineApproval;
}) {
  const { portal, visible } = useCanvasSurface();
  const { client, workingCopyId, busy, error, setStatus, saveNoteWithDelivery, displayItems, statuses, canManageQueue } = menu.controls;
  const { dismiss } = menu;
  const item = displayItems.get(artboard.id);
  const approval = item ? item.approval : artboard.approval;
  const status = approval?.status ?? null;
  const choice = item?.statusDetails?.explicit ? item.statusDetails : status;
  const statusId = choiceStatusId(choice);
  const [draft, setDraft] = useState<{ choice: ApprovalChoice; text: string } | null>(null);
  const media = useReviewAttachments(client, workingCopyId);
  const note = draft && choiceStatusId(draft.choice) === statusId && canAssignCategory(status, canManageQueue) ? draft : null;
  const delivery = useAgentDelivery(client, workingCopyId, Boolean(note));
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useMemo(() => ({ current: trigger }), [trigger]);
  const { container, modalOwner } = useAnchoredOverlay({
    open: visible, anchorRef: anchor, popupRef: panel, portalContainer: portal, align: "start", gap: 6,
  });
  const savingNote = useRef(false);
  const draftOpen = Boolean(draft);
  const { trackInlineDraft, cancelAdvanceForInlineDraft } = menu.controls;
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
      (panel.current.contains(target) || ownsNestedPopover(panel.current, target))),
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
      if (target instanceof Node && !element.contains(target) && !trigger.contains(target) && !ownsNestedPopover(element, target)) dismiss();
    };

    document.addEventListener("focusin", outside, true);
    const onWindowBlur = () => {
      if (!element.contains(document.activeElement) || !isTypingTarget(document.activeElement)) dismiss();
    };
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [container, trigger, dismiss]);

  function openDraft(choice: ApprovalChoice, text: string) {
    cancelAdvanceForInlineDraft(artboard.id);
    setDraft({ choice, text });
  }

  function choose(next: ApprovalChoice) {
    const isCurrent = choiceStatusId(next) === statusId;
    if (choiceCategory(next) === "needs_rework") {
      openDraft(next, isCurrent ? (approval?.note ?? "") : "");
      if (!isCurrent) {
        void setStatus(artboard.id, next).then(ok => {
          if (!ok) setDraft(current => current?.choice === next ? null : current);
        });
      }
      return;
    }
    if (!isCurrent) void setStatus(artboard.id, next);
    if (panel.current) closeAndFocus();
  }

  async function saveNote() {
    if (!note || savingNote.current || media.uploading) return;
    savingNote.current = true;
    const ids = media.attachments.map((entry) => entry.attachmentId);
    try {
      const result = await saveNoteWithDelivery(artboard.id, note.choice, note.text, ids.length ? ids : undefined, delivery.prepareSend());
      if (result.saved && panel.current) closeAndFocus();
    } finally {
      savingNote.current = false;
    }
  }

  return container && createPortal(
    <div ref={panel} id={menu.id} popover="manual" className="inline-approval-popover helpra-anchored-overlay" role="dialog"
      data-modal-portal={modalOwner} data-canvas-overlay=""
      aria-label={localized("Статус одобрения макета")} aria-busy={busy || media.uploading || undefined} tabIndex={-1}>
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
      {note && (
        <div
          className="approvals-note-wrap" data-review-composer
          onPaste={media.onPaste}
          onDragOver={(event) => event.preventDefault()}
          onDrop={media.onDrop}
        >
          <form className="approvals-note" onSubmit={(event) => {
            event.preventDefault();
            void saveNote();
          }}>
            <CommentTextarea autoFocus aria-label={localized("Заметка к статусу")}
              placeholder={status === "needs_rework" ? localized("Что поправить? (Enter)") : localized("Заметка к статусу (Enter)")}
              maxLength={2000} value={note.text}
              onKeyDown={submitCommentOnEnter}
              onChange={(event) => setDraft({ choice: note.choice, text: event.target.value })} />
          </form>
          {client && workingCopyId && (
            <AttachmentComposerStrip
              client={client}
              workingCopyId={workingCopyId}
              attachments={media.attachments}
              onChange={media.setAttachments}
              onAddFiles={media.addFiles}
              uploading={media.uploading}
              uploadError={media.uploadError}
              disabled={busy}
              compact
            />
          )}
          {!publicSandbox && (delivery.available || delivery.t3) && <AgentDeliveryControl delivery={delivery} />}
        </div>
      )}
      {status && canAssignCategory(status, canManageQueue) && (
        <div className="inline-approval-secondary">
          {!note && <UiButton variant="ghost" size="sm" type="button"
            onClick={() => openDraft(choice, approval?.note ?? "")}>{localized("Заметка…")}</UiButton>}
          {canManageQueue && <UiButton variant="ghost" size="sm" type="button" onClick={() => choose(null)}>{localized("Снять статус")}</UiButton>}
        </div>
      )}
      {error && <p className="approvals-error" role="alert">{error}</p>}
      {!publicSandbox && <ApprovalDeliveryHistory client={client} workingCopyId={workingCopyId} artboardId={artboard.id} busy={busy} />}
    </div>,
    container,
  );
}
