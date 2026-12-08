import { randomBytes } from 'node:crypto';
import { type AgentDeliveryReceipt, type AgentDeliveryState, type RequestAgentDelivery } from '../../../contracts/agent-delivery.js';
import { canvasTaskReceiptNotFound, type CanvasDeliveryRequest, type CanvasTaskReconciliation } from '../../../contracts/canvas-task.js';
import type { SessionIde } from '../../../contracts/agent-providers.js';
import { DesignError } from '../../../contracts/design-error.js';
import type { RendererService } from '../../../contracts/render.js';
import type { ReviewService, Thread } from '../../../contracts/review.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { messageOwner } from '../../../review/message-owner.js';
import { keyOfTarget, sameAgentTarget, settledDelivery } from '../../../shared/agent-dispatch.js';
import { commentPayload, dispatchPayloadSchema } from '../../agent/payload.js';
import { canvasTaskPayload, canvasTaskTargets } from '../../agent/canvas-task.js';
import { commentPoolPayload, replyAlreadyReserved, verifyCommentPool } from '../../agent/comment-pool.js';
import { PendingCanvasTasks } from '../../agent/pending-canvas-tasks.js';
import type { WorkBudget } from '../../work-budget.js';
import { unavailableTarget } from '../policy.js';
import type { PreviewGrants } from '../preview-grants.js';
import type { ExternalGrants } from '../grants.js';
import type { ExternalStore } from '../store.js';
import type { ExternalSubjects, Subject } from '../subjects.js';
import type { WriteFence } from '../write-fence.js';
import type { BridgeAccess } from './access.js';
import { sameProject, type BridgePeer, type BridgeProject, type BridgeReceiptStatus, type BridgeWork, type BridgeWorkKey, type DeliveryReport, type StoredBridgeReceipt } from './protocol.js';
import type { BridgeStreams } from './stream.js';
import { bridgeHash, publicTarget } from './targets.js';

const unknownDelivery = { phase: 'settled', status: 'unknown', code: 'delivery_unknown', retryable: false } as const;
const cancelledTask = () => new DesignError('operation_conflict', 'This task was cancelled before delivery.');
const canvasTaskKey = (subject: Subject, workingCopyId: string, operationId: string) =>
  JSON.stringify([subject.userId, workingCopyId, operationId]);

function toReceipt(saved: BridgeReceiptStatus, retryUnknown = true): AgentDeliveryReceipt {
  const outcome = saved.report?.outcome;
  const delivery: AgentDeliveryState = outcome
    ? outcome.status === 'unknown' ? { ...unknownDelivery, code: outcome.code, retryable: retryUnknown } : settledDelivery(outcome)
    : saved.state === 'unknown' ? unknownDelivery : { phase: saved.state === 'prepared' ? 'preparing' : 'sending' };
  const target = publicTarget(saved.destination);
  return { schemaVersion: 2, dispatchId: saved.dispatchId, messageId: saved.messageId, updatedAt: new Date(saved.updatedAt).toISOString(),
    attempt: saved.attempt, destination: keyOfTarget(target), targetLabel: target.label, delivery, evidence: saved.report?.evidence };
}

function hashMessage(thread: Thread, messageId: string, ownerId: string) {
  const message = thread.messages.find(item => item.id === messageId);
  if (!message || messageOwner(thread, messageId) !== ownerId) throw unavailableTarget();
  return bridgeHash([message.body, message.attachments, thread.observed.contentRevision]);
}

function keyOfWork({ dispatchId, attempt, payloadHash }: BridgeWorkKey): BridgeWorkKey {
  return { dispatchId, attempt, payloadHash };
}

export class BridgeDispatch {
  private readonly pendingCanvasTasks = new PendingCanvasTasks();

  constructor(private readonly ports: {
    store: ExternalStore; access: BridgeAccess; review: ReviewService; streams: BridgeStreams;
    workspace: ProjectWorkspace; renderer: RendererService; preview: PreviewGrants; origin: string;
    writes: WriteFence; budget: WorkBudget; subjects: ExternalSubjects; grants: ExternalGrants;
  }) {}

