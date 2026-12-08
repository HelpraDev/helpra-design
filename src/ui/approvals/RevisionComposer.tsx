import { useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MAX_REVIEW_ATTACHMENTS } from "../../contracts/review-image.js";
import { useAgentDelivery } from "../agentDelivery.js";
import { AgentTargetPicker } from "../AgentTargetPicker.js";
import { agentTargetLabels, connectionTargetPresentation } from "../agentTargetLabels.js";
import { agentTargetIdentity } from "../../shared/agent-dispatch.js";
import type { DesignClient } from "../api.js";
import { CommentDeliverySplit, hasCommentAgentPicker } from "../CommentDeliveryActions.js";
import { commentDeliveryModes } from "../commentPoolCopy.js";
import { CommentTextarea } from "../CommentTextarea.js";
import { Button, Icon, IconButton, type IconName } from "../primitives.js";
import { publicSandbox } from "../publicSandbox.js";
import { AttachmentComposerStrip, AttachmentDraftPreviews, AttachmentUploadProblems, ReviewAttachmentFeedback } from "../ReviewAttachments.js";
import { submitCommentOnEnter } from "../submitCommentOnEnter.js";
import { localized } from "../localizedCopy.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { openNativePopover } from "../usePopover.js";
import type { DeliveryIntent } from "../commentDeliveryFailures.js";
import { PendingApprovalDelivery } from "./PendingApprovalDelivery.js";
import { recoveryDraft, type ApprovalHandoff, type PendingApprovalHandoff } from "./useApprovalDelivery.js";
import type { ReviewSaveDraft } from "./useApprovalsPanel.js";
import { useRevisionAttachments, type RevisionApproval } from "./useRevisionAttachments.js";
import { revisionDeliveryModes, revisionHasContent, type RevisionMode, type RevisionPool } from "./revisionComposerState.js";

const modes = [
  { id: "send", icon: "send" },
  { id: "pool", icon: "inbox" },
  { id: "save", icon: "comment" },
] as const satisfies readonly { id: RevisionMode; icon: IconName }[];
const copy = {
  ru: { close: "Закрыть форму переделки", send: "Отправить агенту", pool: "Сохранить в пул", save: "Только на переделку",
    loading: "Загрузка сохранённых фото…", loadError: "Не удалось загрузить сохранённые фото.", retry: "Повторить загрузку",
    conflict: "Ревизию изменили. Проверьте обновлённые вложения и сохраните ещё раз.", imagesLimit: "Оставьте не больше шести фото." },
  en: { close: "Close revision composer", send: "Send to agent", pool: "Save to pool", save: "Revision only",
    loading: "Loading saved photos…", loadError: "Could not load saved photos.", retry: "Retry loading",
    conflict: "The revision changed. Review the updated attachments before saving again.", imagesLimit: "Keep up to six photos." },
};

