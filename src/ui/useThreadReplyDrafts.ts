import { browserUuid } from '../shared/browser-uuid.js';
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ReviewImage } from "../contracts/review-image.js";
import { errorMessage, type DesignClient } from "./api.js";
import type { CommentSendIntent } from "./commentSendIntent.js";
import type { Comments } from "./models.js";
import { removedReplyDrafts } from "./commentState.js";
import { mergeRejectedReviewFiles, uploadReviewFiles, type RejectedReviewFile } from "./reviewAttachmentUpload.js";
import type { ReplySubmission } from "./replySubmission.js";

interface ReplyDraft {
  text: string;
  attachments: ReviewImage[];
  revision: number;
  pending: boolean;
  uploads: number;
  rejected: RejectedReviewFile[];
  queued?: CommentSendIntent;
  submission?: ReplySubmission;
  error: string;
}

const emptyDraft: ReplyDraft = {
  text: "", attachments: [], revision: 0, pending: false, uploads: 0, rejected: [], error: "",
};

interface UploadQueue {
  tail: Promise<void>;
  controller: AbortController;
}

export function useThreadReplyDrafts(client: DesignClient, workingCopyId: string, comments: Comments | null,
  deletedCommentIds: ReadonlySet<string>) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, ReplyDraft>>(() => new Map());
  const latest = useRef(drafts);
  const revision = useRef(0);
  const queues = useRef(new Map<string, UploadQueue>());
  const publish = useCallback((next: ReadonlyMap<string, ReplyDraft>) => {
    latest.current = next;
    setDrafts(next);
  }, []);

  const stopUploads = useCallback((id: string) => {
    queues.current.get(id)?.controller.abort();
    queues.current.delete(id);
  }, []);

  useLayoutEffect(() => {
    if (!latest.current.size) return;
    const removed = removedReplyDrafts(latest.current.keys(), comments, deletedCommentIds);
    if (!removed.length) return;
    const next = new Map(latest.current);
    for (const id of removed) {
      stopUploads(id);
      next.delete(id);
    }
    publish(next);
  }, [comments, deletedCommentIds, publish, stopUploads]);

  useLayoutEffect(() => () => {
    for (const id of queues.current.keys()) stopUploads(id);
  }, [stopUploads]);

  function read(id: string) {
    return latest.current.get(id) ?? emptyDraft;
  }

  function replace(id: string, draft?: ReplyDraft) {
    if (latest.current.get(id) === draft) return;
    const next = new Map(latest.current);
    if (draft) next.set(id, draft);
    else next.delete(id);
    publish(next);
  }

  function edit(id: string, changes: Pick<ReplyDraft, "text"> | Pick<ReplyDraft, "attachments">) {
    const old = read(id);
    if (old.pending) return;
    replace(id, { ...old, ...changes, revision: ++revision.current, error: "" });
  }

  function queue(id: string, intent: CommentSendIntent) {
    const old = read(id);
    if (old.pending || old.queued) return false;
    if (!old.uploads && !old.rejected.length) return false;
    replace(id, { ...old, queued: intent, error: '' });
    return true;
  }

  function begin(id: string, intent: CommentSendIntent = { mode: 'save' }, version = 1) {
    const old = read(id);
    if (old.pending || old.uploads || old.rejected.length || (!old.submission && !old.text.trim() && !old.attachments.length)) return;
    const submission: ReplySubmission = old.submission ?? {
      input: { workingCopyId, threadId: id, expectedThreadVersion: version, body: old.text.trim(), replySubmissionId: browserUuid(),
        ...(old.attachments.length && { attachmentIds: old.attachments.map(image => image.attachmentId) }) },
      attachments: old.attachments, intent: old.queued ?? intent,
    };
    const submitted = { ...old, submission, queued: undefined, pending: true, revision: ++revision.current, error: "" };
    replace(id, submitted);
    return submitted;
  }

  function finish(id: string, submittedRevision: number, error?: string, uncertain = false) {
    const draft = read(id);
    if (!draft.pending || draft.revision !== submittedRevision) return;
    if (error !== undefined) {
      replace(id, { ...draft, pending: false, error, submission: uncertain ? draft.submission : undefined });
      return;
    }
    const text = draft.text.trim() === draft.submission?.input.body ? '' : draft.text;
    const savedIds = new Set(draft.submission?.input.attachmentIds);
    const attachments = draft.attachments.filter(image => !savedIds.has(image.attachmentId));
    replace(id, text || attachments.length ? { ...draft, text, attachments, pending: false, submission: undefined, error: '' } : undefined);
  }

  async function addFiles(id: string, files: readonly File[]) {
    const old = read(id);
    if (!files.length || old.pending || !client.can("design_upload_review_attachment")) return;
    const queue = queues.current.get(id) ?? { tail: Promise.resolve(), controller: new AbortController() };
    queues.current.set(id, queue);
    replace(id, { ...old, uploads: old.uploads + 1 });
    const { signal } = queue.controller;
    queue.tail = queue.tail.then(async () => {
      if (signal.aborted) return;
      const result = await uploadReviewFiles(client, workingCopyId, files, { existing: read(id).attachments, signal,
        keepDraftPreview: client.identity?.mode === 'external' })
        .catch(reason => ({ uploaded: [], rejected: files.map(file => ({ file, reason: 'upload' as const, message: errorMessage(reason) })) }));
      if (signal.aborted) return;
      const current = read(id);
      const images = [...current.attachments, ...result.uploaded];
      const attachments = [...new Map(images.map(image => [image.attachmentId, image])).values()];
      const uploads = current.uploads - 1;
      replace(id, { ...current, attachments, uploads,
        rejected: mergeRejectedReviewFiles(current.rejected, result.rejected, attachments, files), revision: ++revision.current });
      if (uploads === 0) queues.current.delete(id);
    });
    await queue.tail;
  }

  return {
    forThread: (id: string) => ({
      draft: drafts.get(id) ?? emptyDraft,
      setText: (text: string) => edit(id, { text }),
      setAttachments: (attachments: ReviewImage[]) => edit(id, { attachments }),
      addFiles: (files: readonly File[]) => addFiles(id, files),
      queue: (intent: CommentSendIntent) => queue(id, intent),
      begin: (intent?: CommentSendIntent, version?: number) => begin(id, intent, version),
      finish: (submittedRevision: number, error?: string, uncertain?: boolean) => finish(id, submittedRevision, error, uncertain),
      cancelIntent: (error?: string) => { const old = read(id); replace(id, { ...old, queued: undefined, error: error ?? '' }); },
      retryRejected: () => { void addFiles(id, read(id).rejected.map(item => item.file)); },
      discardRejected: () => { const old = read(id); replace(id, { ...old, rejected: [] }); },
      clear: () => { stopUploads(id); replace(id); },
    }),
  };
}

export type ThreadReply = ReturnType<ReturnType<typeof useThreadReplyDrafts>["forThread"]>;
