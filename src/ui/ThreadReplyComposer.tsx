import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { Thread } from '../contracts/review.js';
import { sendSavedThread } from './agentDelivery.js';
import type { AgentDelivery } from './AgentTargetPicker.js';
import { errorMessage, type DesignClient } from './api.js';
import { CommentDeliveryActions, useCommentDeliveryMode } from './CommentDeliveryActions.js';
import { commentDeliveryModes } from './commentPoolCopy.js';
import { canSendCommentIntent, captureCommentIntent, type CommentSendIntent } from './commentSendIntent.js';
import { CommentTextarea } from './CommentTextarea.js';
import { localized } from './localizedCopy.js';
import { Button, Notice } from './primitives.js';
import { replyNeedsConfirmation, submitThreadReply } from './replySubmission.js';
import { AttachmentComposerStrip, AttachmentDraftPreviews, AttachmentUploadProblems, ReviewAttachmentFeedback, useReviewAttachmentInput } from './ReviewAttachments.js';
import { submitCommentOnEnter } from './submitCommentOnEnter.js';
import type { CommentPool } from './useCommentPool.js';
import type { ThreadReply } from './useThreadReplyDrafts.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

interface Props {
  client: DesignClient;
  workingCopyId: string;
  thread: Thread;
  reply: ThreadReply;
  delivery: AgentDelivery;
  pool?: CommentPool;
  actionBusy: boolean;
  scope: { active: boolean };
  onRefresh(thread: Thread): Promise<boolean>;
  reloadStatuses(): void;
  footerActions: ReactNode;
  children: ReactNode;
}

export function ThreadReplyComposer({ client, workingCopyId, thread, reply, delivery, pool, actionBusy, scope,
  onRefresh, reloadStatuses, footerActions, children }: Props) {
  const { language } = useWorkbenchLanguage();
  const modes = commentDeliveryModes[language];
  const formId = useId();
  const enabled = client.can('design_reply_comment');
  const selection = useCommentDeliveryMode(delivery, pool);
  const { draft } = reply;
  const media = useReviewAttachmentInput(client, reply.addFiles);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [error, setError] = useState('');
  const busy = actionBusy || draft.pending;
  const activeIntent = draft.submission?.intent ?? draft.queued;
  const hasDraft = enabled && Boolean(draft.text.trim() || draft.attachments.length || draft.submission || draft.uploads);
  const disabled = busy || Boolean(draft.queued) || draft.rejected.length > 0 || !hasDraft;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
    if (busy || !enabled || draft.queued) return;
    const intent = activeIntent ?? captureCommentIntent(selection.mode, delivery);
    if (!intent) return;
    if (submitter && submitter === document.activeElement) textarea.current?.focus({ preventScroll: true });
    if (!reply.queue(intent)) void save(intent);
  }

  async function save(intent: CommentSendIntent) {
    if (!enabled || !draft.submission && !canSendCommentIntent(intent, delivery, pool)) {
      reply.cancelIntent(localized('Выбранный способ отправки больше недоступен. Выберите другой способ и повторите попытку.'));
      return;
    }
    const submitted = reply.begin(intent, thread.threadVersion);
    if (!submitted) { if (draft.queued) reply.cancelIntent(); return; }
    setError('');
    let result: Awaited<ReturnType<typeof submitThreadReply>>;
    try {
      result = await submitThreadReply(client, submitted.submission);
    } catch (reason) {
      reply.finish(submitted.revision, errorMessage(reason), replyNeedsConfirmation(reason));
      return;
    }
    const { updated, message } = result;
    const savedIntent = submitted.submission.intent;
    try {
      if (savedIntent.mode === 'pool') await pool?.saved(updated, 'queue', message.id);
      if ('delivery' in savedIntent) void sendSavedThread(client, workingCopyId, updated.id, message.id, savedIntent.delivery).then(() => {
        if (scope.active) reloadStatuses();
      });
      media.resetPasteCounter();
      if (!await onRefresh(updated) && scope.active) {
        setError(localized('Изменение сохранено, но список обсуждений не обновлён. Обновите обсуждения перед продолжением.'));
      }
    } catch (reason) {
      if (scope.active) setError(errorMessage(reason));
    } finally {
      reply.finish(submitted.revision);
    }
  }
  const resume = useEffectEvent((intent: CommentSendIntent) => { void save(intent); });
  useEffect(() => {
    if (draft.queued && !draft.uploads && !draft.rejected.length && !busy) resume(draft.queued);
  }, [draft.queued, draft.uploads, draft.rejected.length, busy]);

  return <>
    {enabled && <form id={formId} data-review-composer
      aria-busy={draft.pending || Boolean(draft.queued && draft.uploads) || undefined}
      data-update-draft={draft.text || draft.uploads || draft.attachments.length || draft.rejected.length || draft.submission ? '' : undefined}
      onSubmit={submit} onPaste={busy ? undefined : media.onPaste} onDrop={busy ? undefined : media.onDrop}
      onDragOver={event => event.preventDefault()}>
      <AttachmentDraftPreviews attachments={draft.attachments} onChange={reply.setAttachments} disabled={busy} />
      <label className="comment-message-input thread-reply-line">
        <span className="comment-sr-only">{localized('Ответ в обсуждении')}</span>
        <CommentTextarea ref={textarea} sizing="reply" value={draft.text} maxLength={100000}
          disabled={actionBusy} readOnly={draft.pending}
          onChange={event => reply.setText(event.target.value)} onKeyDown={submitCommentOnEnter}
          placeholder={localized('Ответить…')} />
      </label>
      <AttachmentUploadProblems rejected={draft.rejected} disabled={busy || Boolean(draft.uploads)}
        onRetry={reply.retryRejected} onDiscard={reply.discardRejected} />
    </form>}
    <footer className="comment-composer-footer thread-detail-footer">
      <div className="thread-status-actions">
        {enabled && <AttachmentComposerStrip client={client} workingCopyId={workingCopyId} attachments={draft.attachments}
          onChange={reply.setAttachments} onAddFiles={reply.addFiles} uploading={draft.uploads > 0}
          disabled={busy} showPreviews={false} showFeedback={false} compact />}
        {footerActions}
      </div>
      <CommentDeliveryActions delivery={delivery} selection={selection} disabled={disabled}
        enabled={enabled} activeIntent={activeIntent} form={formId}>
        <Button type="submit" form={formId} disabled={disabled}>{modes.save}</Button>
      </CommentDeliveryActions>
    </footer>
    {enabled && <ReviewAttachmentFeedback uploading={draft.uploads > 0} />}
    {(error || draft.error) && <Notice error>{error || draft.error}</Notice>}
    {children}
  </>;
}
