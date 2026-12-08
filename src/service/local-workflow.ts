import type { DatabaseSync } from 'node:sqlite';
import { DesignError } from '../contracts/common.js';
import type { OperationActor, OperationInput } from '../contracts/operations.js';
import type { ReviewService } from '../contracts/review.js';
import { buildApprovalItems } from '../project/artboard-approvals.js';
import { acquireSourceLock } from '../project/locks.js';
import { entryStat, hashBytes, resolveProjectPath } from '../project/paths.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { recoverTransactions, serializeSourceWrite, sourceJournalPath } from '../project/transactions.js';
import { setAssignments, snapshotReview } from '../project/workflow/assignments.js';
import { WorkflowCursors } from '../project/workflow/cursor.js';
import { readProjectEvents } from '../project/workflow/events.js';
import { hasLocalWorkflow, localActor, localContext, readConsistentLocalWorkflow, withLocalWorkflow, type LocalWorkflowSource } from '../project/workflow/local-store.js';
import type { WorkflowScope } from '../project/workflow/records.js';
import { requireWorkflowState, readVersions } from '../project/workflow/state.js';
import { changeWorkflowStatus, workflowCatalog } from '../project/workflow/statuses.js';
import { describeOpenTrash, openTrash } from '../project/workflow/trash.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import { loadReviewImages } from './review-payloads.js';

export class LocalWorkflow {
  private readonly cursors = new WorkflowCursors();
  constructor(private readonly workspace: ProjectWorkspace, private readonly review: ReviewService) {}

  async run<T>(workingCopyId: string, write: boolean, run: (db: DatabaseSync, scope: WorkflowScope, source: LocalWorkflowSource) => T) {
    const root = await this.root(workingCopyId);
    const sourceAtCurrentRevision = async () => {
      const reader = await this.workspace.openSnapshot(workingCopyId, undefined, { readOnly: true });
      const { topology } = await readSnapshotTopology(reader);
      return { root, topology, contentRevision: reader.record.contentRevision };
    };
    const pendingSource = async () => Boolean(await entryStat(await resolveProjectPath(root, sourceJournalPath, { internal: true })));
    if (!write && !await pendingSource()) {
      const source = await sourceAtCurrentRevision();
      const invoke = (db: DatabaseSync, scope: WorkflowScope) => run(db, scope, source);
      if (!await hasLocalWorkflow(root)) return withLocalWorkflow(source, false, invoke);
      const consistent = await readConsistentLocalWorkflow(source, invoke);
      if (consistent && !await pendingSource()) return consistent.value;
    }
    return serializeSourceWrite(root, async () => {
      const release = await acquireSourceLock(root);
      try {
        await recoverTransactions(root);
        const source = await sourceAtCurrentRevision();
        return await withLocalWorkflow(source, write, (db, scope) => run(db, scope, source));
      } finally { await release(); }
    });
  }

  list({ workingCopyId, includeUsage }: OperationInput<'design_list_workflow_statuses'>) {
    return this.run(workingCopyId, false, (db, scope) => workflowCatalog(requireWorkflowState(db, scope), includeUsage));
  }

  get(input: OperationInput<'design_get_artboard_workflow'>) {
    return this.run(input.workingCopyId, false, (db, scope, source) => {
      const all = buildApprovalItems(source.topology).filter(item => !input.pageId || item.pageId === input.pageId);
      const review = snapshotReview(all, requireWorkflowState(db, scope), source.contentRevision);
      const scopeKey = ['local-workflow', input.workingCopyId, review.contentRevision, review.reviewRevision,
        review.workflowVersion, input.pageId, input.artboardIds, input.statusIds, input.category];
      const items = review.items.filter(item => (!input.artboardIds || input.artboardIds.includes(item.artboardId)) &&
        (!input.statusIds || input.statusIds.includes(item.statusId)) && (!input.category || input.category === item.status));
      return { ...review, ...this.page(items, scopeKey, input.cursor, input.limit) };
    });
  }

  async set(input: OperationInput<'design_set_artboard_workflow'>, actor: OperationActor) {
    if (input.attachmentIds?.length) await loadReviewImages(this.review, input.workingCopyId, input.attachmentIds);
    const result = await this.run(input.workingCopyId, true, (db, _, source) => {
      const context = localContext(source, localActor(actor.kind, actor.channel), 'design_set_artboard_workflow', input.operationId, hashBytes(JSON.stringify(input)));
      return setAssignments(db, context, buildApprovalItems(source.topology), { ...input, reviewOnly: false });
    });
    if (result.changed) this.workspace.notifyReviewChanged({ workingCopyId: input.workingCopyId, action: 'updated' });
    return result.review;
  }

  async manage(input: OperationInput<'design_manage_workflow_statuses'>, actor: OperationActor) {
    const result = await this.run(input.workingCopyId, true, (db, _, source) => {
      const context = localContext(source, localActor(actor.kind, actor.channel), 'design_manage_workflow_statuses', input.operationId, hashBytes(JSON.stringify(input)));
      return changeWorkflowStatus(db, context, input, true);
    });
    if (result.changed) this.workspace.notifyReviewChanged({ workingCopyId: input.workingCopyId, action: 'updated' });
    return result.catalog;
  }

  async events(input: OperationInput<'design_list_project_events'>) {
    const root = await this.root(input.workingCopyId);
    if (!await hasLocalWorkflow(root)) return { items: [], historyStartsAt: null, importedBaseline: null };
    return this.run(input.workingCopyId, false, (db, scope) => {
      const { entityId, entityKind, actions } = input;
      const filter = { entityId: entityId === input.workingCopyId ? scope.workingCopyId : entityId, entityKind, actions,
        includeDetails: input.includeDetails || undefined };
      const key = ['local-events', input.workingCopyId, filter];
      const cursor = this.cursors.decode(key, input.cursor);
      const { watermark, more, items, ...result } = readProjectEvents(db, scope, filter, input.limit ?? 50, cursor?.upper, cursor?.after);
      const last = items.at(-1);
      return { ...result, items: items.map(item => ({ ...item, workingCopyId: input.workingCopyId,
        entityId: item.entityKind === 'project' && item.entityId === scope.workingCopyId ? input.workingCopyId : item.entityId })),
      nextCursor: more && last ? this.cursors.encode(key, watermark, last.seq) : undefined };
    });
  }

  trash(input: OperationInput<'design_list_trash'>) {
    return this.run(input.workingCopyId, false, (db, scope) => {
      const { visibilityVersion } = readVersions(db, scope);
      const rows = input.includeDetails ? describeOpenTrash(db, scope) : openTrash(db, scope);
      const items = rows.filter(row => (!input.entityKind || input.entityKind === row.entityKind) && (!input.parentId || input.parentId === row.parentId));
      return { visibilityVersion, ...this.page(items, ['local-trash', input.workingCopyId, input.entityKind, input.parentId, visibilityVersion], input.cursor, input.limit) };
    });
  }

  async root(workingCopyId: string) {
    const entry = this.workspace.findWorkingCopy(workingCopyId);
    if (!entry) throw new DesignError('missing_reference', 'Working copy is unavailable.');
    return entry.rootPath;
  }

  private page<T>(items: T[], binding: unknown, cursor?: string, limit = 50) {
    const offset = this.cursors.decode(binding, cursor)?.after ?? 0;
    const end = offset + limit;
    return { items: items.slice(offset, end), nextCursor: end < items.length ? this.cursors.encode(binding, 0, end) : undefined };
  }
}
