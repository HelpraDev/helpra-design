import { randomUUID, createHash } from 'node:crypto';
import { DesignError, type ChangeScope, type Diagnostic } from '../contracts/common.js';
import { assertEmptySketchDrawing, drawingGeometryAnchor, drawingObservation } from './drawing-observation.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { captureRefSchema } from '../contracts/render.js';
import { artboardSchema } from '../contracts/project.js';
import type { ProjectContext, WorkspaceService } from '../contracts/project.js';
import { creationTopology, type CreationOptions } from './creation-topology.js';
import { reviewProject, type ReviewProject } from './project.js';
import { compareComment } from './comparison.js';
import { commentQuerySchema, createThreadInputSchema, deleteThreadInputSchema, markAddressedInputSchema, replyThreadInputSchema, setThreadStatusInputSchema, threadCoreSchema, type AnchorResolution, type CommentList, type CommentQuery, type CreateThreadInput, type DeleteThreadInput, type DeleteThreadResult, type MarkAddressedInput, type ReplyThreadInput, type ReviewActor, type ReviewEvidencePort, type ReviewService, type SetThreadStatusInput, type Thread } from '../contracts/review.js';
import { originalCaptures, originalUnavailable, portableReviewLease } from './original-captures.js';
import { ReviewImages } from './review-images.js';
import { Attachments } from './attachments.js';
import { createAnchorResolver } from './anchors.js';
import { observedCommentTarget } from './placement.js';
import { validateAddressedEvidence } from './evidence.js';
import { ReviewStore, validateId } from './storage.js';

export interface ReviewChangedNotification {
  workingCopyId: string;
  threadId?: string;
  thread?: Thread;
  artboardId?: string;
  action: 'created' | 'replied' | 'updated' | 'deleted';
}

