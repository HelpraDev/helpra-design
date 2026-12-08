import { replyDeliveryConflict, type CommentPoolRequest, type ReplyDeliveryRef } from '../../contracts/comment-pool.js';
import { DesignError } from '../../contracts/common.js';
import type { ReviewService, Thread } from '../../contracts/review.js';
import type { AgentCommentDispatchPayload, AgentCommentPool } from '../../embed/types.js';
import { isEmptySketch } from '../../project/artboard-source.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { messageOwner } from '../../review/message-owner.js';
import { artboardLink } from '../../shared/artboard-links.js';
import { canvasTaskTargets } from './canvas-task.js';
import { commentAttachments, dispatchPayloadSchema, inlineImageBytes, MAX_DISPATCH_IMAGE_BYTES } from './payload.js';

type Scope = Pick<CommentPoolRequest, 'threads' | 'canvasId' | 'expectedRevision'>;

export function pooledReplies(payload: AgentCommentDispatchPayload): ReplyDeliveryRef[] {
  return payload.commentPool?.artboards.flatMap(({ threads }) => threads.flatMap(({ threadId, replies }) =>
    replies?.map(({ messageId }) => ({ threadId, messageId })) ?? [])) ?? [];
}

export function replyAlreadyReserved() {
  return new DesignError(replyDeliveryConflict, 'A reply is already being delivered or may have reached the agent.');
}

function selectedMessages(thread: Thread, ref: Scope['threads'][number], ownerId?: string) {
  const [first, ...replies] = thread.messages;
  const root = ref.includeRoot === false ? undefined : first;
  const selected = (ref.replyIds ?? []).map(id => replies.find(reply => reply.id === id));
  for (const message of [...(ref.includeRoot === false ? [] : [root]), ...selected]) {
    if (message?.author !== 'human' || ownerId && messageOwner(thread, message.id) !== ownerId) {
      throw new DesignError('missing_reference', 'The queued comment is unavailable.');
    }
  }
  return { root, replies: selected.filter(message => message !== undefined) };
}

async function readPool(workspace: ProjectWorkspace, review: ReviewService, copy: string, scope: Scope, ownerId?: string) {
  const comments = [];
  for (const ref of scope.threads) {
    const thread = await review.getThread(copy, ref.threadId);
    const messages = selectedMessages(thread, ref, ownerId);
    if (thread.threadVersion !== ref.expectedThreadVersion || thread.status === 'resolved') {
      throw new DesignError('thread_conflict', 'A queued discussion has changed.');
    }
    comments.push({ thread, ...messages });
  }
  const boards = new Set(comments.map(({ thread }) => thread.target.artboardId));
  const drawingBoards = comments.flatMap(({ thread }) => thread.drawingGeometry?.layers.map(layer => layer.artboardId) ?? []);
  const { reader, manifest, contentRevision, targets } = await canvasTaskTargets(workspace, copy,
    [...new Set([...boards, ...drawingBoards])], scope.expectedRevision);
  if (targets.some(({ screen }) => screen.canvasId !== scope.canvasId)) {
    throw new DesignError('source_conflict', 'A queued discussion is outside the selected canvas.');
  }
  return { reader, manifest, contentRevision, comments, targets: targets.filter(({ screen }) => boards.has(screen.artboardId)) };
}

export async function verifyCommentPool(workspace: ProjectWorkspace, review: ReviewService, copy: string, payload: AgentCommentDispatchPayload, ownerId?: string) {
  const pool = payload.commentPool;
  if (!pool) return;
  const { comments } = await readPool(workspace, review, copy, {
    canvasId: pool.canvasId, expectedRevision: payload.project.contentRevision,
    threads: pool.artboards.flatMap(({ threads }) => threads.map(thread => ({
      threadId: thread.threadId, expectedThreadVersion: thread.threadVersion,
      ...(thread.messageId ? {} : { includeRoot: false as const }),
      ...(thread.replies ? { replyIds: thread.replies.map(reply => reply.messageId) } : {}),
    }))),
  }, ownerId);
  const savedRoots = new Map(comments.map(({ thread, root }) => [thread.id, root?.id]));
  if (pool.artboards.some(({ threads }) => threads.some(thread => savedRoots.get(thread.threadId) !== thread.messageId))) {
    throw new DesignError('thread_conflict', 'A queued discussion has changed.');
  }
}

