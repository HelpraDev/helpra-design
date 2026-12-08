import type { SetArtboardApprovalInput, SetArtboardApprovalOutput } from '../../../contracts/artboard-approval.js';
import { DesignError } from '../../../contracts/common.js';
import type { OperationInput } from '../../../contracts/operations.js';
import type { SnapshotReader, SnapshotReadOptions } from '../../../contracts/project-read.types.js';
import type { ApplyChangesResult, ProjectTopology } from '../../../contracts/project.js';
import type { ExternalApprovalCommentRequest } from '../../../contracts/approval-comment.js';
import type { ReviewService } from '../../../contracts/review.js';
import type { ProjectEvents, ProjectEventsInput } from '../../../contracts/project-events.js';
import type { TrashList } from '../../../contracts/trash.js';
import type { TrashLookup } from '../../../project/workflow/trash.js';
import type { WorkflowReview } from '../../../contracts/workflow.js';
import { overlayApprovals, readApprovalState } from '../../../project/approval-state.js';
import { buildApprovalItems } from '../../../project/artboard-approvals.js';
import { acquireSourceLock } from '../../../project/locks.js';
import { hashBytes } from '../../../project/paths.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import { recoverTransactions, serializeSourceWrite } from '../../../project/transactions.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { snapshotReview, type AssignmentChange } from '../../../project/workflow/assignments.js';
import { WorkflowCursors } from '../../../project/workflow/cursor.js';
import { importPayload } from '../../../project/workflow/import-v1.js';
import { readPortableWorkflow, workflowArchiveMembers } from '../../../project/workflow/portable.js';
import type { WorkflowView } from '../../../project/workflow/projection.js';
import type { EntityIdentity, WorkflowActor, WorkflowScope, WorkflowState } from '../../../project/workflow/records.js';
import type { MutationContext } from '../../../project/workflow/receipts.js';
import { approvalProjection } from '../../../project/workflow/state.js';
import { workflowCatalog } from '../../../project/workflow/statuses.js';
import { approvalImageIds, approvalImages, loadReviewImages } from '../../review-payloads.js';
import type { ExternalApprovalNote } from '../../agent/approval-comment.js';
import { orderedJson } from '../git/fingerprint.js';
import { forbidden, projectPermissions, unavailableTarget } from '../policy.js';
import type { ProjectTarget } from '../project-protocol.js';
import type { ExternalStore } from '../store.js';
import type { Subject } from '../subjects.js';
import { descriptors } from '../../../project/workflow/topology.js';
import { filterVisibleTopology, projectVisibleSnapshot } from './visibility.js';

export function workflowActor(subject: Subject): WorkflowActor {
  return { actorId: subject.userId, actorDisplay: subject.name, actorKind: subject.kind,
    channel: subject.channel, credentialId: hashBytes('workflow-credential:' + subject.credentialId) };
}

export function unchangedSource(workingCopyId: string, contentRevision: string): ApplyChangesResult {
  return { workingCopyId, previousRevision: contentRevision, contentRevision, beforeSnapshot: contentRevision,
    afterSnapshot: contentRevision, changedPaths: [], impact: { artboardIds: [] }, diagnostics: [] };
}

function legacyItem({ statusId: _statusId, explicitStatusId: _explicitStatusId, statusDetails: _details, updatedById: _id,
  ...legacy }: WorkflowReview['items'][number]) { return legacy; }

const approvalOperation = 'design_set_artboard_approval';
function externalLegacyRequest({ updatedBy: _author, inlineAttachments, ...operation }: SetArtboardApprovalInput) {
  if (inlineAttachments?.length) throw new DesignError('invalid_input', 'Upload approval attachments before assigning a status.');
  return { ...operation, ...(operation.attachmentIds?.length ? { attachmentIds: [...new Set(operation.attachmentIds)] } : {}) };
}

