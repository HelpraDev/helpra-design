import { commentAttribution } from '../contracts/comment-author.js';
import { randomUUID } from 'node:crypto';
import { DesignError, type ChangeScope, type Diagnostic } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import { createThreadInputSchema, needsDrawingLayerRenders, type CreateThreadInput, type ReviewActor, type ReviewEvidencePort, type ReviewService, type Thread, type ThreadCreationIdentity } from '../contracts/review.js';
import { drawingRecaptureRequired, isRejectedSubmission, rejectedSubmissionMessage, submissionClockAhead, submissionNotSaved, type SubmissionRejection } from '../contracts/comment-submission.js';
import { creationTopology, type CreationOptions } from './creation-topology.js';
import { assertEmptySketchDrawing, drawingObservation, verifyDrawingRenders, visibleReviewThread } from './drawing-observation.js';
import { observedCommentTarget } from './placement.js';
import { Attachments } from './attachments.js';
import type { ReviewProject } from './project.js';
import { ReviewImages } from './review-images.js';
import { approvalCreationReceipt, browserCreationReceipt, findCreatedThread, sealRejectedSubmission } from './thread-creation-receipt.js';
import type { ReviewStore } from './storage.js';
import { SubmissionJournalNeedsLease, type SubmissionReadMode } from './thread-rejections.js';

export function commentPreparationRejection(error: unknown): SubmissionRejection | undefined {
  if (!(error instanceof DesignError)) return;
  if (error.code === drawingRecaptureRequired) return { code: drawingRecaptureRequired };
  if (error.code === 'snapshot_unavailable') return { code: submissionNotSaved, reason: error.code };
  if (['missing_reference', 'render_not_found', 'validation_stale', 'invalid_input'].includes(error.code)) return { code: submissionNotSaved };
}

