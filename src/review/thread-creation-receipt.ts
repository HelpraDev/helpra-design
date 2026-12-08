import { createHash } from 'node:crypto';
import { DesignError } from '../contracts/common.js';
import { commentSubmissionTime, type SubmissionRejection } from '../contracts/comment-submission.js';
import type { CreateThreadInput, ReviewActor, Thread, ThreadCreationIdentity } from '../contracts/review.js';
import type { ReviewStore } from './storage.js';
import { checkSubmissionRejection, recordSubmissionRejection, type SubmissionReadMode } from './thread-rejections.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const tombstone = (threadId: string) => threadId + '.deleted.json';

export function approvalCreationReceipt(approval: ThreadCreationIdentity) {
  return {
    threadId: 'thread_approval_' + approval.key, messageId: 'message_approval_' + approval.key,
    key: 'approvalNote' as const, directory: 'approval-comments', record: { ...approval },
  };
}

export function browserCreationReceipt(input: CreateThreadInput, actor: ReviewActor, ownerId?: string) {
  if (!input.submissionId) return;
  const key = digest([actor, ownerId, input.submissionId]);
  return {
    threadId: 'thread_submission_' + key, messageId: 'message_submission_' + key,
    key: 'commentSubmission' as const, directory: 'comment-submissions', record: { fingerprint: digest(input) },
    owner: digest([ownerId]),
    legacyQuotaOwners: [digest(['human', ownerId]), digest(['agent', ownerId])],
    submittedAt: commentSubmissionTime(input.submissionId),
  };
}

type CreationReceipt = ReturnType<typeof approvalCreationReceipt> | NonNullable<ReturnType<typeof browserCreationReceipt>>;

export async function findCreatedThread(store: ReviewStore,
  input: { workingCopyId: string; target: Pick<CreateThreadInput['target'], 'artboardId'> }, receipt: CreationReceipt,
  get: (workingCopyId: string, threadId: string) => Promise<Thread>, mode: SubmissionReadMode = 'confirm') {
  const { workingCopyId } = input;
  const { threadId, messageId, key, directory, record } = receipt;
  const thread = await get(workingCopyId, threadId).catch(error => {
    if (error instanceof DesignError && error.code === 'missing_reference') return undefined;
    throw error;
  });
  if (thread) {
    const provenance = thread.extensions?.[key];
    if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance) ||
        provenance.fingerprint !== record.fingerprint || thread.target.artboardId !== input.target.artboardId ||
        thread.messages[0]?.id !== messageId) {
      throw new DesignError('operation_conflict', key === 'approvalNote'
        ? 'Approval discussion already has another source' : 'Comment submission already has another source');
    }
    return thread;
  }
  const deleted = await store.optional(workingCopyId, directory, tombstone(threadId));
  if (deleted) {
    if (key === 'approvalNote') throw new DesignError('missing_reference', 'The approval discussion was deleted');
    if (typeof deleted === 'object' && 'artboardId' in deleted && 'fingerprint' in deleted &&
        (deleted.artboardId !== input.target.artboardId || deleted.fingerprint !== record.fingerprint)) {
      throw new DesignError('operation_conflict', 'Comment submission already has another source');
    }
    throw new DesignError('submission_deleted', 'The saved discussion was deleted');
  }
  if (key === 'commentSubmission') await checkSubmissionRejection(store, workingCopyId, receipt, mode);
  return undefined;
}

export function sealRejectedSubmission(store: ReviewStore, workingCopyId: string,
  receipt: NonNullable<ReturnType<typeof browserCreationReceipt>>, rejection: SubmissionRejection) {
  return recordSubmissionRejection(store, workingCopyId, receipt, rejection);
}

export async function markCreatedThreadDeleted(store: ReviewStore, workingCopyId: string, thread: Thread) {
  const submission = thread.extensions?.commentSubmission;
  const directory = thread.id.startsWith('thread_approval_') && thread.extensions?.approvalNote ? 'approval-comments'
    : thread.id.startsWith('thread_submission_') && submission ? 'comment-submissions' : undefined;
  if (!directory) return;
  const evidence = directory === 'comment-submissions' && submission && typeof submission === 'object' && !Array.isArray(submission)
    ? { artboardId: thread.target.artboardId, fingerprint: submission.fingerprint } : {};
  await store.write(workingCopyId, directory, tombstone(thread.id), JSON.stringify({ deleted: true, ...evidence }));
}