export class ExternalWorkflow implements WorkflowView {
  private readonly imports = new Map<string, Promise<WorkflowState>>();
  private readonly cursors = new WorkflowCursors();

  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace, private readonly review: ReviewService) {}

  visibility(workingCopyId: string) { return this.store.workflow({ action: 'visibility', workingCopyId }); }

  async checkpointRevisions(workingCopyId: string) {
    const scope = await this.visibility(workingCopyId);
    if (!scope) throw unavailableTarget();
    return this.store.workflow({ action: 'checkpointRevisions', projectKey: scope.projectKey, workingCopyId });
  }

  async hiddenArtboards(workingCopyId: string) {
    const scope = await this.visibility(workingCopyId);
    return new Set(scope?.hidden.filter(row => row.entityKind === 'artboard').map(row => row.entityId));
  }

  async snapshot(workingCopyId: string, reader: SnapshotReader, sourceChunk?: SnapshotReadOptions['sourceChunk']): Promise<SnapshotReader> {
    const scope = await this.visibility(workingCopyId);
    return scope ? projectVisibleSnapshot(reader, scope.hidden, scope.visibilityVersion, sourceChunk) : reader;
  }

  async catalog(workingCopyId: string, root: string, topology: ProjectTopology) {
    const scope = await this.visibility(workingCopyId);
    if (!scope) throw unavailableTarget();
    const visible = filterVisibleTopology(topology, new Set(scope.hidden.map(row => row.entityId)));
    const state = await this.store.workflow({ action: 'read', projectKey: scope.projectKey, workingCopyId });
    // Discovery can show legacy approvals before a workflow operation imports and verifies them.
    return overlayApprovals(visible, state ? approvalProjection(state) : await readApprovalState(root));
  }

  async legacy(workingCopyId: string) {
    const scope = await this.visibility(workingCopyId);
    if (!scope) throw unavailableTarget();
    const state = await this.state(scope);
    return { state: approvalProjection(state), reviewRevision: state.reviewRevision };
  }

  async archiveMembers(workingCopyId: string, root: string, contentRevision: string, topology: Parameters<typeof workflowArchiveMembers>[2]) {
    const scope = await this.visibility(workingCopyId);
    if (!scope || scope.hidden.length) throw unavailableTarget();
    const state = await this.state(scope);
    const saved = await readApprovalState(root);
    const legacy = { ...saved, ...approvalProjection(state), receipts: saved.receipts };
    return workflowArchiveMembers(state, legacy, topology, contentRevision);
  }

  async state(scope: WorkflowScope): Promise<WorkflowState> {
    const existing = await this.store.workflow({ action: 'read', projectKey: scope.projectKey, workingCopyId: scope.workingCopyId });
    if (existing) return existing;
    let pending = this.imports.get(scope.workingCopyId);
    if (!pending) {
      pending = this.withSourceLease(scope.workingCopyId, root => this.importV1(scope, root))
        .finally(() => this.imports.delete(scope.workingCopyId));
      this.imports.set(scope.workingCopyId, pending);
    }
    return pending;
  }

  private async importV1({ projectKey, workingCopyId }: WorkflowScope, root: string) {
    const reader = await this.workspace.openCanonicalSnapshot(workingCopyId, undefined, { readOnly: true });
    const { topology } = await readSnapshotTopology(reader);
    const state = await readApprovalState(root);
    const value = importPayload(state, topology, reader.record.contentRevision, await readPortableWorkflow(root));
    if (!reader.record.available && (Object.keys(value.approvals).length || Object.keys(state.receipts).length || state.sourceReceipts)) {
      await this.workspace.ensureSnapshot(workingCopyId, reader.record.contentRevision);
    }
    const attachments = new Set(topology.artboards.flatMap(({ value: board }) =>
      Object.hasOwn(value.approvals, board.id) ? value.approvals[board.id]?.attachmentIds ?? [] : []));
    for (const id of attachments) {
      try { await loadReviewImages(this.review, workingCopyId, [id]); }
      catch (error) {
        if (!(error instanceof DesignError)) throw error;
        throw new DesignError('review_unavailable', 'A legacy approval attachment could not be verified.');
      }
    }
    return this.store.workflow({ action: 'importV1', projectKey, workingCopyId, value, now: Date.now() });
  }

  async list(target: ProjectTarget, includeUsage?: boolean) { return workflowCatalog(await this.state(target), includeUsage); }

  async get(input: OperationInput<'design_get_artboard_workflow'>, target: ProjectTarget, subject: Subject): Promise<WorkflowReview> {
    const state = await this.state(target);
    const { contentRevision, items } = await this.visibleItems(target.workingCopyId);
    const review = snapshotReview(items.filter(item => !input.pageId || input.pageId === item.pageId), state, contentRevision);
    const filter = [input.pageId, sorted(input.artboardIds), sorted(input.statusIds), input.category];
    const binding = this.bind(subject, target, 'assignments', [filter, contentRevision, review.reviewRevision, review.workflowVersion, review.visibilityVersion]);
    const offset = this.cursors.decode(binding, input.cursor)?.after ?? 0;
    const selected = review.items.filter(item => (!input.artboardIds || input.artboardIds.includes(item.artboardId)) &&
      (!input.statusIds || input.statusIds.includes(item.statusId)) && (!input.category || input.category === item.status));
    const end = offset + (input.limit ?? 50);
    return { ...review, items: await approvalImages(this.review, target.workingCopyId, selected.slice(offset, end)),
      nextCursor: end < selected.length ? this.cursors.encode(binding, 0, end) : undefined };
  }

  async set(input: OperationInput<'design_set_artboard_workflow'>, target: ProjectTarget, subject: Subject): Promise<WorkflowReview> {
    const { workingCopyId: _copy, operationId, ...assignment } = input;
    const result = await this.assign('design_set_artboard_workflow', input, target, subject, operationId, assignment);
    return { ...result, items: await approvalImages(this.review, target.workingCopyId, result.items) };
  }

  async approvalImagesToStage(input: SetArtboardApprovalInput | OperationInput<'design_set_artboard_workflow'>,
    target: ProjectTarget, subject: Subject): Promise<string[]> {
    const operation = 'statusId' in input ? input : externalLegacyRequest(input);
    const { attachmentIds = [], expectedArtboardApprovalVersion, operationId, expectedRevision } = operation;
    const artboardId = 'statusId' in operation
      ? operation.artboardIds.length === 1 ? operation.artboardIds[0] : undefined
      : operation.artboardId;
    if (!attachmentIds.length || !artboardId || !expectedArtboardApprovalVersion || !operationId || !expectedRevision) return attachmentIds;
    const action = 'statusId' in operation ? 'design_set_artboard_workflow' : approvalOperation;
    const context = this.context(target, subject, expectedRevision, action, operationId, operation);
    await this.state(target);
    // The grant exemption applies only to the saved version. The write rechecks that version.
    return this.store.workflow({ action: 'approvalImagesToStage', ...context, artboardId,
      approvalVersion: expectedArtboardApprovalVersion, attachmentIds });
  }

  async setLegacy(input: SetArtboardApprovalInput, target: ProjectTarget, subject: Subject): Promise<SetArtboardApprovalOutput> {
    const operation = externalLegacyRequest(input);
    const { operationId, expectedRevision, expectedReviewRevision } = operation;
    if (!operationId || !expectedRevision || !expectedReviewRevision) {
      throw new DesignError('precondition_required', 'Provide operationId, expectedRevision and expectedReviewRevision.');
    }
    const artboardIds = input.artboardId ? [input.artboardId] : input.artboardIds ?? [];
    const preconditions = { expectedRevision, expectedReviewRevision };
    const normalized = await approvalImageIds(this.review, { ...operation, ...preconditions, operationId });
    const assigned = await this.assign(approvalOperation, operation, target, subject, operationId, {
      ...preconditions, artboardIds, statusId: normalized.status,
      expectedArtboardApprovalVersion: normalized.expectedArtboardApprovalVersion,
      note: normalized.note !== undefined ? normalized.note : normalized.comment, attachmentIds: normalized.attachmentIds,
    });
    return { ...unchangedSource(input.workingCopyId, assigned.contentRevision), reviewRevision: assigned.reviewRevision,
      reviewSequence: assigned.reviewSequence, counts: assigned.countsByCategory,
      updated: await approvalImages(this.review, input.workingCopyId, assigned.items.map(legacyItem)) };
  }

  async approvalNote(input: ExternalApprovalCommentRequest, artboardId: string, target: ProjectTarget, subject: Subject): Promise<ExternalApprovalNote & { operationId: string }> {
    const approval = 'workflowOperation' in input ? input.workflowOperation : externalLegacyRequest(input.approvalOperation);
    const action = 'statusId' in approval ? 'design_set_artboard_workflow' : approvalOperation;
    const requestedId = 'statusId' in approval ? approval.artboardIds[0] : approval.artboardId;
    const { operationId, expectedRevision, workingCopyId } = approval;
    if (!operationId || !expectedRevision || workingCopyId !== target.workingCopyId || requestedId !== artboardId) throw unavailableTarget();
    if ((await this.hiddenArtboards(workingCopyId)).has(artboardId)) throw unavailableTarget();
    const ctx = this.context(target, subject, expectedRevision, action, operationId, approval);
    const receipt = await this.store.workflow({ action: 'approvalReceipt', ...ctx });
    if (!receipt && action !== approvalOperation) throw unavailableTarget();
    const state = receipt?.review.items.find(item => item.artboardId === artboardId)?.approval;
    if (!receipt || !state || (!state.note && !state.attachmentIds?.length)) throw new DesignError('invalid_input', 'The saved approval has no note to send.');
    if (!projectPermissions(subject, target).includes('canvas.edit') && !['approved', 'needs_rework'].includes(state.status)) throw forbidden();
    if (receipt.review.reviewRevision !== input.expectedReviewRevision) throw new DesignError('review_conflict', 'Approval receipt differs from this discussion.');
    return { operationId, ownerId: subject.userId, visibilityVersion: target.visibilityVersion, note: {
      fingerprint: ctx.fingerprint, artboardId, projectId: target.portableProjectId, contentRevision: expectedRevision,
      body: state.note ?? '', attachmentIds: state.attachmentIds, observedRenderId: input.observedRenderId,
    } };
  }

  private async assign(operation: string, raw: unknown, target: ProjectTarget, subject: Subject, operationId: string,
    input: Omit<AssignmentChange, 'reviewOnly'>) {
    await this.state(target);
    return this.withSourceLease(target.workingCopyId, async () => {
      const { items, contentRevision } = await this.visibleItems(target.workingCopyId);
      const context = this.context(target, subject, contentRevision, operation, operationId, raw);
      const result = await this.store.workflow({ action: 'assign', ...context, items, input: {
        ...input, reviewOnly: !projectPermissions(subject, target).includes('canvas.edit'),
      } });
      if (result.changed) this.workspace.notifyWorkflowChanged(target.workingCopyId);
      return result.review;
    });
  }

  async manage(input: OperationInput<'design_manage_workflow_statuses'>, target: ProjectTarget, subject: Subject) {
    await this.state(target);
    return this.withSourceLease(target.workingCopyId, async () => {
      const { contentRevision } = await this.workspace.revision(target.workingCopyId);
      const ctx = this.context(target, subject, contentRevision, 'design_manage_workflow_statuses', input.operationId, input);
      const canMoveCategory = projectPermissions(subject, target).includes('approvals.set_status');
      const result = await this.store.workflow({ action: 'manage', ...ctx, input, canMoveCategory });
      if (result.changed) this.workspace.notifyWorkflowChanged(target.workingCopyId);
      return result.catalog;
    });
  }

  async events(input: ProjectEventsInput, target: ProjectTarget, subject: Subject): Promise<ProjectEvents> {
    await this.state(target);
    const { entityKind, entityId } = input;
    const filter = { entityKind, entityId, actions: sorted(input.actions), includeDetails: input.includeDetails || undefined };
    const binding = this.bind(subject, target, 'events', filter);
    const cursor = this.cursors.decode(binding, input.cursor);
    const { more, watermark, ...result } = await this.store.workflow({ action: 'events', projectKey: target.projectKey,
      workingCopyId: target.workingCopyId, filter, watermark: cursor?.upper, after: cursor?.after, limit: input.limit ?? 50 });
    const last = result.items.at(-1);
    return { ...result, nextCursor: more && last ? this.cursors.encode(binding, watermark, last.seq) : undefined };
  }

  async trash(input: OperationInput<'design_list_trash'>, target: ProjectTarget, subject: Subject): Promise<TrashList> {
    const scope = await this.visibility(target.workingCopyId);
    if (!scope) throw unavailableTarget();
    const binding = this.bind(subject, target, 'trash', [input.entityKind, input.parentId, scope.visibilityVersion]);
    const start = this.cursors.decode(binding, input.cursor)?.after ?? 0;
    const entries = (await this.store.workflow({ action: 'trash', projectKey: scope.projectKey, workingCopyId: scope.workingCopyId,
      includeDetails: input.includeDetails }))
      .filter(row => (!input.entityKind || input.entityKind === row.entityKind) && (!input.parentId || input.parentId === row.parentId));
    const end = start + (input.limit ?? 50);
    return { visibilityVersion: scope.visibilityVersion, items: entries.slice(start, end),
      nextCursor: end < entries.length ? this.cursors.encode(binding, 0, end) : undefined };
  }

  async delete(target: ProjectTarget, subject: Subject, operation: string, input: {
    operationId: string; expectedRevision: string; expectedVisibilityVersion?: number;
  }, targets: EntityIdentity[], options?: { legacyArtboard?: boolean; sourceDiff?: boolean }) {
    await this.state(target);
    const value = await this.withSourceLease(target.workingCopyId, async () => {
      const raw = await this.canonicalEntities(target.workingCopyId);
      if (!raw.available && raw.contentRevision === input.expectedRevision) {
        await this.workspace.ensureSnapshot(target.workingCopyId, raw.contentRevision);
      }
      const ctx = this.context(target, subject, raw.contentRevision, operation, input.operationId, options?.sourceDiff ? input : [input, targets]);
      // Older source deletion receipts included the derived targets in the fingerprint.
      const compatibleFingerprint = options?.sourceDiff ? hashBytes(orderedJson([input, targets])) : undefined;
      return this.store.workflow({ action: 'delete', ...ctx, descriptors: raw.descriptors, targets, legacyArtboard: options?.legacyArtboard,
        compatibleFingerprint,
        expectedRevision: input.expectedRevision, expectedVisibilityVersion: input.expectedVisibilityVersion });
    });
    this.notifyVisibility(target, value);
    return value;
  }

  sourceDeletionReceipt(target: ProjectTarget, subject: Subject, operation: string, input: { operationId: string; expectedRevision: string }) {
    const ctx = this.context(target, subject, input.expectedRevision, operation, input.operationId, input);
    return this.store.workflow({ action: 'sourceDeletionReceipt', ...ctx });
  }

  async restore(target: ProjectTarget, subject: Subject, operation: string, input: {
    operationId: string; expectedRevision: string; expectedVisibilityVersion?: number; expectedVersion?: number;
  }, lookup: TrashLookup) {
    await this.state(target);
    const value = await this.withSourceLease(target.workingCopyId, async () => {
      const raw = await this.canonicalEntities(target.workingCopyId);
      const ctx = this.context(target, subject, raw.contentRevision, operation, input.operationId, [input, lookup]);
      return this.store.workflow({ action: 'restore', ...ctx, descriptors: raw.descriptors, lookup,
        expectedRevision: input.expectedRevision, expectedVisibilityVersion: input.expectedVisibilityVersion, expectedVersion: input.expectedVersion });
    });
    this.notifyVisibility(target, value);
    return value;
  }

  private notifyVisibility(target: ProjectTarget, value: { changed: boolean; contentRevision: string; entries: EntityIdentity[] }) {
    if (value.changed) this.workspace.notifyVisibilityChanged(target.workingCopyId, value.contentRevision,
      value.entries.filter(item => item.entityKind === 'artboard').map(item => item.entityId));
  }

  private async withSourceLease<T>(workingCopyId: string, run: (root: string) => Promise<T>) {
    const entry = (await this.workspace.listWorkingCopies()).find(row => row.workingCopyId === workingCopyId);
    if (!entry) throw unavailableTarget();
    return serializeSourceWrite(entry.rootPath, async () => {
      const release = await acquireSourceLock(entry.rootPath);
      try {
        await recoverTransactions(entry.rootPath);
        return await run(entry.rootPath);
      } finally { await release(); }
    });
  }

  private async visibleItems(workingCopyId: string) {
    const reader = await this.workspace.openSnapshot(workingCopyId, undefined, { readOnly: true });
    const { topology } = await readSnapshotTopology(reader);
    return { contentRevision: reader.record.contentRevision, items: buildApprovalItems(topology) };
  }

  private async canonicalEntities(workingCopyId: string) {
    const reader = await this.workspace.openCanonicalSnapshot(workingCopyId, undefined, { readOnly: true });
    const source = await readSnapshotTopology(reader);
    return { contentRevision: reader.record.contentRevision, available: reader.record.available, descriptors: descriptors(reader, source) };
  }

  private bind(subject: Subject, target: ProjectTarget, operation: string, filter: unknown) {
    return [operation, target.projectKey, target.workingCopyId, target.aclVersion, subject.userId, subject.credentialId, subject.authEpoch, filter];
  }

  private context(target: ProjectTarget, subject: Subject, contentRevision: string, operation: string, operationId: string, raw: unknown): MutationContext {
    return { projectKey: target.projectKey, workingCopyId: target.workingCopyId, actor: workflowActor(subject),
      now: Date.now(), contentRevision, operation, operationId, fingerprint: hashBytes(orderedJson(raw)) };
  }
}

function sorted<T extends string>(values?: T[]): T[] | undefined { return values && [...new Set(values)].sort(); }
