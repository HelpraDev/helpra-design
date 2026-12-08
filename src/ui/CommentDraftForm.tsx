import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isRejectedSubmission, submissionClockAhead, submissionClockDetails } from "../contracts/comment-submission.js";
import type { Thread } from "../contracts/review.js";
import type { ReviewImage } from "../contracts/review-image.js";
import { sendCreatedComment, useAgentDelivery } from "./agentDelivery.js";
import { agentDeliveryCopy } from "./agentDeliveryCopy.js";
import { ApiError } from "./ApiError.js";
import { errorMessage, type DesignClient } from "./api.js";
import { CommentDeliveryActions, useCommentDeliveryMode, type CommentDeliveryMode } from "./CommentDeliveryActions.js";
import { canSendCommentIntent, captureCommentIntent, type CommentSendIntent } from "./commentSendIntent.js";
import { CommentTextarea } from "./CommentTextarea.js";
import { localized } from "./localizedCopy.js";
import { Button, Notice } from "./primitives.js";
import { AttachmentComposerStrip, AttachmentDraftPreviews, AttachmentUploadProblems, ReviewAttachmentFeedback, useReviewAttachments } from "./ReviewAttachments.js";
import { restageDraftAttachments } from "./reviewAttachmentUpload.js";
import { submitCommentOnEnter } from "./submitCommentOnEnter.js";
import type { CommentPool } from "./useCommentPool.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export const commentComposerWidth = 368;

export interface CommentDraftInput {
  body: string;
  attachmentIds: string[];
  attachments: ReviewImage[];
  mode: CommentDeliveryMode;
}

type CreateComment = (draft: CommentDraftInput) => Promise<{ thread: Thread; acknowledge(): void } | undefined>;

export function useCommentDraft(client: DesignClient, workingCopyId: string, { pool, enabled, visible = true, initialBody, initialMode, initialAttachments, retryAttachments, refreshStaged, autoAttachment }: {
  pool?: CommentPool;
  enabled?: boolean;
  visible?: boolean;
  initialBody?: string;
  initialMode?: CommentDeliveryMode;
  initialAttachments?: ReviewImage[];
  retryAttachments?: ReviewImage[];
  refreshStaged?: boolean;
  autoAttachment?: { image?: ReviewImage; pending?: string; onRemove?: () => void };
}) {
  const [body, updateBody] = useState(initialBody ?? "");
  const reservedSlots = autoAttachment ? 1 : 0;
  const autoImage = autoAttachment?.image;
  const media = useReviewAttachments(client, workingCopyId, { reservedSlots, initialAttachments, automaticImage: autoImage, retainRejected: true });
  const attachments = retryAttachments ?? (autoImage ? [autoImage, ...media.attachments.filter(image => image.attachmentId !== autoImage.attachmentId)] : media.attachments);
  const delivery = useAgentDelivery(client, workingCopyId, enabled);
  const selection = useCommentDeliveryMode(delivery, pool, initialMode);
  const sending = useRef(false);
  const renewStaged = useRef(refreshStaged);
  const [pending, setPending] = useState<CommentSendIntent>();
  const [queued, setQueued] = useState<CommentSendIntent>();
  const session = useRef<AbortController>(null);
  const [error, setError] = useState("");
  const retrying = retryAttachments !== undefined;
  const waitingForAttachments = !retrying && (media.uploading || Boolean(autoAttachment?.pending));
  const ready = retrying || !media.rejected.length && (!autoAttachment || Boolean(autoImage)) && Boolean(body.trim() || attachments.length);

  const { cancelUploads } = media;
  useLayoutEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    session.current = controller;
    return () => {
      controller.abort();
      session.current = null;
      setQueued(undefined);
      cancelUploads();
    };
  }, [visible, cancelUploads]);

  async function send(intent: CommentSendIntent, create: CreateComment) {
    const signal = session.current?.signal;
    if (!signal || sending.current) return;
    if (!canSendCommentIntent(intent, delivery, pool) || !client.can("design_create_comment")) {
      setError(localized("Выбранный способ отправки больше недоступен. Выберите другой способ и повторите попытку."));
      return;
    }
    const { mode } = intent;
    const attachmentIds = attachments.map(item => item.attachmentId);
    sending.current = true;
    setPending(intent);
    setError("");
    let started = false;
    try {
      if (!retrying && renewStaged.current && client.identity?.mode === "external") {
        await restageDraftAttachments(client, workingCopyId, media.attachments, signal);
        renewStaged.current = false;
      }
      signal.throwIfAborted();
      started = true;
      const result = await create({ body, attachmentIds, attachments, mode });
      if (!result) return;
      const { thread, acknowledge } = result;
      updateBody("");
      media.reset();
      // Register the send under the saved IDs before the discussion opens.
      if (mode === "pool") void pool?.saved(thread, "queue");
      if ("delivery" in intent) {
        if (pool?.canSend) void pool.saved(thread, intent.delivery);
        else void sendCreatedComment(client, workingCopyId, thread, intent.delivery);
      }
      acknowledge();
    } catch (reason) {
      if (reason instanceof ApiError && (isRejectedSubmission(reason.code) ||
        reason.code === submissionClockAhead && submissionClockDetails(reason.details)?.retired)) renewStaged.current = true;
      if (started || !signal.aborted) setError(errorMessage(reason));
    } finally {
      sending.current = false;
      setPending(undefined);
    }
  }

  function submit(event: FormEvent, blocked: boolean, create: CreateComment) {
    event.preventDefault();
    if (blocked || queued || sending.current || !session.current) return;
    const intent = captureCommentIntent(selection.mode, delivery);
    if (!intent) return;
    if (waitingForAttachments || !retrying && media.hasPendingUploads()) {
      setQueued(intent);
      setError("");
    } else if (ready) void send(intent, create);
  }

  function resume(blocked: boolean, create: CreateComment) {
    if (!queued || !session.current || waitingForAttachments || media.hasPendingUploads() || media.rejected.length) return;
    if (!retrying && autoAttachment && !autoImage) return;
    setQueued(undefined);
    if (blocked) setError(localized("Черновик больше нельзя отправить. Проверьте обсуждение и повторите попытку."));
    else if (ready) void send(queued, create);
  }

  function setBody(text: string) {
    updateBody(text);
    setError("");
  }

  return { body, setBody, media, delivery, selection, ready, submit, resume, client, workingCopyId, attachments,
    autoAttachment, reservedSlots, pending, queued, waitingForAttachments, error, retrying };
}

