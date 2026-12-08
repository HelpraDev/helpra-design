import { createHash } from 'node:crypto';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { drawingGeometryAnchor, visibleReviewThread } from './drawing-observation.js';
import { commentListPage, commentQueryKey } from '../contracts/comment-list-page.js';
import { commentMembershipHashes } from './comment-membership.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { captureRefSchema } from '../contracts/render.js';
import { artboardSchema } from '../contracts/project.js';
import type { ProjectContext, WorkspaceService } from '../contracts/project.js';
import type { CreationOptions } from './creation-topology.js';
import { reviewProject, type ReviewProject } from './project.js';
import { verifyCommentScope, withCommentScopeLease } from './comment-status-scope.js';
import { compareComment } from './comparison.js';
import { commentQuerySchema, deleteThreadInputSchema, markAddressedInputSchema, setThreadStatusInputSchema, threadCoreSchema, type AnchorResolution, type CommentList, type CommentQuery, type DeleteThreadInput, type DeleteThreadResult, type MarkAddressedInput, type ReviewActor, type ReviewEvidencePort, type ReviewService, type SetThreadStatusInput, type Thread } from '../contracts/review.js';
import { originalCaptures, originalUnavailable, portableReviewLease } from './original-captures.js';
import { ReviewImages } from './review-images.js';
import { Attachments } from './attachments.js';
import { createAnchorResolver } from './anchors.js';
import { createThreadWriter } from './thread-creation.js';
import { markCreatedThreadDeleted } from './thread-creation-receipt.js';
import { reactivateHistory, threadSnapshotRevisions } from './reactivate-history.js';
import { validateAddressedEvidence } from './evidence.js';
import { ReviewStore, validateId } from './storage.js';
import { messageOwner } from './message-owner.js';
import { writeThreadReply } from './thread-reply.js';

export interface ReviewChangedNotification {
  workingCopyId: string;
  threadId?: string;
  thread?: Thread;
  artboardId?: string;
  action: 'created' | 'replied' | 'updated' | 'deleted';
}