export function RevisionComposer({ client, workingCopyId, pool, initialText, savedApproval, pending, error, busy, deliveryStatus,
  inline, lightboxPortal, onRecovered, onClearError, onSave, onClose }: {
  client?: DesignClient;
  workingCopyId?: string;
  pool?: RevisionPool;
  initialText: string;
  savedApproval: RevisionApproval;
  pending?: PendingApprovalHandoff;
  error?: string;
  busy: boolean;
  deliveryStatus?: ReactNode;
  inline?: "rework" | "note";
  lightboxPortal?: HTMLElement;
  onRecovered?: (completed: Extract<ApprovalHandoff, { phase: 'discussion' }>) => void;
  onClearError: () => void;
  onSave: (text: string, attachmentIds: readonly string[], intent: DeliveryIntent | "pool" | undefined, draft: ReviewSaveDraft) => Promise<boolean>;
  onClose: () => void;
}) {
  const { language, t } = useWorkbenchLanguage();
  const headingId = useId();
  const note = inline === "note";
  const label = note ? localized("Заметка к статусу") : inline ? localized("Что поправить?") : t("whatToChange");
  const recovered = recoveryDraft(pending);
  const [text, setText] = useState(recovered?.text ?? initialText);
  const [hadSavedContent, setHadSavedContent] = useState(() =>
    revisionHasContent(initialText, savedApproval.approval?.attachmentIds?.length ?? 0));
  const [conflict, setConflict] = useState(false);
  const [requested, setRequested] = useState<RevisionMode>();
  const saving = useRef(false);
  const editedText = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const media = useRevisionAttachments({
    client, workingCopyId, approval: savedApproval, recovering: Boolean(pending), recoveryImages: recovered?.images,
    onLoaded: (item, mode) => {
      setHadSavedContent(revisionHasContent(item.comment ?? "", item.approval?.attachmentIds?.length ?? 0));
      if (mode === "replace" || (mode === "open" && !editedText.current && (note || item.status === "needs_rework"))) {
        setText(item.comment ?? "");
      }
    },
  });
  const delivery = useAgentDelivery(client, workingCopyId, Boolean(workingCopyId));
  const defaultMode = inline && !delivery.checked ? "save" : "send";
  const { available, mode, intent } = revisionDeliveryModes(requested ?? defaultMode, delivery.prepareSend(true), pool);
  const locked = Boolean(pending) || (busy && saving.current);
  const mediaDisabled = locked || media.loading || media.loadError;
  const tooManyImages = media.attachments.length > MAX_REVIEW_ATTACHMENTS;
  const canSaveEmpty = mode === "save" && (note || (inline === "rework" && hadSavedContent));
  const disabled = busy || mediaDisabled || delivery.selecting || media.uploading || media.rejected.length > 0
    || tooManyImages || (!canSaveEmpty && !revisionHasContent(text, media.attachments.length));
  const sections = [{ id: "revision", items: modes.filter(({ id }) => !note || id !== "pool").map(({ id, icon }) => ({
    id, icon: <Icon name={icon} size={14} />, label: note && id === "save" ? commentDeliveryModes[language].save : copy[language][id],
    checked: mode === id,
    disabled: !available[id], onSelect: () => setRequested(id),
  })) }];

  const closeOnEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    // Portaled menus dismiss on window capture before the composer sees Escape.
    if (openNativePopover() || document.querySelector("dialog[open], [data-modal-id], .review-lightbox")) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) onClose();
  });
  useLayoutEffect(() => {
    if (inline) return;
    document.addEventListener("keydown", closeOnEscape, true);
    return () => document.removeEventListener("keydown", closeOnEscape, true);
  }, [inline]);

  async function save() {
    if (disabled || saving.current || media.hasPendingUploads()) return;
    saving.current = true;
    setConflict(false);
    try {
      const ids = media.attachments.map(entry => entry.attachmentId);
      const target = mode === "send" && delivery.target;
      const targetLabel = target
        ? connectionTargetPresentation(target, agentTargetLabels(delivery.targets).get(agentTargetIdentity(target))).tooltip : undefined;
      if (await onSave(text, ids, intent, {
        approvalVersion: media.approvalVersion, reviewSequence: media.reviewSequence, images: media.attachments, targetLabel,
        onConflict: () => { setConflict(true); media.rebase(); },
      }) && mounted.current) onClose();
    } finally {
      saving.current = false;
    }
  }

  const body = (notice?: ReactNode) => <div className="approval-revision-body">
    {notice}
    {!pending && deliveryStatus}
    {conflict && <p className="approvals-error" role="alert">{copy[language].conflict}</p>}
    <CommentTextarea sizing="draft" autoFocus aria-label={label} placeholder={label} data-local-context-menu={inline ? "" : undefined}
      maxLength={2000} value={recovered?.text ?? text} readOnly={locked || media.loading}
      onChange={event => { editedText.current = true; setText(event.target.value); }} onKeyDown={submitCommentOnEnter} />
    <AttachmentDraftPreviews attachments={recovered?.images ?? media.attachments} onChange={media.setAttachments} disabled={mediaDisabled}
      lightboxPortal={lightboxPortal} />
    <AttachmentUploadProblems rejected={media.rejected} disabled={mediaDisabled || media.uploading}
      onRetry={media.retryFailed} onDiscard={media.discardFailed} />
    <ReviewAttachmentFeedback uploading={media.uploading} />
    {media.loading && <p role="status">{copy[language].loading}</p>}
    {tooManyImages && <p className="approvals-error" role="alert">{copy[language].imagesLimit}</p>}
    {media.loadError && <div>
      <p className="approvals-error" role="alert">{copy[language].loadError}</p>
      <Button type="button" variant="ghost" onClick={media.retryLoad}>{copy[language].retry}</Button>
    </div>}
    {error && !pending && <p className="approvals-error" role="alert">{error}</p>}
  </div>;

  return <form className="approval-revision-composer" aria-labelledby={inline ? undefined : headingId} data-review-composer
    aria-label={inline ? (note ? label : t("statusNeedsRework")) : undefined}
    aria-busy={media.uploading || undefined}
    onSubmit={event => { event.preventDefault(); void save(); }}
    onPaste={mediaDisabled ? undefined : media.onPaste}
    onDragOver={event => event.preventDefault()}
    onDrop={event => { event.preventDefault(); if (!mediaDisabled) media.onDrop(event); }}>
    {!inline && <header className="canvas-comment-heading">
      <h2 id={headingId}>{t("statusNeedsRework")}</h2>
      <IconButton variant="ghost" size="sm" aria-label={copy[language].close} type="button"
        onClick={onClose} icon={<Icon name="close" size={16} />} />
    </header>}
    {pending && client && workingCopyId ? <PendingApprovalDelivery client={client} workingCopyId={workingCopyId} item={pending} busy={busy}
      onDismiss={() => { onClearError(); media.replace(); }}
      onComplete={completed => { if (mounted.current) onClose(); onRecovered?.(completed); }}>
      {(notice, action) => <>{body(notice)}<div className="comment-composer-footer approval-recovery-actions">{action}</div></>}
    </PendingApprovalDelivery> : <>
      {body()}
      <div className="comment-composer-footer">
        {client && workingCopyId && <AttachmentComposerStrip client={client} workingCopyId={workingCopyId}
          attachments={media.attachments} onChange={media.setAttachments} onAddFiles={media.addFiles}
          uploading={media.uploading} disabled={mediaDisabled} showPreviews={false} showFeedback={false} />}
        <div className="comment-compose-actions comment-delivery-actions">
          {!publicSandbox && (delivery.local || hasCommentAgentPicker(delivery)) && <AgentTargetPicker delivery={delivery} dot disabled={busy} />}
          <CommentDeliverySplit label={commentDeliveryModes[language][mode]} optionsLabel={commentDeliveryModes[language].options}
            sections={sections} variant={mode === "save" ? "default" : "primary"} disabled={disabled} busy={busy || delivery.selecting} />
        </div>
      </div></>}
  </form>;
}
