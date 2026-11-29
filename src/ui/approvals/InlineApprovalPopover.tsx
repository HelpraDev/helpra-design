import { isTypingTarget } from "../keyboardTarget.js";
import { localized } from "../localizedCopy.js";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ARTBOARD_APPROVAL_STATUSES, type ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import type { Artboard } from "../../contracts/project.js";
import { CommentTextarea } from "../CommentTextarea.js";
import { Icon } from "../primitives.js";
import { publicSandbox } from "../publicSandbox.js";
import { submitCommentOnEnter } from "../submitCommentOnEnter.js";
import {
  AttachmentComposerStrip,
  useReviewAttachments,
} from "../ReviewAttachments.js";
import { ApprovalStatusGlyph } from "./ApprovalStatusGlyph.js";
import { approvalStatusLabel, frameApproval } from "./approvalUtils.js";
import type { InlineApproval } from "./useInlineApproval.js";
import "./inline-approvals.css";

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 6;

function placePopover(trigger: HTMLElement, popover: HTMLElement) {
  const anchor = trigger.getBoundingClientRect();
  const { width, height } = popover.getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  const bottom = clientHeight - VIEWPORT_MARGIN;
  const below = anchor.bottom + ANCHOR_GAP;
  const above = anchor.top - ANCHOR_GAP - height;
  const y = below + height > bottom && above >= VIEWPORT_MARGIN ? above : below;
  popover.style.left = `${Math.max(VIEWPORT_MARGIN, Math.min(anchor.right - width, clientWidth - width - VIEWPORT_MARGIN))}px`;
  popover.style.top = `${Math.max(VIEWPORT_MARGIN, Math.min(y, bottom - height))}px`;
}

export function InlineApprovalPopover({ artboard, trigger, menu }: {
  artboard: Artboard;
  trigger: HTMLButtonElement;
  menu: InlineApproval;
}) {
  const { client, workingCopyId, busy, error, setStatus, optimisticApprovals } = menu.controls;
  const { dismiss } = menu;
  const approval = frameApproval(artboard, optimisticApprovals);
  const status = approval?.status ?? null;
  const [draft, setDraft] = useState<{ status: ArtboardApprovalStatus; text: string } | null>(null);
  const media = useReviewAttachments(client, workingCopyId);
  const note = draft?.status === status ? draft : null;
  const panel = useRef<HTMLDivElement>(null);
  const savingNote = useRef(false);

  function closeAndFocus() {
    dismiss();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const place = () => placePopover(trigger, element);
    const observer = new ResizeObserver(place);
    observer.observe(element);
    observer.observe(trigger);
    place();
    (element.querySelector<HTMLButtonElement>('button[aria-current="true"]') ??
      element.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? element).focus({ preventScroll: true });

    function outside(event: Event) {
      const target = event.target;
      if (target instanceof Node && !element?.contains(target) && !trigger.contains(target)) dismiss();
    }

    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      trigger.focus({ preventScroll: true });
    }

    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("resize", place);
    const onWindowBlur = () => {
      if (!element.contains(document.activeElement) || !isTypingTarget(document.activeElement)) dismiss();
    };
    window.addEventListener("blur", onWindowBlur);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [trigger, dismiss]);

  function choose(nextStatus: ArtboardApprovalStatus | null) {
    if (nextStatus === "needs_rework") {
      setDraft({ status: nextStatus, text: nextStatus === status ? (approval?.note ?? "") : "" });
      if (nextStatus !== status) {
        void setStatus(artboard.id, nextStatus).then((ok) => {
          if (!ok) setDraft((current) => (current?.status === "needs_rework" ? null : current));
        });
      }
      return;
    }
    if (nextStatus !== status) void setStatus(artboard.id, nextStatus);
    if (panel.current) closeAndFocus();
  }

  async function saveNote() {
    if (!note || savingNote.current || media.uploading) return;
    savingNote.current = true;
    const ids = media.attachments.map((entry) => entry.attachmentId);
    try {
      if (await setStatus(artboard.id, note.status, note.text, ids.length ? ids : undefined) && panel.current) closeAndFocus();
    } finally {
      savingNote.current = false;
    }
  }

  return createPortal(
    <div ref={panel} id={menu.id} className="inline-approval-popover" role="dialog"
      aria-label={localized("Статус одобрения макета")} aria-busy={busy || media.uploading || undefined} tabIndex={-1}>
      <div className="inline-approval-options">
        {ARTBOARD_APPROVAL_STATUSES.map((option) => (
          <button key={option} type="button" aria-current={status === option || undefined}
            onClick={() => choose(option)}>
            <ApprovalStatusGlyph status={option} size={14} />
            {publicSandbox && option === "approved" && status !== option
              ? localized("Одобрить")
              : approvalStatusLabel(option)}
            {status === option && <span className="inline-approval-current"><Icon name="check" size={13} /></span>}
          </button>
        ))}
      </div>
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
              placeholder={note.status === "needs_rework" ? localized("Что поправить? (Enter)") : localized("Заметка к статусу (Enter)")}
              maxLength={2000} value={note.text}
              onKeyDown={submitCommentOnEnter}
              onChange={(event) => setDraft({ status: note.status, text: event.target.value })} />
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
        </div>
      )}
      {status && (
        <div className="inline-approval-secondary">
          {!note && <button type="button"
            onClick={() => setDraft({ status, text: approval?.note ?? "" })}>{localized("Заметка…")}</button>}
          <button type="button" onClick={() => choose(null)}>{localized("Снять статус")}</button>
        </div>
      )}
      {error && <p className="approvals-error" role="alert">{error}</p>}
    </div>,
    document.body,
  );
}
