import { browserUuid } from '../shared/browser-uuid.js';
import { useRef, useState } from 'react';
import type { CreateThreadInput } from '../contracts/review.js';
import { commentSubmissionId, drawingRecaptureRequired, isRejectedSubmission, submissionClockAhead, submissionClockDetails, submissionRejectionDetails } from '../contracts/comment-submission.js';
import type { ReviewImage } from '../contracts/review-image.js';
import { ApiError } from './ApiError.js';
import type { DesignClient } from './api.js';
import { commentSaveTimeoutMs, withCommentDeadline } from './commentDeadline.js';
import { localized } from './localizedCopy.js';
import { threadSchema } from './models.js';
import { confirmCommentAttachments } from './reviewAttachmentUpload.js';

export interface CommentSaveAttempt {
  readonly input: CreateThreadInput;
  readonly attachments: ReviewImage[];
  readonly autoAttachmentId?: string;
  outcome: 'pending' | 'unconfirmed' | 'rejected' | 'settled';
}

const submissionFloors = new WeakMap<DesignClient, Map<string, number>>();

function submissionTime(client: DesignClient, workingCopyId: string): number {
  return Math.max(client.serviceTime ?? Date.now(), submissionFloors.get(client)?.get(workingCopyId) ?? 0);
}

function updateSubmissionFloor(client: DesignClient, workingCopyId: string, minimum?: number) {
  if (minimum === undefined) return;
  const floors = submissionFloors.get(client) ?? new Map<string, number>();
  floors.set(workingCopyId, Math.max(floors.get(workingCopyId) ?? 0, minimum));
  submissionFloors.set(client, floors);
}

function outcomeUnknown(reason: unknown): boolean {
  if (!(reason instanceof ApiError)) return true;
  if (reason.status !== undefined && reason.status >= 500) return true;
  if (reason.status === 404 || reason.code === 'invalid_response' || reason.code === 'service_unavailable') return true;
  return reason.status === undefined && reason.code !== 'operation_forbidden';
}

export function useCommentCreation(client: DesignClient, restoredAttempt?: CommentSaveAttempt) {
  const previous = useRef(restoredAttempt?.outcome === 'unconfirmed' ? restoredAttempt : undefined);
  const [retry, setRetry] = useState(previous.current);
  const [captureGeneration, refreshCapture] = useState(0);
  function prepare(input?: Omit<CreateThreadInput, 'submissionId'>, attachments: ReviewImage[] = [], autoAttachmentId?: string) {
    const recovering = previous.current?.outcome === 'unconfirmed' ? previous.current : undefined;
    const attempt = recovering ?? (input && {
      input: structuredClone({ ...input, submissionId: commentSubmissionId(browserUuid(), submissionTime(client, input.workingCopyId)) }),
      attachments: [...attachments], autoAttachmentId, outcome: 'pending' as const,
    });
    if (!attempt) return;
    attempt.outcome = 'pending';
    previous.current = attempt;
    return {
      attempt,
      async save() {
        try {
          const thread = await withCommentDeadline(commentSaveTimeoutMs, signal =>
            client.operation('design_create_comment', attempt.input, threadSchema, signal));
          if (!confirmCommentAttachments(attempt.attachments, thread.messages[0]?.attachments ?? [])) {
            throw new ApiError('invalid_response', 'Comment attachment receipt differs from the submitted images');
          }
          attempt.outcome = 'settled';
          setRetry(undefined);
          return thread;
        } catch (reason) {
          const rejected = reason instanceof ApiError && isRejectedSubmission(reason.code) ? reason.code : undefined;
          const deleted = reason instanceof ApiError && reason.code === 'submission_deleted';
          const clock = reason instanceof ApiError && reason.status === 400 && reason.code === submissionClockAhead
            ? submissionClockDetails(reason.details) : undefined;
          const retired = Boolean(rejected || clock?.retired);
          const unconfirmed = !deleted && !retired && (Boolean(recovering) || outcomeUnknown(reason));
          if (clock) updateSubmissionFloor(client, attempt.input.workingCopyId, clock.nextSubmissionTime);
          attempt.outcome = retired ? 'rejected' : unconfirmed ? 'unconfirmed' : 'settled';
          setRetry(unconfirmed ? attempt : undefined);
          if (unconfirmed) {
            throw new ApiError('comment_save_timeout', localized('Сервис не подтвердил сохранение. Повторите отправку.'));
          }
          if (retired) {
            previous.current = undefined;
            refreshCapture(generation => generation + 1);
          }
          if (rejected && reason instanceof ApiError) {
            const details = submissionRejectionDetails(reason.details);
            updateSubmissionFloor(client, attempt.input.workingCopyId, details?.nextSubmissionTime);
            let text = localized('Комментарий не сохранён. Черновик можно отредактировать и отправить снова.');
            if (rejected === drawingRecaptureRequired) text = localized('Снимки слоёв обновляются. Текст и вложения сохранены в черновике.');
            if (details?.reason === 'snapshot_unavailable') text = localized('Снимок макета недоступен. Обновите предпросмотр и отправьте черновик снова.');
            throw new ApiError(rejected, text, details, reason.status);
          }
          if (clock) {
            previous.current = undefined;
            throw new ApiError(submissionClockAhead, localized('Время браузера отличается от времени сервиса. Повторите отправку.'), clock);
          }
          throw reason;
        }
      },
    };
  }
  return { retry, prepare, captureGeneration };
}
