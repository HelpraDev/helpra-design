import { z } from 'zod';
import { DesignError, hashSchema, idSchema, revisionSchema } from '../../contracts/common.js';
import type { ApprovalCommentRequest, ApprovalCommentResult } from '../../contracts/approval-comment.js';
import type { RendererService, RenderRecord } from '../../contracts/render.js';
import type { ReviewService, Thread, ThreadCreationIdentity } from '../../contracts/review.js';
import { attachmentIdsSchema } from '../../contracts/review-image.js';
import { approvalRevision, readApprovalState, approvalOperationFingerprint, type LegacyApprovalState } from '../../project/approval-state.js';
import { ownProperty } from '../../shared/own-property.js';
import { acquireSourceLock } from '../../project/locks.js';
import { hashBytes } from '../../project/paths.js';
import { readSnapshotTopology } from '../../project/snapshot-topology.js';
import { serializeSourceWrite } from '../../project/transactions.js';
import { recoverExistingLocalWorkflow } from '../../project/workflow/local-store.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { ReviewStore } from '../../review/storage.js';
import { approvalCreationReceipt, findCreatedThread } from '../../review/thread-creation-receipt.js';

const journalSchema = z.strictObject({
  fingerprint: hashSchema, artboardId: idSchema, projectId: idSchema, contentRevision: revisionSchema,
  body: z.string().max(2000), attachmentIds: attachmentIdsSchema.optional(), observedRenderId: idSchema.optional(),
});
type FrozenNote = z.infer<typeof journalSchema>;
export interface ExternalApprovalNote {
  ownerId: string;
  visibilityVersion: number;
  note: FrozenNote;
}

function savedNoteApproval(state: LegacyApprovalState, receipt: LegacyApprovalState['receipts'][string],
  operationId: string, artboardId: string, revision: string, topology: Awaited<ReturnType<typeof readSnapshotTopology>>['topology'],
  expectedReviewRevision: string) {
  const approval = ownProperty(state.approvals, artboardId) ?? null;
  const note = receipt.note;
  if (note) {
    if (note.artboardId !== artboardId || note.contentRevision !== revision ||
      note.reviewRevision !== expectedReviewRevision) {
      throw new DesignError('review_conflict', 'The approval note changed before it could be prepared');
    }
    if (JSON.stringify(approval) !== JSON.stringify(note.approval) ||
      (note.approvalSequence !== undefined && note.approvalSequence !== ownProperty(state.approvalVersions, artboardId))) {
      throw new DesignError('review_conflict', 'A newer approval replaced this note before a discussion was reserved',
        { supersededApprovalOperationId: operationId });
    }
    return note.approval;
  }
  // Older receipts only certify the full saved review revision.
  if (state.sequence !== receipt.sequence || approvalRevision(state, topology) !== expectedReviewRevision) {
    throw new DesignError('review_conflict', 'The approval note changed before it could be prepared');
  }
  return approval;
}

export class ApprovalComments {
  private readonly store: ReviewStore;
  constructor(private readonly workspace: ProjectWorkspace, private readonly review: ReviewService, private readonly renderer: RendererService,
    private readonly requireSavedSource = false) {
    this.store = new ReviewStore(workspace);
  }

  async materialize(workingCopyId: string, artboardId: string, input: ApprovalCommentRequest): Promise<ApprovalCommentResult> {
    const operation = input.approvalOperation;
    const { operationId, expectedRevision } = operation;
    if (!operationId || !expectedRevision || operation.workingCopyId !== workingCopyId || operation.artboardId !== artboardId) {
      throw new DesignError('invalid_input', 'Approval operation does not match this artboard');
    }
    // The write normalizes resolved attachment IDs before fingerprinting the operation.
    const normalized = operation.attachmentIds?.length ? { ...operation, attachmentIds: [...new Set(operation.attachmentIds)] } : operation;
    const fingerprint = approvalOperationFingerprint(normalized);
    const key = this.noteKey(workingCopyId, artboardId, operationId);
    const note = await this.snapshot(workingCopyId, artboardId, input, key, operationId, expectedRevision, fingerprint);
    return this.createDiscussion(workingCopyId, artboardId, operationId, key, note);
  }

  materializeExternal(workingCopyId: string, artboardId: string, operationId: string, external: ExternalApprovalNote): Promise<ApprovalCommentResult> {
    const key = this.noteKey(workingCopyId, artboardId, operationId, external.ownerId);
    return this.createDiscussion(workingCopyId, artboardId, operationId, key, external.note, external);
  }

  private noteKey(workingCopyId: string, artboardId: string, operationId: string, ownerId?: string): string {
    return hashBytes(JSON.stringify([...(ownerId ? [ownerId] : []), workingCopyId, artboardId, operationId])).slice('sha256:'.length);
  }

