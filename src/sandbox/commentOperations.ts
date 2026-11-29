import {
  commentQuerySchema, createThreadInputSchema, deleteThreadInputSchema, replyThreadInputSchema,
  setThreadStatusInputSchema, type Thread,
} from "../contracts/review.js";
import { ApiError } from "../ui/ApiError.js";
import type { Comments } from "../ui/models.js";
import { sandboxArtboardView } from "./previewLocation.js";
import { missingSandboxItem, type SandboxState } from "./SandboxState.js";

export function commentOperations(state: SandboxState) {
  const threads = new Map<string, Thread>();
  function threadFor(id: string, expected: number): Thread {
    const thread = threads.get(id) ?? missingSandboxItem();
    if (expected !== thread.threadVersion) {
      throw new ApiError("thread_conflict", "The discussion has changed.");
    }
    return thread;
  }

  const message = (body: string) => ({ id: "message-" + crypto.randomUUID(), author: "human" as const, body, createdAt: new Date().toISOString() });
  function update(thread: Thread, fields: Partial<Pick<Thread, "status" | "messages">>): Thread {
    const next = { ...thread, ...fields, threadVersion: thread.threadVersion + 1, updatedAt: new Date().toISOString() };
    threads.set(next.id, next);
    return next;
  }

  return {
    design_list_comments(raw: unknown): Comments {
      const query = commentQuerySchema.parse(raw);
      const visible = [...threads.values()].filter(thread =>
        (!query.threadId || thread.id === query.threadId) &&
        (!query.artboardId || thread.target.artboardId === query.artboardId) &&
        (!query.status || thread.status === query.status) &&
        state.topology.artboards.some(({ value }) =>
          value.id === thread.target.artboardId && (!query.pageId || value.pageId === query.pageId)),
      );
      return {
        ...state.scope,
        threads: visible.map(thread => ({
          thread,
          anchorStatus: {
            status: "exact", anchor: thread.target, rect: thread.target.rect, renderId: thread.observed.renderId,
          },
        })),
        coverage: { complete: true, known: visible.length, unknown: 0, warnings: [] },
        warnings: [],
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
        schemaVersion: 1, id: "thread-" + crypto.randomUUID(), projectId: state.scope.projectId,
        status: "open", threadVersion: 1, target: input.target, observed,
        changeScope: input.changeScope ?? { kind: "artboard", artboardId: input.target.artboardId },
        messages: [message(input.body)], createdAt: now, updatedAt: now, drawingGeometry: input.drawingGeometry,
      };
      threads.set(thread.id, thread);
      return thread;
    },
    design_reply_comment(raw: unknown) {
      const input = replyThreadInputSchema.parse(raw);
      const thread = threadFor(input.threadId, input.expectedThreadVersion);
      return update(thread, { messages: [...thread.messages, message(input.body)] });
    },
    design_set_comment_status(raw: unknown) {
      const input = setThreadStatusInputSchema.parse(raw);
      return update(threadFor(input.threadId, input.expectedThreadVersion), { status: input.status });
    },
    design_delete_comment(raw: unknown) {
      const input = deleteThreadInputSchema.parse(raw);
      threadFor(input.threadId, input.expectedThreadVersion);
      threads.delete(input.threadId);
      return { deleted: true };
    },
  };
}