  private async requestThread(subject: Subject, project: BridgeProject, threadId: string, messageId: string) {
    const thread = await this.ports.review.getThread(project.workingCopyId, threadId);
    return { thread, messageHash: hashMessage(thread, messageId, subject.userId) };
  }

  private canvasTaskIdentity(subject: Subject, project: BridgeProject, operationId: string) {
    return { ownerId: subject.userId, projectKey: project.projectKey, workingCopyId: project.workingCopyId,
      threadId: 'canvas-task-' + operationId, messageId: operationId };
  }

  sendCanvasTask(principal: Subject, workingCopyId: string, input: CanvasDeliveryRequest, sessionIde?: SessionIde) {
    return this.pendingCanvasTasks.run(canvasTaskKey(principal, workingCopyId, input.operationId), () =>
      this.dispatchCanvasTask(principal, workingCopyId, input, sessionIde));
  }

  private async dispatchCanvasTask(principal: Subject, workingCopyId: string, input: CanvasDeliveryRequest, sessionIde?: SessionIde) {
    const { store, access, streams, workspace, review, origin, writes, budget, grants } = this.ports;
    const subject = await access.browser(principal);
    const project = await access.project(subject, workingCopyId, true);
    const identity = this.canvasTaskIdentity(subject, project, input.operationId);
    const messageHash = bridgeHash(input);
    function checkReceipt(receipt: BridgeReceiptStatus) {
      if (receipt.messageHash !== messageHash) throw new DesignError('operation_conflict', 'The task ID is already in use.');
      if (!sameAgentTarget(publicTarget(receipt.destination), input.destination)) throw unavailableTarget();
      return { dispatch: toReceipt(receipt, false) };
    }
    const prior = await store.bridge({ action: 'canvasTaskReceipt', ...identity, fence: false });
    if (prior === 'fenced') throw cancelledTask();
    if (prior) return checkReceipt(prior);
    const destination = await access.destination(subject, project, input.destination, sessionIde);
    const dispatchId = 'dsp_' + randomBytes(16).toString('hex');
    const attachmentIds = 'threads' in input ? [] : input.attachmentIds ?? [];
    await grants.requireStaged({ subject, target: project, action: 'design_reply_comment' }, attachmentIds);
    const payload = await budget.run(() => 'threads' in input ? commentPoolPayload({
      workspace, review, origin, workingCopyId, ownerId: subject.userId, dispatchId, host: 'local-cli',
      input: { ...input, destination: destination.advertisement.target },
    }) : canvasTaskPayload(workspace, review, origin, workingCopyId, input, dispatchId, destination.advertisement.target.targetRef));
    const payloadHash = bridgeHash(payload);
    const saved = await writes.run(async () => {
      const fresh = await access.browser(subject);
      const current = await access.project(fresh, workingCopyId, true);
      const target = await access.destination(fresh, current, input.destination, sessionIde);
      if (!sameProject(current, project) || current.aclVersion !== project.aclVersion || current.visibilityVersion !== project.visibilityVersion ||
        target.credentialRef !== destination.credentialRef || target.advertisement.identity !== destination.advertisement.identity) throw unavailableTarget();
      await grants.requireStaged({ subject: fresh, target: current, action: 'design_reply_comment' }, attachmentIds);
      await verifyCommentPool(workspace, review, workingCopyId, payload, fresh.userId);
      return store.bridge({ action: 'prepare', ...identity, dispatchId, attempt: 1, payload, payloadHash, destination, messageHash,
        installId: target.installId, credentialRef: target.credentialRef, now: Date.now() });
    });
    if (saved === 'fenced') throw cancelledTask();
    if (saved === 'reply-reserved') throw replyAlreadyReserved();
    if (!saved) throw unavailableTarget();
    const result = checkReceipt(saved);
    streams.signal(saved.ownerId, saved.installId);
    return result;
  }

