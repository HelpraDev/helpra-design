import { submittedReplyId, type ReplyThreadInput, type Thread } from '../contracts/review.js';
import { missingStagedAttachmentsSchema, type ReviewImage } from '../contracts/review-image.js';
import { ApiError } from './ApiError.js';
import type { DesignClient } from './api.js';
import { commentSaveTimeoutMs, withCommentDeadline } from './commentDeadline.js';
import type { CommentSendIntent } from './commentSendIntent.js';
import { localized } from './localizedCopy.js';
import { threadSchema } from './models.js';
import { confirmCommentAttachments, restageDraftAttachments } from './reviewAttachmentUpload.js';

export interface ReplySubmission {
  input: ReplyThreadInput & { replySubmissionId: string };
  attachments: ReviewImage[];
  intent: CommentSendIntent;
}

export async function submitThreadReply(client: DesignClient, { input, attachments }: ReplySubmission) {
  const submit = (): Promise<Thread> => withCommentDeadline(commentSaveTimeoutMs, signal =>
    client.operation('design_reply_comment', input, threadSchema, signal));
  const updated = await submit().catch(async (reason: unknown) => {
    if (client.identity?.mode !== 'external' || !(reason instanceof ApiError) || reason.status !== 404 || reason.code !== 'missing_reference') throw reason;
    const missing = missingStagedAttachmentsSchema.safeParse(reason.details);
    if (!missing.success) throw reason;
    const renew = missing.data.stagedAttachmentIds.map(id => attachments.find(image => image.attachmentId === id));
    if (!renew.every(image => image?.url.startsWith(`data:${image.mimeType};base64,`))) throw reason;
    await restageDraftAttachments(client, input.workingCopyId, renew.filter(image => image !== undefined));
    return submit();
  });
  const message = updated.id === input.threadId && updated.messages.find(item => item.id === submittedReplyId(input.replySubmissionId));
  if (!message || message.body !== input.body || !confirmCommentAttachments(attachments, message.attachments ?? [])) {
    throw new ApiError('invalid_response', localized('Сервис не подтвердил ответ. Повторите отправку.'));
  }
  return { updated, message };
}

export function replyNeedsConfirmation(reason: unknown): boolean {
  return !(reason instanceof ApiError) || reason.code === 'invalid_response' || reason.status === undefined || reason.status >= 500;
}