  private async createDiscussion(workingCopyId: string, artboardId: string, operationId: string, key: string, note: FrozenNote, external?: ExternalApprovalNote) {
    const identity: ThreadCreationIdentity = { key, fingerprint: note.fingerprint, sourceApprovalOperationId: operationId, observation: 'generated-handoff-preview' };
    const target = { projectId: note.projectId, artboardId, kind: 'region' as const };
    const existing = await findCreatedThread(this.store, { workingCopyId, target }, approvalCreationReceipt(identity), this.review.getThread);
    if (existing) return this.result(existing, operationId);
    const { render, generated } = await this.observation(workingCopyId, note, external?.visibilityVersion);
    if (!this.review.createThreadOnce) throw new DesignError('review_unavailable', 'Approval discussions are unavailable');
    const thread = await this.review.createThreadOnce({
      workingCopyId, body: note.body, attachmentIds: note.attachmentIds, changeScope: { kind: 'artboard', artboardId },
      target: { ...target, rect: { x: 0, y: 0, ...render.viewport } },
      observed: {
        contentRevision: render.contentRevision, renderId: render.renderId, viewport: render.viewport,
        theme: render.theme, scenario: render.scenario, scroll: { x: 0, y: 0 },
      },
    }, { ...identity, observation: generated ? 'generated-handoff-preview' : 'observed-render' }, external?.ownerId);
    return this.result(thread, operationId);
  }

  private async snapshot(workingCopyId: string, artboardId: string, input: ApprovalCommentRequest, key: string,
    operationId: string, revision: string, fingerprint: string): Promise<FrozenNote> {
    const root = await this.store.root(workingCopyId);
    const filename = key + '.json';
    return serializeSourceWrite(root, async () => {
      const unlock = await acquireSourceLock(root);
      try {
        const previous = await this.store.optional(workingCopyId, 'approval-comments', filename);
        if (previous !== undefined) {
          const note = journalSchema.parse(previous);
          if (note.fingerprint !== fingerprint || note.artboardId !== artboardId) throw new DesignError('operation_conflict', 'Approval operation has different contents');
          return note;
        }
        await recoverExistingLocalWorkflow(root);
        const state = await readApprovalState(root);
        const receipt = ownProperty(state.receipts, operationId);
        if (receipt?.fingerprint !== fingerprint) throw new DesignError('operation_conflict', 'Approval operation could not be verified');
        const reader = await this.workspace.openSnapshot(workingCopyId, revision, { requireSaved: this.requireSavedSource });
        const { manifest, topology } = await readSnapshotTopology(reader);
        const approval = savedNoteApproval(state, receipt, operationId, artboardId, revision, topology, input.expectedReviewRevision);
        if (!approval || (!approval.note && !approval.attachmentIds?.length)) throw new DesignError('invalid_input', 'There is no saved approval note to send');
        if (!topology.artboards.some(item => item.value.id === artboardId)) throw new DesignError('missing_reference', 'The approved artboard is missing from the observed revision');
        const snapshot: FrozenNote = {
          fingerprint, artboardId, projectId: manifest.projectId, contentRevision: revision,
          observedRenderId: input.observedRenderId, body: approval.note ?? '', attachmentIds: approval.attachmentIds,
        };
        await this.store.write(workingCopyId, 'approval-comments', filename, JSON.stringify(journalSchema.parse(snapshot)));
        return snapshot;
      } finally { await unlock(); }
    });
  }

  private async observation(workingCopyId: string, note: FrozenNote, visibilityVersion?: number): Promise<{ render: RenderRecord; generated: boolean }> {
    if (note.observedRenderId) {
      const record = await this.renderer.getRender(note.observedRenderId).catch(error => {
        if (error instanceof DesignError && error.code === 'render_not_found') return undefined;
        throw error;
      });
      if (record?.status === 'ready' && record.workingCopyId === workingCopyId && record.projectId === note.projectId
        && record.artboardId === note.artboardId && record.contentRevision === note.contentRevision &&
        (visibilityVersion === undefined || (record.visibilityVersion ?? 1) === visibilityVersion)) {
        return { render: record, generated: false };
      }
    }
    const render = await this.renderer.render({ workingCopyId, artboardId: note.artboardId, contentRevision: note.contentRevision });
    if (render.status !== 'ready' || render.contentRevision !== note.contentRevision) {
      throw new DesignError('render_not_found', 'The saved revision could not be rendered for the approval discussion');
    }
    return { render, generated: true };
  }

  private result(thread: Thread, sourceApprovalOperationId: string): ApprovalCommentResult {
    const message = thread.messages[0];
    if (!message) throw new DesignError('missing_reference', 'The approval discussion has no saved message');
    return { threadId: thread.id, threadVersion: thread.threadVersion, messageId: message.id, sourceApprovalOperationId };
  }
}
