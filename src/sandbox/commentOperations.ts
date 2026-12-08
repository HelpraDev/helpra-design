import { browserUuid } from '../shared/browser-uuid.js';
import { commentAttribution } from '../contracts/comment-author.js';
import { commentListPage, commentQueryKey } from '../contracts/comment-list-page.js';
import {
  commentQuerySchema, createThreadInputSchema, deleteThreadInputSchema, replyThreadInputSchema,
  setThreadStatusInputSchema, submittedReplyId, type Thread,
} from "../contracts/review.js";
import { ApiError } from "../ui/ApiError.js";
import { MAX_REVIEW_IMAGE_BYTES, uploadReviewImageSchema, type ReviewImage } from "../contracts/review-image.js";
import type { Comments } from "../ui/models.js";
import { sandboxArtboardView } from "./previewLocation.js";
import { missingSandboxItem, type SandboxState } from "./SandboxState.js";

export function commentOperations(state: SandboxState) {
  const threads = new Map<string, Thread>();
  const replyReceipts = new Map<string, string>();
  const images = new Map<string, ReviewImage>();
  const attachments = (ids: string[] = []) => [...new Set(ids)].map(id => images.get(id) ?? missingSandboxItem());
  function threadFor(id: string, expected: number): Thread {
    const thread = threads.get(id) ?? missingSandboxItem();
    if (expected !== thread.threadVersion) {
      throw new ApiError("thread_conflict", "The discussion has changed.");
    }
    return thread;
  }

  const message = (body: string) => ({ id: "message-" + browserUuid(), author: "human" as const, body, createdAt: new Date().toISOString() });
  function update(thread: Thread, fields: Partial<Pick<Thread, "status" | "messages">>): Thread {
    const next = { ...thread, ...fields, threadVersion: thread.threadVersion + 1, updatedAt: new Date().toISOString() };
    threads.set(next.id, next);
    return next;
  }

  return {
    async design_upload_review_attachment(raw: unknown): Promise<ReviewImage> {
      const { fileName, mimeType, base64 } = uploadReviewImageSchema.parse(raw);
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      if (!bytes.length || bytes.length > MAX_REVIEW_IMAGE_BYTES) throw new ApiError('invalid_input', 'Invalid review image size.');
      const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
      const id = 'att_' + sha256;
      const saved = images.get(id);
      if (saved) return saved;
      const image = { id, attachmentId: id, fileName, mimeType, byteLength: bytes.length, sha256,
        url: `data:${mimeType};base64,${base64}`, resourceUri: `helpra-design://resources/${id}` };
      images.set(id, image);
      return image;
    },
    design_list_comments(raw: unknown): Comments {
      const query = commentQuerySchema.parse(raw);
      const canvasPages = query.canvasId ? new Set(state.topology.pages.filter(({ value }) =>
        value.canvasId === query.canvasId,
      ).map(({ value }) => value.id)) : undefined;
      const visible = [...threads.values()].filter(thread =>
        (!query.threadId || thread.id === query.threadId) &&
        (!query.artboardId || thread.target.artboardId === query.artboardId) &&
        state.topology.artboards.some(({ value }) =>
          value.id === thread.target.artboardId &&
          (!query.pageId || value.pageId === query.pageId) &&
          (!canvasPages || canvasPages.has(value.pageId))),
      );
      const { page, total, nextCursor, resolvedCount } = commentListPage(query, visible, commentQueryKey(query), {
        unpaginatedByDefault: true, stableCursor: true,
      });
      return {
        ...state.scope,
        threads: page.map(thread => ({
          thread,
          anchorStatus: {
            status: "exact", anchor: thread.target, rect: thread.target.rect, renderId: thread.observed.renderId,
          },
        })),
        coverage: { complete: true, known: total, unknown: 0, warnings: [] },
        warnings: [],
        nextCursor, resolvedCount,
      };
    },
    design_create_comment(raw: unknown): Thread {
      const input = createThreadInputSchema.parse(raw);
      const board = state.board(input.target.artboardId);
      const observed = input.observed.renderId ? input.observed : { ...input.observed, background: board.background };
      if (!observed.renderId) {
        state.checkRevision(observed.contentRevision);
        if (input.drawingGeometry?.layers.some(layer => sandboxArtboardView(state.board(layer.artboardId)) !== "empty")) {
          throw new ApiError("validation_stale", "A ready render is required to comment on a populated artboard.");
        }
      }
      const now = new Date().toISOString();
      const thread: Thread = {
        schemaVersion: 1, id: "thread-" + browserUuid(), projectId: state.scope.projectId,
        status: "open", threadVersion: 1, target: input.target, observed,
        changeScope: input.changeScope ?? { kind: "artboard", artboardId: input.target.artboardId },
        messages: [{ ...message(input.body), ...commentAttribution(input, 'human'), attachments: attachments(input.attachmentIds) }], createdAt: now, updatedAt: now,
        drawingGeometry: input.drawingGeometry, drawingAttachmentId: input.drawingAttachmentId,
      };
      threads.set(thread.id, thread);
      return thread;
    },
    design_reply_comment(raw: unknown) {
      const input = replyThreadInputSchema.parse(raw);
      const id = input.replySubmissionId && submittedReplyId(input.replySubmissionId);
      const key = id && `${input.threadId}:${id}`;
      const receipt = key && replyReceipts.get(key);
      if (receipt) {
        if (receipt !== JSON.stringify(input)) throw new ApiError('operation_conflict', 'Reply submission ID has already been used');
        return threads.get(input.threadId) ?? missingSandboxItem();
      }
      const thread = threadFor(input.threadId, input.expectedThreadVersion);
      const reply = { ...message(input.body), ...(id && { id }), ...commentAttribution(input, 'human'), attachments: attachments(input.attachmentIds) };
      const saved = update(thread, { messages: [...thread.messages, reply] });
      if (key) replyReceipts.set(key, JSON.stringify(input));
      return saved;
    },
    design_set_comment_status(raw: unknown) {
      const input = setThreadStatusInputSchema.parse(raw);
      const thread = threadFor(input.threadId, input.expectedThreadVersion);
      if (input.scope) {
        const scope = input.scope;
        state.checkRevision(scope.expectedRevision);
        const board = state.topology.artboards.find(({ value }) => value.id === thread.target.artboardId)?.value;
        const page = board && state.topology.pages.find(({ value }) => value.id === board.pageId)?.value;
        if (!page || ("pageId" in scope ? page.id !== scope.pageId : page.canvasId !== scope.canvasId)) {
          throw new ApiError("source_conflict", "The discussion artboard is outside the selected page or canvas.");
        }
      }
      return update(thread, { status: input.status });
    },
    design_delete_comment(raw: unknown) {
      const input = deleteThreadInputSchema.parse(raw);
      threadFor(input.threadId, input.expectedThreadVersion);
      threads.delete(input.threadId);
      return { deleted: true };
    },
  };
}