const threadSchema = threadCoreSchema.extend({ originalCapture: captureRefSchema.optional() });
export function createReviewService(workspace: WorkspaceService, options: CreationOptions & { evidence: ReviewEvidencePort; serialReads?: boolean; allowRenderlessSketch?: boolean; onReviewChanged?: (event: ReviewChangedNotification) => void }): ReviewService & { drainOriginals(): Promise<void> } {
  const { evidence } = options;
  const mapReads = async <T, R>(values: T[], read: (value: T) => Promise<R>): Promise<R[]> => {
    if (!options.serialReads) return Promise.all(values.map(read));
    const result: R[] = [];
    for (const value of values) result.push(await read(value));
    return result;
  };
  const store = new ReviewStore(workspace);
  const readSnapshot: WorkspaceService['getSnapshot'] = (workingCopyId, revision) => options.requireCurrentSavedSnapshot
    ? workspace.getSnapshot(workingCopyId, revision) : workspace.ensureSnapshot(workingCopyId, revision);
  const images = new ReviewImages(workspace);
  const attachments = new Attachments(workspace, store, evidence, readSnapshot);
  const resolveAnchor = createAnchorResolver(workspace, store, evidence);
  const resolveThreadAnchor = (workingCopyId: string, thread: Thread, renderId: string, project?: ProjectContext, reader?: Pick<ReviewStore, 'optional'>) =>
    resolveAnchor({ workingCopyId, anchor: thread.target, renderId }, project, reader, thread.drawingGeometry || !thread.observed.renderId ? undefined : thread.observed);

  async function getThread(workingCopyId: string, threadId: string, validatedProject?: ReviewProject, reader?: Pick<ReviewStore, 'optional'>): Promise<Thread> {
    const project = validatedProject ?? await reviewProject(workspace, workingCopyId);
    const raw = await (reader ?? store.forProject(project)).optional(workingCopyId, 'threads', `${validateId(threadId)}.json`);
    if (raw === undefined) throw new DesignError('missing_reference', 'Comment thread was not found');
    const parsed = threadSchema.safeParse(raw);
    if (project.workingCopyId !== workingCopyId || !parsed.success || parsed.data.id !== threadId || parsed.data.projectId !== project.projectId || parsed.data.target.projectId !== project.projectId) throw new DesignError('invalid_input', 'Stored comment thread failed validation');
    return hydrateThread(workingCopyId, parsed.data);
  }

  function hydrateThread(workingCopyId: string, thread: Thread): Thread {
    return thread.originalCapture ? { ...thread, originalCapture: attachments.hydrate(workingCopyId, thread.originalCapture) } : thread;
  }

  async function save(workingCopyId: string, thread: Thread, project: ReviewProject): Promise<Thread> {
    const portable = thread.originalCapture ? { ...thread, originalCapture: attachments.portable(thread.originalCapture) } : thread;
    await store.forProject(project).write(workingCopyId, 'threads', `${thread.id}.json`, JSON.stringify(threadSchema.parse(portable), null, 2));
    return hydrateThread(workingCopyId, thread);
  }

  function changed(workingCopyId: string, thread: Thread, action: 'created' | 'replied' | 'updated'): void {
    const inline = Buffer.byteLength(JSON.stringify(thread)) <= 64 * 1024;
    options.onReviewChanged?.({ workingCopyId, threadId: thread.id, artboardId: thread.target.artboardId, action, ...(inline ? { thread } : {}) });
  }

  const originals = originalCaptures(async (workingCopyId, threadId) => {
    const project = await reviewProject(workspace, workingCopyId);
    const thread = await getThread(workingCopyId, threadId, project);
    if (!thread.originalCapturePending || !thread.observed.renderId) return thread;
    if (!thread.target.rect || !evidence.captureRegion) throw new DesignError('original_capture_unavailable', 'Original capture is unavailable');
    const capture = await evidence.captureRegion({ workingCopyId, renderId: thread.observed.renderId, rect: thread.target.rect, scale: 1 }).catch((error: unknown) => {
      // A valid clicked node can extend beyond the replay document. Its optional crop cannot block discussion reads.
      if (error instanceof DesignError && error.code === 'invalid_input') throw new DesignError('original_capture_unavailable', 'Original region is outside the replay document');
      throw error;
    });
    const render = await evidence.getRender(thread.observed.renderId);
    const prepared = await attachments.prepare(project, capture.id, { render, audit: async () => { await readSnapshot(workingCopyId, thread.observed.contentRevision); } });
    // Replay outside the writer leases. Re-read under both locks so a concurrent reply,
    // deletion, another service or an export sees one consistent durable outcome.
    return withLease(workingCopyId, () => store.forProject(project).locked(workingCopyId, thread.id, async () => {
      const latest = await getThread(workingCopyId, thread.id, project);
      if (!latest.originalCapturePending) return latest;
      const originalCapture = await attachments.persist(project, prepared);
      const { originalCapturePending: _, ...rest } = latest;
      const saved = await save(workingCopyId, { ...rest, originalCapture }, project);
      changed(workingCopyId, saved, 'updated');
      return saved;
    }));
  });

  async function mutate(workingCopyId: string, threadId: string, expected: number, project: ReviewProject, action: (thread: Thread) => Promise<Thread>): Promise<Thread> {
    return store.forProject(project).locked(workingCopyId, threadId, async () => {
      const thread = await getThread(workingCopyId, threadId, project);
      if (thread.threadVersion !== expected) throw new DesignError('thread_conflict', 'Comment thread changed; reload before updating it', { currentThread: thread });
      const updated = await action(thread);
      await reviewProject(workspace, workingCopyId);
      return save(workingCopyId, updated, project);
    });
  }

  async function createThread(raw: CreateThreadInput, actor: ReviewActor): Promise<Thread> {
    assertActor(actor);
    const parsed = createThreadInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid comment input', parsed.error.flatten());
    const input = parsed.data;
    const observed = input.observed;
    if (!observed.renderId && (!options.allowRenderlessSketch || options.requireCurrentSavedSnapshot)) {
      throw new DesignError('validation_stale', 'Comments in this service require a ready render');
    }
    const render = observed.renderId ? await evidence.getRender(observed.renderId) : undefined;
    if (render && (render.projectId !== input.target.projectId || render.workingCopyId !== input.workingCopyId || render.artboardId !== input.target.artboardId || render.contentRevision !== observed.contentRevision || render.theme !== observed.theme || render.scenario !== observed.scenario || render.viewport.width !== observed.viewport.width || render.viewport.height !== observed.viewport.height || render.status === 'failed')) throw new DesignError('invalid_input', 'Comment observation must match the render actually shown');
    if (options.requireCurrentSavedSnapshot && render && render.status !== 'ready') throw new DesignError('validation_stale', 'Comments on published source require a current ready render');
    const { project, current: currentArtboardsById, observed: artboardsById } = await creationTopology(workspace, input, options);
    if (project.projectId !== input.target.projectId) throw new DesignError('invalid_input', 'Comment project differs from the registered working copy');
    if (render) input.target = await observedCommentTarget(input, render, evidence);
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
    const changeScope = input.changeScope ?? await defaultScope(input);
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
    if (!observedAudited) await auditObserved();
    const now = new Date().toISOString();
    const reviewImages = await images.resolve(project, input.attachmentIds, input.inlineAttachments);
    const thread: Thread = { schemaVersion: 1, id: `thread_${randomUUID()}`, projectId: project.projectId, target: input.target, changeScope, threadVersion: 1, status: 'open', messages: [{ id: `message_${randomUUID()}`, author: actor, body: input.body, createdAt: now, ...(reviewImages.length ? { attachments: reviewImages } : {}) }], createdAt: now, updatedAt: now, observed: savedObservation, ...(input.requirements ? { requirements: input.requirements } : {}), ...(input.drawingGeometry ? { drawingGeometry: input.drawingGeometry } : {}), ...(input.captureOriginal ? { originalCapturePending: true } : {}), ...(originalCapture ? { originalCapture } : {}), ...(warnings.length ? { warnings } : {}) };
    // The project mutation lease already serializes creation. The new UUID has no existing thread writer.
    await workspace.readManifest?.(input.workingCopyId);
    const saved = await save(input.workingCopyId, thread, project);
    originals.schedule(input.workingCopyId, saved);
    changed(input.workingCopyId, saved, 'created');
    return saved;
  }

  async function defaultScope(input: CreateThreadInput): Promise<ChangeScope> {
    if (input.target.kind === 'node' && input.observed.renderId) {
      const inspection = await evidence.inspectDom({ renderId: input.observed.renderId, nodeId: input.target.nodeId, instanceId: input.target.instanceId });
      const nodes = inspection.nodes.filter((node) => node.nodeId === input.target.nodeId && (input.target.instanceId === undefined || node.instanceId === input.target.instanceId));
      const node = nodes.length === 1 ? nodes[0] : undefined;
      if (node?.componentId && node.mapping === 'explicit' && node.source) return node.variant ? { kind: 'variant', componentId: node.componentId, variant: node.variant } : { kind: 'component', componentId: node.componentId };
    }
    return { kind: 'artboard', artboardId: input.target.artboardId };
  }

  async function replyThread(raw: ReplyThreadInput, actor: ReviewActor, project: ReviewProject): Promise<Thread> {
    assertActor(actor);
    const parsed = replyThreadInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid reply input');
    const input = parsed.data;
    const saved = await mutate(input.workingCopyId, input.threadId, input.expectedThreadVersion, project, async (thread) => {
      const now = new Date().toISOString();
      const reviewImages = await images.resolve(project, input.attachmentIds, input.inlineAttachments);
      const { addressed: _previousEvidence, ...rest } = thread;
      return { ...rest, threadVersion: thread.threadVersion + 1, status: 'open', updatedAt: now, ...(input.requirements ? { requirements: input.requirements } : {}), messages: [...thread.messages, { id: `message_${randomUUID()}`, author: actor, body: input.body, createdAt: now, ...(reviewImages.length ? { attachments: reviewImages } : {}) }] };
    });
    changed(input.workingCopyId, saved, 'replied');
    return saved;
  }

  async function setThreadStatus(raw: SetThreadStatusInput, actor: ReviewActor, project: ReviewProject): Promise<Thread> {
    if (actor !== 'human') throw new DesignError('forbidden', 'Only a human can resolve or reopen a comment');
    const parsed = setThreadStatusInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid comment status input');
    const input = parsed.data;
    const saved = await mutate(input.workingCopyId, input.threadId, input.expectedThreadVersion, project, async (thread) => {
      const { addressed: previousEvidence, ...rest } = thread;
      return { ...rest, ...(input.status === 'resolved' && previousEvidence ? { addressed: previousEvidence } : {}), threadVersion: thread.threadVersion + 1, status: input.status, updatedAt: new Date().toISOString() };
    });
    changed(input.workingCopyId, saved, 'updated');
    return saved;
  }

  async function removeOrphanAttachment(workingCopyId: string, attachmentId: string, project: ReviewProject): Promise<void> {
    const projectStore = store.forProject(project);
    const names = await projectStore.names(workingCopyId, 'threads');
    for (const filename of names) {
      let other: Thread;
      try {
        other = await getThread(workingCopyId, filename.slice(0, -5), project, projectStore);
      } catch {
        // Fail-safe: if any sibling thread cannot be read, preserve the attachment rather than risking data loss.
        return;
      }
      if (other.originalCapture?.id === attachmentId) return;
    }
    try {
      await projectStore.remove(workingCopyId, 'attachments', `${attachmentId}.json`);
    } catch {
      // Best-effort cleanup: still attempt removing sibling blob.
    }
    try {
      await projectStore.remove(workingCopyId, 'attachments', `${attachmentId}.png`);
    } catch {
      // Best-effort cleanup must not abort committed thread deletion.
    }
  }

  async function deleteThread(raw: DeleteThreadInput, actor: ReviewActor, project: ReviewProject): Promise<DeleteThreadResult> {
    if (actor !== 'human') throw new DesignError('forbidden', 'Only a human can delete a comment');
    const parsed = deleteThreadInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid delete comment input');
    const input = parsed.data;
    const projectStore = store.forProject(project);
    let committed: DeleteThreadResult | undefined;
    let targetArtboardId: string | undefined;
    let attemptedRemove = false;
    try {
      committed = await projectStore.locked(input.workingCopyId, input.threadId, async () => {
        const thread = await getThread(input.workingCopyId, input.threadId, project, projectStore);
        if (thread.threadVersion !== input.expectedThreadVersion) {
          throw new DesignError('thread_conflict', 'Comment thread changed; reload before deleting it', { currentThread: thread });
        }
        targetArtboardId = thread.target.artboardId;
        attemptedRemove = true;
        await projectStore.remove(input.workingCopyId, 'threads', `${thread.id}.json`);
        const outcome: DeleteThreadResult = {
          deleted: true as const,
          threadId: thread.id,
          workingCopyId: input.workingCopyId,
          artboardId: thread.target.artboardId,
        };
        committed = outcome;
        if (thread.originalCapture?.id) {
          try {
            await removeOrphanAttachment(input.workingCopyId, thread.originalCapture.id, project);
          } catch {
            // Best-effort post-commit cleanup must never abort a committed thread delete or skip SSE.
          }
        }
        return outcome;
      });
    } catch (error) {
      if (!committed && attemptedRemove && targetArtboardId) {
        try {
          const remaining = await projectStore.optional(input.workingCopyId, 'threads', `${input.threadId}.json`);
          if (remaining === undefined) {
            committed = {
              deleted: true as const,
              threadId: input.threadId,
              workingCopyId: input.workingCopyId,
              artboardId: targetArtboardId,
            };
          }
        } catch {
          // Keep original error if verification fails.
        }
      }
      if (!committed) throw error;
    } finally {
      if (committed) {
        options.onReviewChanged?.({
          workingCopyId: input.workingCopyId,
          threadId: committed.threadId,
          artboardId: committed.artboardId,
          action: 'deleted',
        });
      }
    }
    return committed;
  }

  async function purgeArtboardThreads(workingCopyId: string, artboardIds: readonly string[], actor: ReviewActor, project: ProjectContext): Promise<string[]> {
    if (actor !== 'human') throw new DesignError('forbidden', 'Only a human can delete comments');
    const targetSet = new Set(artboardIds);
    if (!targetSet.size) return [];
    const projectStore = store.forProject(project);
    const names = await projectStore.names(workingCopyId, 'threads');
    const removed: string[] = [];
    const readErrors: string[] = [];
    for (const filename of names) {
      const threadId = filename.slice(0, -5);
      let thread: Thread;
      try {
        thread = await getThread(workingCopyId, threadId, project, projectStore);
      } catch (error) {
        if (error instanceof DesignError && error.code === 'missing_reference') continue;
        readErrors.push(threadId);
        continue;
      }
      if (!targetSet.has(thread.target.artboardId)) continue;
      let threadDeleted = false;
      let attemptedRemove = false;
      try {
        await projectStore.locked(workingCopyId, thread.id, async () => {
          attemptedRemove = true;
          await projectStore.remove(workingCopyId, 'threads', `${thread.id}.json`);
          threadDeleted = true;
          if (thread.originalCapture?.id) {
            try {
              await removeOrphanAttachment(workingCopyId, thread.originalCapture.id, project);
            } catch {
              // Best-effort post-commit cleanup must never abort committed deletion or skip SSE.
            }
          }
        });
      } catch (error) {
        if (!threadDeleted && attemptedRemove) {
          try {
            const remaining = await projectStore.optional(workingCopyId, 'threads', `${thread.id}.json`);
            if (remaining === undefined) threadDeleted = true;
          } catch {
            // Keep original error if verification fails.
          }
        }
        if (!threadDeleted) throw error;
      } finally {
        if (threadDeleted) {
          removed.push(thread.id);
          options.onReviewChanged?.({ workingCopyId, threadId: thread.id, artboardId: thread.target.artboardId, action: 'deleted' });
        }
      }
    }
    if (readErrors.length > 0) {
      throw new DesignError('invalid_input', `Failed to inspect ${readErrors.length} comment thread(s) during purge`, {
        failedThreadIds: readErrors,
      });
    }
    return removed;
  }

  async function markAddressed(raw: MarkAddressedInput, actor: ReviewActor, project: ProjectContext): Promise<Thread> {
    if (actor !== 'agent') throw new DesignError('forbidden', 'Addressed is an agent validation operation');
    const parsed = markAddressedInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid addressed input');
    const input = parsed.data;
    const saved = await mutate(input.workingCopyId, input.threadId, input.expectedThreadVersion, project, async (thread) => {
      if (thread.status === 'resolved') throw new DesignError('thread_conflict', 'A resolved comment must be reopened before more work');
      const addressed = await validateAddressedEvidence(workspace, evidence, thread, input, resolveThreadAnchor);
      addressed.visualComparison = (await compareComment({ original: id => attachments.get(input.workingCopyId, id, project), render: evidence.currentRender,
        resolve: resolveThreadAnchor, capture: evidence.captureRegion, full: evidence.captureArtboard }, input.workingCopyId, thread, input.contentRevision)).comparison;
      if ((await workspace.revision(input.workingCopyId)).contentRevision !== input.contentRevision) throw new DesignError('validation_stale', 'Source changed while evidence was being checked');
      return { ...thread, addressed, threadVersion: thread.threadVersion + 1, status: 'addressed', updatedAt: new Date().toISOString() };
    });
    changed(input.workingCopyId, saved, 'updated');
    return saved;
  }

  async function listComments(raw: CommentQuery): Promise<CommentList> {
    const parsed = commentQuerySchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid comment query');
    const input = parsed.data;
    const project = options.currentProject
      ? await options.currentProject(input.workingCopyId)
      : (await workspace.getProjectRevision(input.workingCopyId)).project;
    const { contentRevision } = project;
    const reader = store.forProject(project);
    const pageArtboards = input.pageId ? await artboardsForPage(input.workingCopyId, input.pageId, contentRevision) : undefined;
    const threads = input.threadId
      ? await getThread(input.workingCopyId, input.threadId, project, reader).then(value => [value], (error: unknown) => {
        if (error instanceof DesignError && error.code === 'missing_reference') return [];
        throw error;
      }) : await mapReads(await reader.names(input.workingCopyId, 'threads'), name => getThread(input.workingCopyId, name.slice(0, -5), project, reader));
    const filtered = threads.filter((thread) => (!input.artboardId || thread.target.artboardId === input.artboardId) && (!pageArtboards || pageArtboards.has(thread.target.artboardId)) && (!input.status || thread.status === input.status)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const fingerprint = queryFingerprint(input);
    const after = decodeCursor(input.cursor, fingerprint);
    const offset = after === undefined ? 0 : filtered.findIndex((thread) => thread.id === after) + 1;
    if (after !== undefined && offset === 0) throw new DesignError('invalid_input', 'Comment cursor is no longer present');
    const slice = filtered.slice(offset, offset + (input.limit ?? 50));
    const renders = new Map<string, Promise<Awaited<ReturnType<ReviewEvidencePort['getRender']>> | undefined>>();
    const warnings: Diagnostic[] = [];
    let drawingTopology: ReturnType<typeof readSnapshotTopology> | undefined;
    const items = await mapReads(slice, async (thread) => {
      if (!thread.observed.renderId) {
        drawingTopology ??= workspace.openSnapshot(input.workingCopyId, contentRevision, { readOnly: true, requireSaved: options.requireCurrentSavedSnapshot }).then(readSnapshotTopology);
        const { topology } = await drawingTopology;
        return { thread, anchorStatus: drawingGeometryAnchor(thread, topology.artboards) };
      }
      let resolution: AnchorResolution;
      if (evidence.currentRender) {
        let current = renders.get(thread.target.artboardId);
        if (!current) { current = evidence.currentRender({ workingCopyId: input.workingCopyId, artboardId: thread.target.artboardId, contentRevision }); renders.set(thread.target.artboardId, current); }
        const render = await current;
        resolution = render ? await resolveThreadAnchor(input.workingCopyId, thread, render.renderId, project, reader)
          : { status: 'missing', anchor: thread.target, renderId: thread.observed.renderId, reason: 'No current render exists for this artboard' };
        if (render && (render.status !== 'ready' || render.contentRevision !== contentRevision)) warnings.push({ code: 'stale_anchor_render', message: 'Anchor status describes a previous successful render; current source render is unavailable', severity: 'warning', targetId: thread.id });
      } else {
        resolution = { status: 'missing', anchor: thread.target, renderId: thread.observed.renderId, reason: 'Current render provider unavailable; historical coordinates were not reused' };
        warnings.push({ code: 'anchor_unresolved', message: 'Current anchor status is unavailable without a current render', severity: 'warning', targetId: thread.id });
      }
      return { thread, anchorStatus: resolution };
    });
    const last = slice.at(-1);
    return { projectId: project.projectId, workingCopyId: input.workingCopyId, contentRevision, threads: items, coverage: { complete: warnings.length === 0, known: filtered.length, unknown: warnings.length, warnings }, warnings, ...(offset + slice.length < filtered.length && last ? { nextCursor: Buffer.from(JSON.stringify({ fingerprint, after: last.id })).toString('base64url') } : {}) };
  }

  async function artboardsForPage(workingCopyId: string, pageId: string, revision: string): Promise<Set<string>> {
    const record = await workspace.ensureSnapshot(workingCopyId, revision);
    const ids = new Set<string>();
    for (const file of record.files.filter((file) => file.path.endsWith('/artboard.json'))) {
      const parsed = artboardSchema.safeParse(JSON.parse((await workspace.readFile(workingCopyId, file.path, revision)).content) as unknown);
      if (parsed.success && parsed.data.pageId === pageId) ids.add(parsed.data.id);
    }
    return ids;
  }

  const acquireMutationLease: ReviewService['acquireMutationLease'] = (workingCopyId, portable) => {
    const acquire = () => store.acquire(workingCopyId, 'review-mutations');
    if (!portable) return acquire();
    return portableReviewLease(acquire, async checked => {
      const project = await reviewProject(workspace, workingCopyId);
      const reader = store.forProject(project);
      const ids: string[] = [];
      for (const filename of await reader.names(workingCopyId, 'threads')) {
        portable.checkDeadline();
        const id = filename.slice(0, -5);
        if (!checked.has(id) && (await getThread(workingCopyId, id, project, reader)).originalCapturePending) ids.push(id);
      }
      return ids;
    }, async id => originals.read(workingCopyId, await getThread(workingCopyId, id)), portable.checkDeadline);
  };
  async function withLease<T>(workingCopyId: string, action: () => Promise<T>): Promise<T> {
    const release = await acquireMutationLease(workingCopyId);
    try { return await action(); } finally { await release(); }
  }
  return {
    acquireMutationLease, listComments, getThread, resolveAnchor, resolveThreadAnchor,
    ensureOriginal: originals.read, drainOriginals: originals.drain,
    createThread: (input, actor) => withLease(input.workingCopyId, () => createThread(input, actor)),
    replyThread: (input, actor) => withLease(input.workingCopyId, async () => replyThread(input, actor, await reviewProject(workspace, input.workingCopyId))),
    setThreadStatus: (input, actor) => withLease(input.workingCopyId, async () => setThreadStatus(input, actor, await reviewProject(workspace, input.workingCopyId))),
    deleteThread: (input, actor) => withLease(input.workingCopyId, async () => deleteThread(input, actor, await reviewProject(workspace, input.workingCopyId))),
    purgeArtboardThreads: (workingCopyId, artboardIds, actor) => withLease(workingCopyId, async () => purgeArtboardThreads(workingCopyId, artboardIds, actor, await workspace.getProject(workingCopyId))),
    markAddressed: async (input, actor) => {
      if (actor === 'agent') {
        const thread = await getThread(input.workingCopyId, input.threadId);
        if (thread.originalCapturePending && thread.threadVersion === input.expectedThreadVersion) {
          try { await originals.read(input.workingCopyId, thread); }
          catch (error) { if (!originalUnavailable(error)) throw error; }
        }
      }
      return withLease(input.workingCopyId, async () => markAddressed(input, actor, await workspace.getProject(input.workingCopyId)));
    },
    putAttachment: (input) => withLease(input.workingCopyId, () => attachments.put(input)),
    openThreads: async workingCopyId => {
      const project = await reviewProject(workspace, workingCopyId);
      const scoped = store.forProject(project);
      const threads = await mapReads(await scoped.names(workingCopyId, 'threads'), name => getThread(workingCopyId, name.slice(0, -5), project, scoped));
      return threads.filter(thread => thread.status === 'open');
    },
    uploadReviewImage: (input) => withLease(input.workingCopyId, async () => images.put(await reviewProject(workspace, input.workingCopyId), input)),
    resolveReviewImages: async (workingCopyId, ids, inline) => withLease(workingCopyId, async () =>
      images.resolve(await reviewProject(workspace, workingCopyId), ids, inline)),
    readResource: (id) => id.startsWith('review_image_') ? images.readResource(id) : attachments.readResource(id),
  };
}

function assertActor(actor: ReviewActor): void { if (actor !== 'human' && actor !== 'agent') throw new DesignError('forbidden', 'A trusted author role is required'); }
function queryFingerprint(input: CommentQuery): string { return createHash('sha256').update(JSON.stringify([input.workingCopyId, input.artboardId, input.pageId, input.status, ...(input.threadId ? [input.threadId] : [])])).digest('hex'); }
function decodeCursor(cursor: string | undefined, fingerprint: string): string | undefined {
  if (!cursor) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof value === 'object' && value !== null && 'fingerprint' in value && value.fingerprint === fingerprint && 'after' in value && typeof value.after === 'string') return validateId(value.after);
  } catch { /* Invalid cursors are client errors. */ }
  throw new DesignError('invalid_input', 'Comment cursor does not match this query');
}