  canvasTaskStatus(principal: Subject, workingCopyId: string, operationId: string, fence: boolean): Promise<CanvasTaskReconciliation> {
    const { access, store, writes } = this.ports;
    const isPending = () => this.pendingCanvasTasks.has(canvasTaskKey(principal, workingCopyId, operationId));
    const read = async (): Promise<CanvasTaskReconciliation> => {
      const subject = await access.browser(principal);
      const project = await access.project(subject, workingCopyId, true);
      if (isPending()) return { pending: true };
      const identity = this.canvasTaskIdentity(subject, project, operationId);
      const saved = fence ? await store.bridge({ action: 'canvasTaskReceipt', ...identity, fence: true })
        : await store.bridge({ action: 'receipt', ...identity });
      if (saved === 'fenced') return { fenced: true };
      if (isPending()) return { pending: true };
      if (saved) return { dispatch: toReceipt(saved, false) };
      throw new DesignError(canvasTaskReceiptNotFound, 'No receipt was recorded for this task.');
    };
    return fence ? writes.run(read) : read();
  }

  async send(principal: Subject, threadId: string, input: RequestAgentDelivery, sessionIde?: SessionIde) {
    const { store, access, streams, workspace, renderer, review, preview, origin, writes, budget } = this.ports;
    const subject = await access.browser(principal);
    const project = await access.project(subject, input.workingCopyId, true);
    const { thread, messageHash } = await this.requestThread(subject, project, threadId, input.messageId);
    const identity = { ownerId: subject.userId, projectKey: project.projectKey, workingCopyId: project.workingCopyId,
      threadId, messageId: input.messageId };
    const prior = await store.bridge({ action: 'receipt', ...identity });
    if (prior) {
      if (input.destination && !sameAgentTarget(publicTarget(prior.destination), input.destination)) throw unavailableTarget();
      if (!input.retry) return { dispatch: toReceipt(prior) };
      return writes.run(async () => {
        const fresh = await access.browser(subject);
        await access.project(fresh, project.workingCopyId, true);
        await this.requestThread(fresh, project, threadId, input.messageId);
        const updated = await store.bridge({ action: 'retry', ...identity, dispatchId: prior.dispatchId, attempt: prior.attempt, now: Date.now() });
        if (updated === 'reply-reserved') throw replyAlreadyReserved();
        if (!updated) throw new DesignError('source_conflict', 'This delivery cannot be retried in its current state.');
        streams.signal(updated.ownerId, updated.installId);
        return { dispatch: toReceipt(updated) };
      });
    }
    if (!input.destination) throw unavailableTarget();
    const destination = await access.destination(subject, project, input.destination, sessionIde);
    const dispatchId = 'dsp_' + randomBytes(16).toString('hex');
    const payload = await budget.run(() => preview.run({ subject, action: 'design_screenshot_comment', target: project }, async () =>
      dispatchPayloadSchema.parse(await commentPayload(workspace, review, renderer, origin, {
        dispatchId, workingCopyId: project.workingCopyId, messageId: input.messageId, recipient: destination.advertisement.target.targetRef,
      }, thread, 'local-cli'))));
    const payloadHash = bridgeHash(payload);
    const saved = await writes.run(async () => {
      const fresh = await access.browser(subject);
      const current = await access.project(fresh, project.workingCopyId, true);
      const target = await access.destination(fresh, current, keyOfTarget(publicTarget(destination)), sessionIde);
      const { messageHash: confirmed } = await this.requestThread(fresh, current, threadId, input.messageId);
      if (!sameProject(current, project) || current.aclVersion !== project.aclVersion || current.visibilityVersion !== project.visibilityVersion ||
        confirmed !== messageHash || target.credentialRef !== destination.credentialRef ||
        target.advertisement.identity !== destination.advertisement.identity) throw unavailableTarget();
      return store.bridge({ action: 'prepare', ...identity, dispatchId, attempt: 1, payload, payloadHash, destination, messageHash,
        installId: target.installId, credentialRef: target.credentialRef, now: Date.now() });
    });
    if (saved === 'reply-reserved') throw replyAlreadyReserved();
    if (!saved || saved === 'fenced' || !sameAgentTarget(publicTarget(saved.destination), input.destination)) throw unavailableTarget();
    streams.signal(saved.ownerId, saved.installId);
    return { dispatch: toReceipt(saved) };
  }