type ArtboardGroup = AgentCommentPool['artboards'][number];

function attachmentLinks(attachments: AgentCommentDispatchPayload['comment']['attachments']) {
  return attachments?.map(({ dataBase64: _data, ...attachment }) => attachment);
}

function poolText(pool: AgentCommentPool): string {
  const metadata = { ...pool, artboards: pool.artboards.map(({ artboard, threads }) => ({
    artboard, threads: threads.map(({ attachments, replies, ...thread }) => ({
      ...thread, attachments: attachmentLinks(attachments),
      replies: replies?.map(reply => ({ ...reply, attachments: attachmentLinks(reply.attachments) })),
    })),
  })) };
  // Legacy hosts use the plain comment text. It carries the same grouped data and resource links.
  const text = ['**Helpra Design · Comments**', '', '```json', JSON.stringify(metadata), '```'].join('\n');
  if (Buffer.byteLength(text, 'utf8') > 100_000) throw new DesignError('invalid_input', 'The comment pool exceeds the delivery budget.');
  return text;
}

export async function commentPoolPayload(options: {
  workspace: ProjectWorkspace; review: ReviewService; origin: string;
  workingCopyId: string; input: CommentPoolRequest; dispatchId: string; host: AgentCommentDispatchPayload['host']; ownerId?: string;
}): Promise<ReturnType<typeof dispatchPayloadSchema.parse>> {
  const { workspace, review, origin, workingCopyId, input, dispatchId, host, ownerId } = options;
  const { reader, manifest, contentRevision, comments, targets } = await readPool(workspace, review, workingCopyId, input, ownerId);
  const groups = new Map(targets.map(({ board, screen }): [string, ArtboardGroup] => [screen.artboardId, {
    artboard: { ...screen, viewport: board.viewport, theme: board.theme,
      isEmptySketch: isEmptySketch(reader, board.entrypoint.path), isReference: Boolean(board.reference?.enabled) },
    threads: [],
  }]));
  const { targetRef } = input.destination;
  let remaining = MAX_DISPATCH_IMAGE_BYTES;
  async function prepareMessage(message: Thread['messages'][number]) {
    const attachments = await commentAttachments(review, origin, message, remaining);
    remaining -= inlineImageBytes({ attachments });
    return { messageId: message.id, text: message.body, attachments };
  }
  for (const { thread, root, replies } of comments) {
    const group = groups.get(thread.target.artboardId);
    if (!group) throw new DesignError('missing_reference', 'A queued discussion has no artboard.');
    const link = new URL(artboardLink(new URL('/', origin).href, { workingCopyId, ...group.artboard }));
    link.searchParams.set('threadId', thread.id);
    const primary = root ? await prepareMessage(root) : undefined;
    const preparedReplies = [];
    for (const reply of replies) preparedReplies.push(await prepareMessage(reply));
    const drawingGeometry = root ? thread.drawingGeometry : undefined;
    group.threads.push({
      threadId: thread.id, threadVersion: thread.threadVersion, anchor: { ...thread.target },
      hasPencilDrawing: Boolean(drawingGeometry), drawingGeometry,
      ...(root && thread.drawingAttachmentId ? { drawingAttachmentId: thread.drawingAttachmentId } : {}),
      ...primary, ...(preparedReplies.length ? { replies: preparedReplies } : {}),
      deepLink: link.href, observedRevision: thread.observed.contentRevision,
      viewport: thread.observed.viewport, scroll: thread.observed.scroll,
    });
  }
  const artboards = [...groups.values()];
  const first = artboards[0];
  if (!first?.threads[0]) throw new DesignError('invalid_input', 'Choose at least one discussion.');
  const commentPool = { canvasId: input.canvasId, artboards };
  return dispatchPayloadSchema.parse({
    schemaVersion: 1, dispatchId, host, targetAgentId: targetRef,
    project: { projectId: manifest.projectId, workingCopyId, name: manifest.name, contentRevision },
    artboard: first.artboard, deepLink: first.threads[0].deepLink, commentPool,
    comment: { threadId: 'comment-pool-' + input.operationId, threadVersion: 1, text: poolText(commentPool), anchor: {}, hasPencilDrawing: false },
  });
}
