import { localized } from "../localizedCopy.js";
import { useRef, useState } from "react";
import type { ArtboardApprovalItem, ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import type { DesignClient } from "../api.js";
import { Icon } from "../primitives.js";
import { ReviewAttachmentGallery } from "../ReviewAttachments.js";
import { ApprovalNoteComposer } from "./ApprovalNoteComposer.js";
import { usePopover } from "../usePopover.js";

export type SetApprovalStatus = (
  artboardId: string,
  status: ArtboardApprovalStatus | null,
  note?: string,
  attachmentIds?: readonly string[],
) => Promise<boolean>;


export function ApprovalActions({
  client,
  workingCopyId,
  item,
  busy,
  error,
  onSetStatus,
}: {
  client?: DesignClient;
  workingCopyId?: string;
  item: ArtboardApprovalItem;
  busy: boolean;
  error: string;
  onSetStatus: SetApprovalStatus;
}) {
  const [draft, setDraft] = useState<{ status: ArtboardApprovalStatus; text: string } | null>(null);
  const menu = usePopover(CSS.supports("position-area", "top span-left"));
  const reworkButton = useRef<HTMLButtonElement>(null);

  function openNote() {
    setDraft({ status: item.status, text: item.comment ?? "" });
  }

  function changeStatus(status: ArtboardApprovalStatus | null) {
    setDraft(null);
    void onSetStatus(item.artboardId, status);
  }

  function chooseStatus(status: ArtboardApprovalStatus | null) {
    menu.close();
    changeStatus(status);
  }

  function requestRework() {
    setDraft({
      status: "needs_rework",
      text: item.status === "needs_rework" ? (item.comment ?? "") : "",
    });
  }

  function hideNote() {
    setDraft(null);
    if (draft?.status === "needs_rework" || item.status === "needs_rework") reworkButton.current?.focus();
    else menu.trigger.ref.current?.focus();
  }

  const savedAttachments = item.attachments ?? item.approval?.attachments;

  return (
    <footer className="approvals-footer" data-testid="approvals-active-actions" aria-busy={busy || undefined}>
      {error && <p className="approvals-error" role="alert">{error}</p>}
      {savedAttachments && savedAttachments.length > 0 && !draft && (
        <ReviewAttachmentGallery attachments={savedAttachments} />
      )}
      {draft && (
        <ApprovalNoteComposer key={draft.status} client={client} workingCopyId={workingCopyId}
          rework={draft.status === "needs_rework"} initialText={draft.text} busy={busy}
          onSave={(text, attachmentIds) => onSetStatus(item.artboardId, draft.status, text, attachmentIds)}
          onClose={hideNote}
        />
      )}
      <div className="approvals-action-row">
        {item.status === "approved" ? (
          <span className="approvals-approved"><Icon name="check" size={15} />{localized("Одобрено")}</span>
        ) : (
          <button type="button" className="approvals-approve-btn" onClick={() => changeStatus("approved")}>
            <Icon name="check" size={15} />{localized("Одобрить")}</button>
        )}
        <button type="button" className="approvals-rework-btn" ref={reworkButton} onClick={() => void requestRework()}>
          {localized("На переделку")}</button>
        <div className="approvals-more" onKeyDown={(event) => {
          if (event.key === "Escape" && menu.trigger["aria-expanded"]) {
            event.preventDefault();
            menu.close();
          }
        }}>
          <button
            {...menu.trigger}
            type="button"
            className="approvals-icon-btn approvals-more-btn"
            aria-label={localized("Другие действия")}
            data-tooltip={localized("Другие действия")}
          >
            <Icon name="more" size={17} />
          </button>
          <div {...menu.panel} className="popover-panel approvals-menu" role="group" aria-label={localized("Другие действия")}>
            {item.explicitStatus !== "in_progress" && (
              <button type="button" onClick={() => chooseStatus("in_progress")}>{localized("В работу")}</button>
            )}
            {item.status !== "pending_approval" && (
              <button type="button" onClick={() => chooseStatus("pending_approval")}>{localized("На одобрение")}</button>
            )}
            <button type="button" onClick={() => { menu.close(); openNote(); }}>
              {item.comment ? localized("Изменить заметку") : localized("Добавить заметку")}
            </button>
            {item.explicitStatus && (
              <button type="button" onClick={() => chooseStatus(null)}>{localized("Снять статус")}</button>
            )}
          </div>
        </div>
      </div>
    </footer>
  );
}