  async statuses(principal: Subject, workingCopyId: string, threadId: string) {
    const subject = await this.ports.access.browser(principal);
    const project = await this.ports.access.project(subject, workingCopyId, false);
    const receipts = await this.ports.store.bridge({ action: 'statuses', ownerId: subject.userId, projectKey: project.projectKey, workingCopyId, threadId });
    if (receipts.length) await this.ports.review.getThread(workingCopyId, threadId);
    return receipts.map(item => ({ messageId: item.messageId, dispatch: toReceipt(item, item.threadId === threadId) }));
  }

  private async verifyWork(subject: Subject, work: StoredBridgeReceipt) {
    const { access } = this.ports;
    const project = await access.project(subject, work.workingCopyId, true);
    if (!sameProject(work, project) || bridgeHash(work.payload) !== work.payloadHash) throw unavailableTarget();
    if (work.payload.commentPool) {
      try { await verifyCommentPool(this.ports.workspace, this.ports.review, work.workingCopyId, work.payload, subject.userId); }
      catch (error) {
        if (error instanceof DesignError && ['source_conflict', 'thread_conflict', 'missing_reference', 'forbidden'].includes(error.code)) return false;
        throw error;
      }
    } else if (work.payload.canvasTask) {
      const screens = work.payload.canvasTask.screens;
      const { targets } = await canvasTaskTargets(this.ports.workspace, work.workingCopyId, screens.map(screen => screen.artboardId));
      if (targets.some(({ screen }, index) => {
        const sent = screens[index];
        return !sent || screen.name !== sent.name || screen.pageId !== sent.pageId || screen.canvasId !== sent.canvasId;
      })) throw unavailableTarget();
    } else {
      const { thread, messageHash } = await this.requestThread(subject, project, work.threadId, work.messageId);
      if (messageHash !== work.messageHash || thread.threadVersion < work.payload.comment.threadVersion) throw unavailableTarget();
    }
    const targets = await access.targets(subject, project);
    return targets.some(row => row.installId === work.installId && row.credentialRef === work.credentialRef
      && row.advertisement.identity === work.destination.advertisement.identity
      && sameAgentTarget(row.advertisement.target, work.destination.advertisement.target));
  }

  next(peer: BridgePeer): Promise<BridgeWork | null> {
    const { store, writes, subjects } = this.ports;
    return writes.run(async () => {
      const work = await store.bridge({ action: 'next', peer, now: Date.now() });
      if (!work) return null;
      const key = keyOfWork(work);
      if (!await store.bridge({ action: 'offer', peer, ...key, now: Date.now() })) return null;
      if (work.state === 'unknown') return { kind: 'recover', ...key };
      const { subject } = await subjects.bridgePrincipal(peer.credentialDigest);
      let checked = false;
      try { checked = await this.verifyWork(subject, work); }
      catch (error) {
        if (!(error instanceof DesignError) || !['missing_reference', 'forbidden', 'project_not_registered'].includes(error.code)) throw error;
      }
      if (checked) return { kind: 'deliver', ...key, project: { projectKey: work.projectKey, workingCopyId: work.workingCopyId },
        advertisement: work.destination.advertisement, payload: work.payload };
      await this.finish(peer, key, { outcome: { status: 'failed', code: 'target_unavailable', retry: 'same-target' } }, 'decline');
      this.ports.streams.signal(peer.ownerId, peer.installId);
      return null;
    });
  }

  started(peer: BridgePeer, key: BridgeWorkKey) {
    const { store, writes, subjects } = this.ports;
    return writes.run(async () => {
      const { subject } = await subjects.bridgePrincipal(peer.credentialDigest);
      const saved = await store.bridge({ action: 'offered', peer, ...key, now: Date.now() });
      if (!saved || !await this.verifyWork(subject, saved) ||
        !await store.bridge({ action: 'started', peer, ...key, now: Date.now() })) throw unavailableTarget();
      return null;
    });
  }

  async finish(peer: BridgePeer, key: BridgeWorkKey, report: DeliveryReport, action: 'result' | 'decline') {
    if (action === 'decline' && report.outcome.status !== 'failed') throw unavailableTarget();
    if (!await this.ports.store.bridge({ action, peer, ...key, report, now: Date.now() })) throw unavailableTarget();
    return null;
  }
}