export function createThreadWriter({
  workspace, options, evidence, readSnapshot, images, attachments, store, withLease, getThread, save, onCreated,
}: {
  workspace: WorkspaceService;
  options: CreationOptions & { allowRenderlessSketch?: boolean; hiddenArtboards?: (workingCopyId: string) => Promise<ReadonlySet<string>> };
  evidence: ReviewEvidencePort;
  readSnapshot: WorkspaceService['getSnapshot'];
  images: ReviewImages;
  attachments: Attachments;
  store: ReviewStore;
  withLease<T>(workingCopyId: string, action: () => Promise<T>): Promise<T>;
  getThread(workingCopyId: string, id: string): Promise<Thread>;
  save(workingCopyId: string, thread: Thread, project: ReviewProject): Promise<Thread>;
  onCreated(workingCopyId: string, thread: Thread): void;
}) {
  const lookup = (input: CreateThreadInput, receipt: ReturnType<typeof browserCreationReceipt> | ReturnType<typeof approvalCreationReceipt>, mode: SubmissionReadMode = 'confirm') =>
    receipt ? findCreatedThread(store, input, receipt, getThread, mode) : undefined;
  async function confirmedLookup(input: CreateThreadInput, receipt: Parameters<typeof lookup>[1], signal?: AbortSignal, clockRejected = false) {
    const underLease = (mode: 'leased' | 'retireClock') => withLease(input.workingCopyId, async () => {
      signal?.throwIfAborted();
      return lookup(input, receipt, mode);
    });
    // A key seen ahead of the clock in preflight remains the same attempt even if the clocks have converged.
    if (clockRejected) return underLease('retireClock');
    try { return await lookup(input, receipt); }
    catch (error) {
      if (error instanceof DesignError && error.code === submissionClockAhead) return underLease('retireClock');
      if (!(error instanceof SubmissionJournalNeedsLease) && !(error instanceof DesignError && isRejectedSubmission(error.code))) throw error;
      // At a cutoff boundary a writer may have passed admission and still be committing.
      return underLease('leased');
    }
  }
  const probeSubmission: NonNullable<ReviewService['probeSubmission']> = async (input, actor, ownerId) =>
    lookup(input, browserCreationReceipt(input, actor, ownerId), 'probe');
  const readSubmission: NonNullable<ReviewService['readSubmission']> = async (input, actor, ownerId, signal, clockRejected) =>
    confirmedLookup(input, browserCreationReceipt(input, actor, ownerId), signal, clockRejected);
  async function rejectUnderLease(input: CreateThreadInput, receipt: NonNullable<ReturnType<typeof browserCreationReceipt>>,
    rejection: SubmissionRejection, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const existing = await lookup(input, receipt, 'leased');
    if (existing) return existing;
    throw await sealRejectedSubmission(store, input.workingCopyId, receipt, rejection);
  }
  const rejectSubmission: NonNullable<ReviewService['rejectSubmission']> = async (input, actor, ownerId, rejection, signal) => {
    const receipt = browserCreationReceipt(input, actor, ownerId);
    if (receipt) return withLease(input.workingCopyId, () => rejectUnderLease(input, receipt, rejection, signal));
  };

  async function prepareThread(raw: CreateThreadInput, actor: ReviewActor, once?: ThreadCreationIdentity, ownerId?: string,
    signal?: AbortSignal, probeOnly = false): Promise<() => Promise<Thread>> {
    signal?.throwIfAborted();
    if (actor !== 'human' && actor !== 'agent') throw new DesignError('forbidden', 'A trusted author role is required');
    const parsed = createThreadInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid comment input', parsed.error.flatten());
    const input = parsed.data;
    const { workingCopyId, observed } = input;
    const receipt = once ? approvalCreationReceipt(once) : browserCreationReceipt(input, actor, ownerId);
    const existing = probeOnly ? await lookup(input, receipt, 'probe') : await confirmedLookup(input, receipt, signal);
    signal?.throwIfAborted();
    if (existing) return () => withLease(workingCopyId, async () => {
      signal?.throwIfAborted();
      const current = await lookup(input, receipt, 'leased');
      if (!current) throw new DesignError('missing_reference', 'Comment thread was not found');
      return visibleThread(current);
    });
    let preparation: Awaited<ReturnType<typeof prepareEvidence>>;
    try {
      preparation = await prepareEvidence();
    } catch (error) {
      const rejection = commentPreparationRejection(error);
      if (probeOnly || !rejection || receipt?.key !== 'commentSubmission') throw error;
      return () => withLease(workingCopyId, () => settleRejection(receipt, rejection));
    }
    signal?.throwIfAborted();
    return () => withLease(workingCopyId, async () => {
      signal?.throwIfAborted();
      const current = await lookup(input, receipt, 'leased');
      if (current) return visibleThread(current);
      let draft: Awaited<ReturnType<typeof buildThread>>;
      try {
        draft = await buildThread({ ...input, target: preparation.target }, preparation);
      } catch (error) {
        const rejection = commentPreparationRejection(error);
        if (!rejection || receipt?.key !== 'commentSubmission') throw error;
        return settleRejection(receipt, rejection);
      }
      signal?.throwIfAborted();
      const thread = await save(workingCopyId, draft.thread, draft.project);
      onCreated(workingCopyId, thread);
      return thread;
    });

    async function prepareEvidence() {
      if (needsDrawingLayerRenders(input)) throw new DesignError(drawingRecaptureRequired, rejectedSubmissionMessage[drawingRecaptureRequired]);
      if (!observed.renderId && (!options.allowRenderlessSketch || options.requireCurrentSavedSnapshot)) {
        throw new DesignError('validation_stale', 'Comments in this service require a ready render');
      }
      const render = observed.renderId ? await evidence.getRender(observed.renderId) : undefined;
      if (render && (render.projectId !== input.target.projectId || render.workingCopyId !== input.workingCopyId || render.artboardId !== input.target.artboardId || render.contentRevision !== observed.contentRevision || render.theme !== observed.theme || render.scenario !== observed.scenario || render.viewport.width !== observed.viewport.width || render.viewport.height !== observed.viewport.height || render.status === 'failed')) throw new DesignError('invalid_input', 'Comment observation must match the render actually shown');
      if (options.requireCurrentSavedSnapshot && render && render.status !== 'ready') throw new DesignError('validation_stale', 'Comments on published source require a current ready render');
      const selectedRead = actor === 'human' && Boolean(input.submissionId) && render?.status === 'ready' &&
        evidence.verifySavedRender !== undefined && !input.originalCaptureId && !options.requireCurrentSavedSnapshot;
      // Geometry uses immutable render evidence, outside the review lease and external write fence.
      const { target, verifiedNodeRect } = render ? await observedCommentTarget(input, render, evidence, signal) : { target: input.target };
      const changeScope = input.changeScope ?? await defaultScope({ ...input, target }, evidence, signal);
      const drawingLayerObservations = await verifyDrawingRenders(input, render, evidence, selectedRead, signal);
      return { render, target, changeScope, selectedRead, drawingLayerObservations, verifiedNodeRect };
    }

    async function settleRejection(receipt: NonNullable<ReturnType<typeof browserCreationReceipt>>, rejection: SubmissionRejection): Promise<Thread> {
      return visibleThread(await rejectUnderLease(input, receipt, rejection, signal));
    }

    async function visibleThread(thread: Thread): Promise<Thread> {
      if (!visibleReviewThread(thread, await options.hiddenArtboards?.(workingCopyId))) {
        throw new DesignError('missing_reference', 'Comment thread was not found');
      }
      return thread;
    }

    async function buildThread(input: CreateThreadInput, { changeScope, selectedRead, render, drawingLayerObservations, verifiedNodeRect }: typeof preparation) {
      const { project, current: currentArtboardsById, observed: artboardsById } = await creationTopology(workspace, input, options, selectedRead);
      if (project.projectId !== input.target.projectId) throw new DesignError('invalid_input', 'Comment project differs from the registered working copy');
      let observedAudited = false;
      const auditObserved = async () => {
        await readSnapshot(input.workingCopyId, observed.contentRevision);
        observedAudited = true;
      };
      const currentBoard = currentArtboardsById.get(input.target.artboardId);
      if (!currentBoard) {
        throw new DesignError('missing_reference', 'Target artboard or page no longer exists in the current revision', { targetId: input.target.artboardId });
      }
      const savedObservation = drawingObservation(input, currentBoard, artboardsById, currentArtboardsById);
      if (!render) await assertEmptySketchDrawing(workspace, input, artboardsById);
      const warnings: Diagnostic[] = [];
      let originalCapture: Thread['originalCapture'];
      if (input.originalCaptureId && render) {
        try {
          const capture = await attachments.put({ workingCopyId: input.workingCopyId, captureId: input.originalCaptureId }, project, { render, audit: auditObserved });
          if (capture.renderId !== observed.renderId || capture.contentRevision !== observed.contentRevision || capture.artboardId !== input.target.artboardId || capture.theme !== observed.theme || capture.scenario !== observed.scenario) throw new DesignError('invalid_input', 'Original image belongs to another observed render');
          originalCapture = capture;
        } catch (error) {
          if (!(error instanceof DesignError) || !['capture_unavailable', 'original_capture_unavailable', 'render_not_found', 'missing_reference'].includes(error.code)) throw error;
          warnings.push({ code: 'original_capture_unavailable', message: 'The requested original image was unavailable; this comment was saved without it', severity: 'warning' });
        }
      } else if (!input.captureOriginal && observed.renderId) warnings.push({ code: 'original_capture_unavailable', message: 'No original image was saved with this comment', severity: 'warning' });
      if (!selectedRead && !observedAudited) await auditObserved();
      const reviewImages = await images.resolve(project, input.attachmentIds, input.inlineAttachments);
      if (input.drawingAttachmentId && !reviewImages.some(image => image.id === input.drawingAttachmentId && image.mimeType === 'image/png')) {
        throw new DesignError('invalid_input', 'The drawing attachment must be a PNG image');
      }
      const now = new Date().toISOString();
      const thread: Thread = {
        schemaVersion: 1, id: receipt?.threadId ?? `thread_${randomUUID()}`, projectId: project.projectId,
        target: input.target, changeScope, threadVersion: 1, status: 'open',
        messages: [{
          id: receipt?.messageId ?? `message_${randomUUID()}`, ...commentAttribution(input, actor),
          body: input.body, createdAt: now, ...(reviewImages.length ? { attachments: reviewImages } : {}),
        }],
        createdAt: now, updatedAt: now, observed: savedObservation.renderId && verifiedNodeRect ? { ...savedObservation, verifiedNodeRect } : savedObservation,
        ...(input.requirements ? { requirements: input.requirements } : {}),
        ...(input.drawingGeometry ? { drawingGeometry: input.drawingGeometry } : {}),
        ...(input.drawingAttachmentId ? { drawingAttachmentId: input.drawingAttachmentId } : {}),
        ...(input.captureOriginal ? { originalCapturePending: true } : {}),
        ...(originalCapture ? { originalCapture } : {}), ...(warnings.length ? { warnings } : {}),
        ...(receipt || ownerId || drawingLayerObservations ? { extensions: {
          ...(receipt ? { [receipt.key]: receipt.record } : {}), ...(ownerId ? { externalOwnerId: ownerId } : {}),
          ...(drawingLayerObservations ? { drawingLayerObservations } : {}),
        } } : {}),
      };
      // The project review lease keeps receipt lookup and creation atomic.
      await workspace.readManifest?.(input.workingCopyId, undefined, { canonical: true });
      return { project, thread };
    }
  }
  return { prepareThread, probeSubmission, readSubmission, rejectSubmission };
}

async function defaultScope(input: CreateThreadInput, evidence: ReviewEvidencePort, signal?: AbortSignal): Promise<ChangeScope> {
  if (input.target.kind === 'node' && input.observed.renderId) {
    const { nodeId, instanceId } = input.target;
    const inspect = evidence.inspectCommentGeometry ?? evidence.inspectDom;
    const inspection = await inspect({ renderId: input.observed.renderId, nodeId, instanceId, scroll: input.observed.scroll }, signal);
    const nodes = inspection.nodes.filter(node => node.nodeId === nodeId && (instanceId === undefined || node.instanceId === instanceId));
    const node = nodes.length === 1 ? nodes[0] : undefined;
    if (node?.componentId && node.mapping === 'explicit' && node.source) {
      return node.variant ? { kind: 'variant', componentId: node.componentId, variant: node.variant }
        : { kind: 'component', componentId: node.componentId };
    }
  }
  return { kind: 'artboard', artboardId: input.target.artboardId };
}