export function CommentDraftForm({ draft, label, placeholder, blocked, alwaysShowOptions, create, notice, children, autoFocus = true }: {
  draft: ReturnType<typeof useCommentDraft>;
  label: string;
  placeholder: string;
  blocked: boolean;
  alwaysShowOptions?: boolean;
  create: CreateComment;
  notice?: ReactNode;
  children?: ReactNode;
  autoFocus?: boolean;
}) {
  const { language, t } = useWorkbenchLanguage();
  const { body, setBody, media, delivery, selection, ready, submit, resume, client, workingCopyId, attachments,
    autoAttachment, reservedSlots, pending, queued, waitingForAttachments, error, retrying } = draft;
  const activeIntent = pending ?? queued;
  const disabled = blocked || !ready && !waitingForAttachments || Boolean(activeIntent);
  const editDisabled = Boolean(pending || queued && waitingForAttachments) || retrying;
  const saveLabel = delivery.personal ? t("save") : localized("Добавить комментарий");
  const automaticConfirmed = retrying || !autoAttachment || Boolean(autoAttachment.image);
  const resumeWhenReady = useEffectEvent(() => resume(blocked, create));
  useEffect(() => {
    if (queued && !waitingForAttachments && !media.rejected.length && automaticConfirmed) resumeWhenReady();
  }, [queued, waitingForAttachments, media.rejected.length, automaticConfirmed]);
  return (
    <form className="comment-composer" data-review-composer aria-busy={Boolean(pending || queued && waitingForAttachments) || undefined}
      onSubmit={event => submit(event, blocked, create)} onPaste={editDisabled ? undefined : media.onPaste}
      onDragOver={event => event.preventDefault()} onDrop={event => {
        if (editDisabled) event.preventDefault();
        else media.onDrop(event);
      }}>
      <AttachmentDraftPreviews attachments={attachments} disabled={editDisabled} lockedId={autoAttachment?.onRemove ? undefined : autoAttachment?.image?.attachmentId} pending={retrying ? undefined : autoAttachment?.pending}
        onChange={next => {
          const id = autoAttachment?.image?.attachmentId;
          if (id && !next.some(image => image.attachmentId === id)) autoAttachment.onRemove?.();
          media.setAttachments(next.filter(image => image.attachmentId !== id));
        }} />
      <label className="comment-message-input">
        <span className="comment-sr-only">{label}</span>
        <CommentTextarea sizing="draft" autoFocus={autoFocus} readOnly={editDisabled} maxLength={100000}
          value={body} onChange={event => setBody(event.target.value)} onKeyDown={submitCommentOnEnter} placeholder={placeholder} />
      </label>
      {notice}
      {error && <Notice error>{error}</Notice>}
      <AttachmentUploadProblems rejected={media.rejected} disabled={editDisabled || media.uploading}
        onRetry={media.retryFailed} onDiscard={media.discardFailed} />
      <div className="comment-composer-footer">
        <AttachmentComposerStrip client={client} workingCopyId={workingCopyId} attachments={media.attachments}
          onChange={media.setAttachments} onAddFiles={media.addFiles} uploading={media.uploading}
          disabled={editDisabled} showPreviews={false} showFeedback={false} reservedSlots={reservedSlots} />
        <CommentDeliveryActions delivery={delivery} selection={selection} disabled={disabled} activeIntent={activeIntent} alwaysShowOptions={alwaysShowOptions}>
          <Button type="submit" variant="primary" disabled={disabled}>{saveLabel}</Button>
        </CommentDeliveryActions>
      </div>
      <ReviewAttachmentFeedback uploading={media.uploading} />
      {pending && <div className="comment-delivery-status" data-delivery-status="sending">
        <small role="status">{"delivery" in pending
          ? agentDeliveryCopy[language].sending : localized("Сохранение комментария…")}</small>
      </div>}
      {children}
    </form>
  );
}
