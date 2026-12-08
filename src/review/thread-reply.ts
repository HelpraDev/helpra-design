import { createHash, randomUUID } from 'node:crypto';
import { commentAttribution } from '../contracts/comment-author.js';
import { DesignError } from '../contracts/design-error.js';
import type { WorkspaceService } from '../contracts/project.js';
import { replyThreadInputSchema, submittedReplyId, type ReplyThreadInput, type ReviewActor, type Thread } from '../contracts/review.js';
import { recordMessageOwner } from './message-owner.js';
import { reviewProject, type ReviewProject } from './project.js';
import type { ReviewImages } from './review-images.js';
import type { ReviewStore } from './storage.js';

function fingerprint(input: ReplyThreadInput, actor: ReviewActor, ownerId?: string): string {
  return createHash('sha256').update(JSON.stringify([actor, ownerId, input])).digest('hex');
}

function replyReceipts(thread: Thread) {
  const stored = thread.extensions?.replyReceipts;
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
}

export function hasReplyReceipt(thread: Thread, input: ReplyThreadInput, actor: ReviewActor, ownerId?: string): boolean {
  if (!input.replySubmissionId) return false;
  const id = submittedReplyId(input.replySubmissionId);
  const existing = thread.messages.some(message => message.id === id);
  if (existing && replyReceipts(thread)[id] !== fingerprint(input, actor, ownerId)) {
    throw new DesignError('operation_conflict', 'Reply submission ID has already been used');
  }
  return existing;
}

export async function writeThreadReply(raw: ReplyThreadInput, actor: ReviewActor, ownerId: string | undefined, ports: {
  workspace: WorkspaceService;
  images: ReviewImages;
  store: ReviewStore;
  getThread(workingCopyId: string, threadId: string, project: ReviewProject): Promise<Thread>;
  save(workingCopyId: string, thread: Thread, project: ReviewProject): Promise<Thread>;
  onReplied(workingCopyId: string, thread: Thread): void;
}): Promise<Thread> {
  if (actor !== 'human' && actor !== 'agent') throw new DesignError('forbidden', 'A trusted author role is required');
  const parsed = replyThreadInputSchema.safeParse(raw);
  if (!parsed.success) throw new DesignError('invalid_input', 'Invalid reply input');
  const input = parsed.data;
  const { workingCopyId, threadId } = input;
  const project = await reviewProject(ports.workspace, workingCopyId);
  const { saved, replay } = await ports.store.forProject(project).locked(workingCopyId, threadId, async () => {
    const thread = await ports.getThread(workingCopyId, threadId, project);
    if (hasReplyReceipt(thread, input, actor, ownerId)) return { saved: thread, replay: true };
    const updated = await prepareThreadReply(input, actor, ownerId, ports.images, project, thread);
    await reviewProject(ports.workspace, workingCopyId);
    return { saved: await ports.save(workingCopyId, updated, project), replay: false };
  });
  if (!replay) ports.onReplied(workingCopyId, saved);
  return saved;
}

async function prepareThreadReply(input: ReplyThreadInput, actor: ReviewActor, ownerId: string | undefined,
  images: ReviewImages, project: ReviewProject, thread: Thread): Promise<Thread> {
  if (thread.threadVersion !== input.expectedThreadVersion) {
    throw new DesignError('thread_conflict', 'Comment thread changed; reload before updating it', { currentThread: thread });
  }
  const reviewImages = await images.resolve(project, input.attachmentIds, input.inlineAttachments);
  const id = input.replySubmissionId ? submittedReplyId(input.replySubmissionId) : `message_${randomUUID()}`;
  const now = new Date().toISOString();
  const { addressed: _previousEvidence, ...rest } = thread;
  let extensions = ownerId ? recordMessageOwner(thread, id, ownerId) : thread.extensions;
  if (input.replySubmissionId) extensions = { ...extensions, replyReceipts: { ...replyReceipts(thread), [id]: fingerprint(input, actor, ownerId) } };
  return { ...rest, extensions, threadVersion: thread.threadVersion + 1, status: 'open', updatedAt: now,
    ...(input.requirements ? { requirements: input.requirements } : {}),
    messages: [...thread.messages, { id, ...commentAttribution(input, actor), body: input.body, createdAt: now, ...(reviewImages.length ? { attachments: reviewImages } : {}) }],
  };
}
