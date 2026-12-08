import { useRef, useState } from "react";
import type { DesignClient } from "../api.js";
import { AgentDeliveryControl } from "../AgentDeliveryControl.js";
import { useAgentDelivery } from "../agentDelivery.js";
import type { DeliveryIntent } from "../commentDeliveryFailures.js";
import { localized } from "../localizedCopy.js";
import { CommentTextarea } from "../CommentTextarea.js";
import { IconButton, Icon } from "../primitives.js";
import { publicSandbox } from "../publicSandbox.js";
import { AttachmentComposerStrip, useReviewAttachments } from "../ReviewAttachments.js";
import { submitCommentOnEnter } from "../submitCommentOnEnter.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";

export function ApprovalNoteComposer({ client, workingCopyId, rework, initialText, busy, onSave, onClose }: {
  client?: DesignClient;
  workingCopyId?: string;
  rework: boolean;
  initialText: string;
  busy: boolean;
  onSave: (text: string, attachmentIds?: readonly string[], intent?: DeliveryIntent) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [text, setText] = useState(initialText);
  const saving = useRef(false);
  const media = useReviewAttachments(client, workingCopyId);
  const delivery = useAgentDelivery(client, workingCopyId, Boolean(workingCopyId));
  const label = rework ? t("whatToChange") : localized("Заметка к статусу");
  const submitLabel = rework ? t("sendApprovalNote") : localized("Сохранить заметку");

  async function save() {
    if (saving.current || busy || media.uploading) return;
    saving.current = true;
    try {
      const ids = media.attachments.map(entry => entry.attachmentId);
      if (await onSave(text, ids.length ? ids : undefined, delivery.prepareSend())) onClose();
    } finally {
      saving.current = false;
    }
  }

  return (
    <div className="approvals-note-wrap" data-review-composer
      onPaste={media.onPaste}
      onDragOver={event => event.preventDefault()}
      onDrop={media.onDrop}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <form className="approvals-note" onSubmit={event => {
        event.preventDefault();
        void save();
      }}>
        <CommentTextarea autoFocus aria-label={label} placeholder={label} maxLength={2000} value={text}
          onChange={event => setText(event.target.value)} onKeyDown={submitCommentOnEnter} />
        <IconButton size="sm" type="submit" className="approvals-icon-btn" aria-label={submitLabel}
          data-tooltip={media.uploading ? localized("Дождитесь загрузки изображения…") : submitLabel}
          disabled={busy || media.uploading} icon={<Icon name="send" size={14} />} />
      </form>
      {client && workingCopyId && (
        <AttachmentComposerStrip client={client} workingCopyId={workingCopyId}
          attachments={media.attachments} onChange={media.setAttachments} onAddFiles={media.addFiles}
          uploading={media.uploading} uploadError={media.uploadError} disabled={busy} compact />
      )}
      {!publicSandbox && (delivery.available || delivery.t3) && <AgentDeliveryControl delivery={delivery} />}
    </div>
  );
}