const threadSchema = threadCoreSchema.extend({ originalCapture: captureRefSchema.optional() });
const reviewMutationLock = 'review-mutations';
export function createReviewService(workspace: WorkspaceService, options: CreationOptions & { evidence: ReviewEvidencePort; serialReads?: boolean;
  allowRenderlessSketch?: boolean; hiddenArtboards?: (workingCopyId: string) => Promise<ReadonlySet<string>>;
  onReviewChanged?: (event: ReviewChangedNotification) => void }): ReviewService & { drainOriginals(): Promise<void> } {
  const { evidence } = options;
  const mapReads = async <T, R>(values: T[], read: (value: T) => Promise<R>): Promise<R[]> => {
    // A discussion page can otherwise start a render and DOM replay for every artboard at once.
    const concurrency = options.serialReads ? 1 : 4;
    const result: R[] = [];
    for (let offset = 0; offset < values.length; offset += concurrency) {
      result.push(...await Promise.all(values.slice(offset, offset + concurrency).map(read)));
    }
    return result;
  };
  const store = new ReviewStore(workspace);
  const readSnapshot: WorkspaceService['getSnapshot'] = (workingCopyId, revision) => options.requireCurrentSavedSnapshot
    ? workspace.getSnapshot(workingCopyId, revision) : workspace.ensureSnapshot(workingCopyId, revision, { transient: true });
  const images = new ReviewImages(workspace);
  const attachments = new Attachments(workspace, store, evidence, readSnapshot);
  const resolveAnchor = createAnchorResolver(workspace, store, evidence);
  const resolveThreadAnchor = (workingCopyId: string, thread: Thread, renderId: string, project?: ProjectContext, reader?: Pick<ReviewStore, 'optional'>) =>
    resolveAnchor({ workingCopyId, anchor: thread.target, renderId }, project, reader, thread.drawingGeometry || !thread.observed.renderId ? undefined : thread.observed);

  async function readStoredThread(workingCopyId: string, threadId: string, project: ReviewProject,
    reader: Pick<ReviewStore, 'optional'>): Promise<Thread> {
    const raw = await reader.optional(workingCopyId, 'threads', `${validateId(threadId)}.json`);
    if (raw === undefined) throw new DesignError('missing_reference', 'Comment thread was not found');
    const parsed = threadSchema.safeParse(raw);
    if (project.workingCopyId !== workingCopyId || !parsed.success || parsed.data.id !== threadId || parsed.data.projectId !== project.projectId || parsed.data.target.projectId !== project.projectId) throw new DesignError('invalid_input', 'Stored comment thread failed validation');
    return parsed.data;
  }

  async function getThread(workingCopyId: string, threadId: string, validatedProject?: ReviewProject, reader?: Pick<ReviewStore, 'optional'>,
    hidden?: ReadonlySet<string> | null): Promise<Thread> {
    const project = validatedProject ?? await reviewProject(workspace, workingCopyId);
    const thread = await readStoredThread(workingCopyId, threadId, project, reader ?? store.forProject(project));
    const unavailable = hidden === undefined ? await options.hiddenArtboards?.(workingCopyId) : hidden;
    if (!visibleReviewThread(thread, unavailable)) throw new DesignError('missing_reference', 'Comment thread was not found');
    return hydrateThread(workingCopyId, thread);
  }

  async function readThread(workingCopyId: string, threadId: string): Promise<Thread> {
    if (threadId === reviewMutationLock) throw new DesignError('missing_reference', 'Comment thread was not found');
    const project = await reviewProject(workspace, workingCopyId);
    const reader = store.forProject(project);
    return reader.locked(workingCopyId, threadId, () => getThread(workingCopyId, threadId, project, reader));
  }

  function hydrateThread(workingCopyId: string, thread: Thread): Thread {
    return thread.originalCapture ? { ...thread, originalCapture: attachments.hydrate(workingCopyId, thread.originalCapture) } : thread;
  }

  async function save(workingCopyId: string, thread: Thread, project: ReviewProject, reactivating = false): Promise<Thread> {
    await store.forProject(project).write(workingCopyId, 'threads', `${thread.id}.json`, async root => {
      if (reactivating) thread = await reactivateHistory(root, thread);
      const portable = thread.originalCapture ? { ...thread, originalCapture: attachments.portable(thread.originalCapture) } : thread;
      return JSON.stringify(threadSchema.parse(portable), null, 2);
    }, thread.status === 'resolved' ? [] : threadSnapshotRevisions(thread));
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
      return save(workingCopyId, updated, project, thread.status === 'resolved' && updated.status !== 'resolved');
    });
  }

  const { prepareThread, probeSubmission, readSubmission, rejectSubmission } = createThreadWriter({
    workspace, options, evidence, readSnapshot, images, attachments, store, withLease, save,
    getThread: (copy, id) => getThread(copy, id, undefined, undefined, null),
    onCreated: (workingCopyId, thread) => {
      originals.schedule(workingCopyId, thread);
      changed(workingCopyId, thread, 'created');
    },
  });

  const editMessage: NonNullable<ReviewService['editMessage']> = (input, editor) => withLease(input.workingCopyId, async () => {
    const project = await reviewProject(workspace, input.workingCopyId);
    const saved = await mutate(input.workingCopyId, input.threadId, input.expectedThreadVersion, project, async thread => {
      const message = thread.messages.find(message => message.id === input.editMessageId);
      if (!message) throw new DesignError('missing_reference', 'Message is unavailable');
      if (!editor.admin && messageOwner(thread, message.id) !== editor.userId) throw new DesignError('forbidden', 'Only the author can edit this message');
      if (!input.body && !message.attachments?.length) throw new DesignError('invalid_input', 'A message requires text or an attachment');
      const { addressed: _evidence, ...rest } = thread;
      return { ...rest, threadVersion: thread.threadVersion + 1, updatedAt: new Date().toISOString(), status: 'open',
        messages: thread.messages.map(item => item.id === message.id ? { ...item, body: input.body } : item) };
    });
    changed(input.workingCopyId, saved, 'updated');
    return saved;
  });

  async function setThreadStatus(raw: SetThreadStatusInput, actor: ReviewActor): Promise<Thread> {
    if (actor !== 'human') throw new DesignError('forbidden', 'Only a human can resolve or reopen a comment');
    const parsed = setThreadStatusInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid comment status input');
    const input = parsed.data;
    const { workingCopyId, threadId, expectedThreadVersion, scope } = input;
    const update = (lockedRoot?: string) => withLease(workingCopyId, async () => {
      const project = await reviewProject(workspace, workingCopyId);
      if (lockedRoot && lockedRoot !== project.rootPath) throw new DesignError('source_conflict', 'Review working copy moved');
      const saved = await mutate(workingCopyId, threadId, expectedThreadVersion, project, async (thread) => {
        if (scope) await verifyCommentScope(workspace, workingCopyId, scope, thread.target.artboardId, options);
        const { addressed: previousEvidence, ...rest } = thread;
        return { ...rest, ...(input.status === 'resolved' && previousEvidence ? { addressed: previousEvidence } : {}), threadVersion: thread.threadVersion + 1, status: input.status, updatedAt: new Date().toISOString() };
      });
      changed(workingCopyId, saved, 'updated');
      return saved;
    });
    if (!scope) return update();
    const root = await store.root(workingCopyId);
    return withCommentScopeLease(root, () => update(root));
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
        await markCreatedThreadDeleted(projectStore, input.workingCopyId, thread);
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
          await markCreatedThreadDeleted(projectStore, workingCopyId, thread);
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
    const scopeArtboards = await artboardsForCommentScope(input, contentRevision);
    const hidden = await options.hiddenArtboards?.(input.workingCopyId);
    const read = (id: string) => readStoredThread(input.workingCopyId, id, project, reader).catch((error: unknown) => {
      if (error instanceof DesignError && error.code === 'missing_reference') return undefined;
      throw error;
    });
    const threads = input.threadId ? [await read(input.threadId)] :
      await mapReads(await reader.names(input.workingCopyId, 'threads'), name => read(name.slice(0, -5)));
    const visible = threads.filter((thread): thread is Thread => Boolean(thread &&
      visibleReviewThread(thread, hidden) && (!input.artboardId || thread.target.artboardId === input.artboardId) &&
      (!scopeArtboards || scopeArtboards.has(thread.target.artboardId))));
    const fingerprint = createHash('sha256').update(commentQueryKey(input)).digest('hex');
    const { page, total, nextCursor, resolvedCount } = commentListPage(input, visible, fingerprint);
    const renders = new Map<string, Promise<Awaited<ReturnType<ReviewEvidencePort['getRender']>> | undefined>>();
    const warnings: Diagnostic[] = [];
    let drawingTopology: ReturnType<typeof readSnapshotTopology> | undefined;
    const items = await mapReads(page, async (stored) => {
      const thread = hydrateThread(input.workingCopyId, stored);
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
    return { projectId: project.projectId, workingCopyId: input.workingCopyId, contentRevision, threads: items,
      coverage: { complete: warnings.length === 0, known: total, unknown: warnings.length, warnings }, warnings,
      ...(nextCursor ? { nextCursor } : {}), ...commentMembershipHashes(visible, resolvedCount) };
  }

  async function artboardsForCommentScope({ workingCopyId, pageId, canvasId }: CommentQuery, revision: string): Promise<Set<string> | undefined> {
    if (!pageId && !canvasId) return undefined;
    if (canvasId || workspace.workflowView?.()) {
      const reader = await workspace.openSnapshot(workingCopyId, revision, { requireSaved: options.requireCurrentSavedSnapshot });
      const { topology } = await readSnapshotTopology(reader);
      const pages = new Set(topology.pages.filter(({ value }) =>
        (!canvasId || value.canvasId === canvasId) && (!pageId || value.id === pageId),
      ).map(({ value }) => value.id));
      return new Set(topology.artboards.filter(({ value }) => pages.has(value.pageId)).map(({ value }) => value.id));
    }
    const record = await workspace.ensureSnapshot(workingCopyId, revision, { transient: true });
    const ids = new Set<string>();
    for (const file of record.files.filter((file) => file.path.endsWith('/artboard.json'))) {
      const parsed = artboardSchema.safeParse(JSON.parse((await workspace.readFile(workingCopyId, file.path, revision)).content) as unknown);
      if (parsed.success && parsed.data.pageId === pageId) ids.add(parsed.data.id);
    }
    return ids;
  }

  const acquireMutationLease: ReviewService['acquireMutationLease'] = (workingCopyId, portable) => {
    const acquire = () => store.acquire(workingCopyId, reviewMutationLock);
    if (!portable) return acquire();
    return portableReviewLease(acquire, async checked => {
      const project = await reviewProject(workspace, workingCopyId);
      const reader = store.forProject(project);
      const ids: string[] = [];
      const hidden = await options.hiddenArtboards?.(workingCopyId);
      for (const filename of await reader.names(workingCopyId, 'threads')) {
        portable.checkDeadline();
        const id = filename.slice(0, -5);
        if (!checked.has(id)) {
          const thread = await getThread(workingCopyId, id, project, reader, null);
          if (thread.originalCapturePending && !hidden?.has(thread.target.artboardId)) ids.push(id);
        }
      }
      return ids;
    }, async id => originals.read(workingCopyId, await getThread(workingCopyId, id)), portable.checkDeadline);
  };
  async function withLease<T>(workingCopyId: string, action: () => Promise<T>): Promise<T> {
    const release = await acquireMutationLease(workingCopyId);
    try { return await action(); } finally { await release(); }
  }
  return {
    acquireMutationLease, listComments, getThread: readThread, resolveAnchor, resolveThreadAnchor,
    ensureOriginal: originals.read, drainOriginals: originals.drain,
    probeSubmission, readSubmission, rejectSubmission, prepareThread: (input, actor, ownerId, signal) => prepareThread(input, actor, undefined, ownerId, signal, true),
    createThread: async (input, actor, ownerId, signal) => (await prepareThread(input, actor, undefined, ownerId, signal))(),
    createThreadOnce: async (input, identity, ownerId) => (await prepareThread(input, 'human', identity, ownerId))(),
    replyThread: (input, actor, ownerId) => withLease(input.workingCopyId, () => writeThreadReply(input, actor, ownerId, {
      workspace, store, images, getThread, save, onReplied: (copy, thread) => changed(copy, thread, 'replied'),
    })),
    editMessage,
    setThreadStatus,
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
      const hidden = await options.hiddenArtboards?.(workingCopyId);
      const threads = (await mapReads(await scoped.names(workingCopyId, 'threads'), name => getThread(workingCopyId, name.slice(0, -5), project, scoped, null)))
        .filter(thread => visibleReviewThread(thread, hidden));
      return threads.filter(thread => thread.status === 'open');
    },
    uploadReviewImage: (input, signal) => withLease(input.workingCopyId, async () => {
      signal?.throwIfAborted();
      const project = await reviewProject(workspace, input.workingCopyId);
      signal?.throwIfAborted();
      return images.put(project, input);
    }),
    resolveReviewImages: async (workingCopyId, ids, inline) => withLease(workingCopyId, async () =>
      images.resolve(await reviewProject(workspace, workingCopyId), ids, inline)),
    readResource: (id) => id.startsWith('review_image_') ? images.readResource(id) : attachments.readResource(id),
  };
}
