import { assertHttpCommentAuthor } from '../http-comment-author.js';
import { hashBytes } from '../../project/paths.js';
import { createManagedSystem } from './system-create.js';
import { z } from 'zod';
import { DesignError, idSchema, revisionSchema, type OperationResult } from '../../contracts/common.js';
import { isRejectedSubmission, submissionClockAhead, submissionNotSaved } from '../../contracts/comment-submission.js';
import { operationSchemas, type OperationActor, type OperationName } from '../../contracts/operations.js';
import type { CreateThreadInput, ReviewService } from '../../contracts/review.js';
import { editReplyInputSchema } from '../../contracts/review.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import type { LocalRendererService } from '../../render/renderer.types.js';
import type { OperationHandlers } from '../operations.js';
import { isCommentGeometry, warmCommentGeometry } from '../inspect.js';
import { WorkBudget } from '../work-budget.js';
import type { SourceIntents } from './git/source-intents.js';
import { replaySourceResult } from './git/source-replay.js';
import { writesProjectSource } from './git/source-operations.js';
import { serializeGitSystemLifecycle } from './integrations/import-journal.js';
import { ExternalCatalog } from './catalog.js';
import { noteUnexpectedExternalHttpFailure } from './http-diagnostics.js';
import type { ExternalGrants, GrantScope } from './grants.js';
import { assertVariants, assertVisibleCommentLayers, resolveTargets, type ExternalInput } from './operation-target.js';
import { authorize, forbidden, projectPermissions, ruleFor, unavailableTarget } from './policy.js';
import type { PreviewGrants } from './preview-grants.js';
import type { ProjectTarget } from './project-protocol.js';
import { ProjectLifecycle } from './project-lifecycle.js';
import { RenderAdmission } from './render-admission.js';
import { isOperationName, isSystemLifecycle, type AccessIndex, type ResourceOwners } from './resource-owner.js';
import { ExternalProjection, externalFailure } from './result-dto.js';
import type { ExternalSourceExports } from './source-export.js';
import type { ExternalStore } from './store.js';
import type { ExternalSubjects, Subject } from './subjects.js';
import type { WriteFence } from './write-fence.js';
import { withCanonicalWorkflowSource } from '../../project/workflow/projection.js';
import { withSnapshotReadScope } from '../../project/snapshot-read-scope.js';
import { isWorkflowOperation, runWorkflowOperation, topologyDeletion } from './workflow/operations.js';
import { unchangedSource, workflowActor, type ExternalWorkflow } from './workflow/service.js';
import { assertCanonicalVisibility, planSourceLifecycle } from './workflow/source-lifecycle.js';
import { layoutPage } from '../../project/project-files.js';
import { readSnapshotTopology } from '../../project/snapshot-topology.js';
import { SubmissionJournalNeedsLease } from '../../review/thread-rejections.js';
import { commentPreparationRejection } from '../../review/thread-creation.js';
import { reviewTargets, tracksArtboardReview } from '../mcp-artboard-review.js';

interface Ports {
  workspace: ProjectWorkspace; store: ExternalStore; renderer: LocalRendererService; review: ReviewService;
  subjects: ExternalSubjects; owners: ResourceOwners; grants: ExternalGrants; preview: PreviewGrants;
  getHandlers(): Promise<OperationHandlers>; writes: WriteFence; budget: WorkBudget; exports: ExternalSourceExports; sources: SourceIntents;
  workflow: ExternalWorkflow;
  releaseSystemUi?: (id: string) => Promise<void>;
}
const sourceIdentity = z.object({ operationId: idSchema.optional(), expectedRevision: revisionSchema.optional() });
const cheapReads: ReadonlySet<OperationName> = new Set(['design_get_guide', 'design_list_recents', 'design_list_projects', 'design_list_design_systems']);
const shortReads: ReadonlySet<OperationName> = new Set([
  'design_get_context', 'design_query_graph', 'design_list_comments', 'design_list_artboard_approvals',
  'design_get_artboard_workflow', 'design_list_workflow_statuses', 'design_list_project_events', 'design_list_trash',
]);
const replySchema = z.union([operationSchemas.design_reply_comment, editReplyInputSchema])
  .describe('Reply to a discussion, or edit a message using editMessageId and its current expectedThreadVersion.');
const inputSchema = (name: OperationName) => name === 'design_reply_comment' ? replySchema : operationSchemas[name];

export class ExternalOperations {
  private readonly catalog: ExternalCatalog;
  private readonly lifecycle: ProjectLifecycle;
  private readonly reads = new WorkBudget(24, 2);
  private readonly commentPreflight = new WorkBudget(8, 3);
  private readonly renders: RenderAdmission;
  constructor(private readonly ports: Ports) {
    this.catalog = new ExternalCatalog(ports.workspace, ports.store, ports.owners);
    this.lifecycle = new ProjectLifecycle(ports.store, ports.workspace, ports.owners);
    this.renders = new RenderAdmission(ports.renderer, ports.budget);
  }

  recoverPurges() { return this.lifecycle.recoverPurges(); }

  async list(subject: Subject) {
    const names = this.ports.owners.listOperations(subject, await this.ports.owners.index(subject));
    return names.map(name => ({ name, inputSchema: externalInputJsonSchema(name) }));
  }

  async execute(name: string, raw: unknown, actor: Subject, purgeConfirmation?: string, signal?: AbortSignal, editorTopologyOffset?: number): Promise<OperationResult<unknown>> {
    try {
      if (!isOperationName(name)) throw new DesignError('invalid_input', 'Unknown operation.');
      const rule = ruleFor(name);
      if (editorTopologyOffset !== undefined && (name !== 'design_get_context' || actor.channel !== 'http' || actor.credentialKind !== 'browser')) throw forbidden();
      if (rule.availability) throw forbidden();
      if (actor.channel === 'http') assertHttpCommentAuthor(name, raw);
      const parsed = inputSchema(name).safeParse(raw);
      if (!parsed.success) throw new DesignError('invalid_input', 'Invalid operation input.');
      const input = parsed.data;
      const run = () => {
        signal?.throwIfAborted();
        return this.direct(name, input, actor, purgeConfirmation, signal, editorTopologyOffset);
      };
      const write = () => this.ports.writes.run(run);
      if (isSystemLifecycle(name)) {
        const systemId = idSchema.parse('systemId' in input ? input.systemId : undefined);
        const subject = await this.ports.subjects.refresh(actor, actor.channel, actor.tabKey);
        await this.ports.owners.authorizeSystemLifecycle(subject, systemId, name);
        const data = await serializeGitSystemLifecycle(this.ports.workspace.workspaceRoot, write);
        return { ok: true, data };
      }
      const commentGeometry = name === 'design_inspect' && isCommentGeometry(input);
      const data = name === 'design_create_comment' ? await this.createComment(operationSchemas.design_create_comment.parse(input), actor, signal)
        : name === 'design_render' ? await run()
        : commentGeometry ? await this.commentPreflight.run(run, undefined, signal)
        : rule.write ? await write()
        : await (shortReads.has(name) || cheapReads.has(name) ? this.reads : this.ports.budget).run(run, undefined, signal);
      return { ok: true, data };
    } catch (error) {
      if (!(error instanceof DesignError) && !(signal?.aborted && error === signal.reason)) noteUnexpectedExternalHttpFailure();
      return externalFailure(error);
    }
  }

  private async createComment(input: CreateThreadInput, principal: Subject, signal?: AbortSignal) {
    const { subjects, owners, review, preview, grants, writes } = this.ports;
    const { prepareThread, probeSubmission, readSubmission, rejectSubmission } = review;
    if (!prepareThread || !probeSubmission || !readSubmission || !rejectSubmission) throw new DesignError('service_unavailable', 'Comment preparation is unavailable.');
    const action = 'design_create_comment';
    const authorizeTarget = async () => {
      signal?.throwIfAborted();
      const subject = await subjects.refresh(principal, principal.channel, principal.tabKey);
      const target = await owners.target(subject, { workingCopyId: input.workingCopyId });
      authorize(subject, action, target);
      const scope = { action, subject, target } satisfies GrantScope;
      await assertVariants(action, input, scope, this.ports, true);
      return scope;
    };
    const prepared = await this.commentPreflight.run(async () => {
      const scope = await authorizeTarget();
      try {
        if (await probeSubmission(input, scope.subject.kind, scope.subject.userId)) return;
      } catch (error) {
        if (error instanceof SubmissionJournalNeedsLease) return { rejection: { code: submissionNotSaved } } as const;
        if (error instanceof DesignError && error.code === submissionClockAhead) return { clockRejected: true };
        if (!(error instanceof DesignError) || !isRejectedSubmission(error.code)) throw error;
        return; // Confirm authorization and the receipt again under the write fence.
      }
      try {
        await assertVariants(action, input, scope, this.ports);
        const commit = await preview.runReadOnly(scope, () => prepareThread(input, scope.subject.kind, scope.subject.userId, signal));
        return { commit };
      } catch (error) {
        if (error instanceof SubmissionJournalNeedsLease) return { rejection: { code: submissionNotSaved } } as const;
        if (error instanceof DesignError && error.code === submissionClockAhead) return { clockRejected: true };
        if (error instanceof DesignError && error.code === submissionNotSaved) return;
        const rejection = input.submissionId ? commentPreparationRejection(error) : undefined;
        if (!rejection) throw error;
        return { rejection };
      }
    }, undefined, signal);
    return writes.run(async () => {
      const scope = await authorizeTarget();
      let thread = await preview.run(scope, () => readSubmission(input, scope.subject.kind, scope.subject.userId, signal, prepared?.clockRejected));
      if (!thread) {
        if (!prepared) throw unavailableTarget();
        let { rejection } = prepared;
        if (prepared.commit) {
          try { await assertVariants(action, input, scope, this.ports); }
          catch (error) {
            rejection = input.submissionId ? commentPreparationRejection(error) : undefined;
            if (!rejection) throw error;
          }
          signal?.throwIfAborted();
          if (!rejection) thread = await preview.run(scope, prepared.commit);
        }
        if (rejection) {
          thread = await rejectSubmission(input, scope.subject.kind, scope.subject.userId, rejection, signal);
        }
      }
      if (!thread) throw unavailableTarget();
      await assertVisibleCommentLayers(thread, scope.target, this.ports.workflow);
      return new ExternalProjection(scope, grants, preview).result(thread);
    });
  }

  private async direct(action: OperationName, input: ExternalInput, principal: Subject,
    purgeConfirmation?: string, signal?: AbortSignal, editorTopologyOffset?: number): Promise<unknown> {
    const { subjects, owners, preview, grants } = this.ports;
    const subject = await subjects.refresh(principal, principal.channel, principal.tabKey);
    const rule = ruleFor(action);
    const selected = !rule.write && rule.target === 'project' && 'workingCopyId' in input && input.workingCopyId
      ? await owners.target(subject, { workingCopyId: input.workingCopyId }) : undefined;
    const systemRead = !rule.write && rule.target === 'system' && 'systemId' in input;
    const index = selected || systemRead
      ? { all: selected ? [selected] : [], visible: selected ? [selected] : [], entries: new Map(), permissions: [] }
      : await owners.index(subject);
    const { projects, systemId } = await resolveTargets(action, input, subject, index, owners);
    const scope: GrantScope = { action, subject, target: projects[0], systemId };
    await assertVariants(action, input, scope, this.ports);
    if (action === 'design_purge_project') {
      if (!purgeConfirmation || !scope.target) throw forbidden();
      const grant = await grants.resolve(purgeConfirmation, subject, 'purge');
      if (grant.resourceId !== scope.target.trashId || grant.projectKey !== scope.target.projectKey ||
          grant.revision !== String(scope.target.version)) throw unavailableTarget();
      if (!await this.ports.store.access({ action: 'consumeGrant', digest: grant.digest })) throw unavailableTarget();
      return this.lifecycle.purge(scope.target, index);
    }
    // Writes are fenced by the same queue as role/membership and lifecycle changes.
    // Reads may run concurrently, then fence their results and minted resources before exposure.
    const sourceWrite = writesProjectSource(action) &&
      !(action === 'design_extract_html_component' && 'mode' in input && input.mode === 'preview');
    const raw = await preview.run(scope, async () => {
      if (action === 'design_render' && scope.target) {
        return this.renders.run(operationSchemas.design_render.parse(input), scope.target.visibilityVersion, signal);
      }
      if (action === 'design_inspect' && isCommentGeometry(input)) {
        return preview.runReadOnly(scope, () => warmCommentGeometry(this.ports.renderer, operationSchemas.design_inspect.parse(input), signal));
      }
      const workflow = this.ports.workflow;
      if (isWorkflowOperation(action)) return runWorkflowOperation(workflow, action, input, subject, scope.target);
      if (scope.target && (action === 'design_mutate_topology' || action === 'design_batch_topology')) {
        const deleted = await topologyDeletion(workflow, action, input, subject, scope.target);
        if (deleted) return deleted;
      }
      return withSnapshotReadScope(() => sourceWrite
        ? withCanonicalWorkflowSource(() => this.source(action, input, scope, index))
        : this.call(action, input, scope, index, signal, editorTopologyOffset));
    });
    if (!rule.write) {
      signal?.throwIfAborted();
      const fresh = await subjects.refresh(subject, subject.channel);
      if (fresh.globalRole !== subject.globalRole || fresh.scopes.join() !== subject.scopes.join()) throw unavailableTarget();
      if (selected) this.assertFence([selected], [await owners.target(fresh, { workingCopyId: selected.workingCopyId })]);
      else if (!systemRead) this.assertFence(cheapReads.has(action) ? index.visible : projects, (await owners.index(fresh)).visible);
      if (systemId) await owners.systemTargets(fresh, undefined, systemId, action);
    }
    return new ExternalProjection(scope, grants, preview).result(raw);
  }

  private async source(action: OperationName, input: ExternalInput, scope: GrantScope, index: AccessIndex) {
    const { target, subject } = scope;
    if (!target) throw forbidden();
    const { workspace, workflow, store, sources } = this.ports;
    const visibility = await workflow.visibility(target.workingCopyId);
    const hidden = new Set(visibility?.hidden.map(row => row.entityId));
    const diff = action === 'design_apply_changes' || action === 'design_patch_files' || action === 'design_restore_snapshot' ? action : undefined;
    let sourcePlan: ReturnType<typeof planSourceLifecycle> | undefined;
    const planSource = () => diff ? sourcePlan ??= planSourceLifecycle(workspace, diff, input, hidden) : undefined;
    const { operationId = action === 'design_restore_snapshot' ? 'restore-' + hashBytes(JSON.stringify(input)).slice(7) : undefined,
      expectedRevision } = sourceIdentity.parse(input);
    if (diff && operationId && expectedRevision) {
      const receipt = await workflow.sourceDeletionReceipt(target, subject, diff, { ...input, operationId, expectedRevision });
      if (receipt) return unchangedSource(target.workingCopyId, receipt.contentRevision);
    }
    const trackReview = subject.kind === 'agent' && subject.channel === 'mcp' && tracksArtboardReview(action);
    if (trackReview) await workflow.state(target);
    return sources.apply({
      projectKey: target.projectKey, workingCopyId: target.workingCopyId, actorId: subject.userId, actorName: subject.name,
      actorKind: subject.kind, channel: subject.channel, action, input, operationId, expectedRevision,
      beforePrepare: diff ? async operationId => {
        const plan = await planSource();
        if (!plan?.targets.length) return;
        const result = await workflow.delete(target, subject, diff, { ...plan.request, operationId }, plan.targets, { sourceDiff: true });
        return { response: unchangedSource(target.workingCopyId, result.contentRevision) };
      } : undefined,
      beforeWrite: hidden.size ? (before, after, changed) => assertCanonicalVisibility(before, after, hidden, changed) : undefined,
      beforeSeal: async (intentId, receipt, after) => {
        if (hidden.size) {
          const before = await workspace.openCanonicalSnapshot(target.workingCopyId, receipt.beforeSnapshot, { requireSaved: true });
          await assertCanonicalVisibility(before, after, hidden);
        }
        if (!trackReview) return;
        const { topology } = await readSnapshotTopology(after);
        const artboardIds = [...reviewTargets(action, { workingCopyId: target.workingCopyId,
          changeScope: 'changeScope' in input ? input.changeScope : undefined }, receipt, topology)].filter(id => !hidden.has(id));
        if (artboardIds.length) await store.workflow({ action: 'prepareReset', intentId, actor: workflowActor(subject),
          reset: { artboardIds, visibilityVersion: target.visibilityVersion } });
      },
    }, async (operationId, expectedRevision) => {
      if (action === 'design_layout_page' && hidden.size) {
        return layoutPage(workspace, operationSchemas[action].parse({ ...input, operationId, expectedRevision }), hidden);
      }
      const plan = await planSource();
      if (plan) {
        const { apply } = plan;
        return apply.changes.length
          ? workspace.applyFiles({ ...apply, workingCopyId: target.workingCopyId, operationId, expectedRevision })
          : unchangedSource(target.workingCopyId, expectedRevision);
      }
      return this.call(action, { ...input, operationId, expectedRevision }, scope, index);
    },
    (receipt, resume) => replaySourceResult(this.ports.workspace, action, input, receipt, resume));
  }

  private assertFence(before: ProjectTarget[], after: ProjectTarget[]) {
    const current = new Map(after.map(row => [row.workingCopyId, row]));
    if (before.some(row => {
      const target = current.get(row.workingCopyId);
      return target?.aclVersion !== row.aclVersion || target.visibilityVersion !== row.visibilityVersion ||
        target.roleId !== row.roleId || target.permissions.join() !== row.permissions.join();
    })) throw unavailableTarget();
  }

  private async call(action: OperationName, input: ExternalInput, scope: GrantScope, index: AccessIndex, signal?: AbortSignal, editorTopologyOffset?: number): Promise<unknown> {
    const { subject, target } = scope;
    const { review, store, workspace } = this.ports;
    const actor: OperationActor = { kind: subject.kind, trustedLocal: false, editorTopologyOffset, ...(subject.channel === 'mcp' ? { channel: 'mcp' } : {}), signal };
    switch (action) {
      case 'design_list_projects': return this.catalog.projects(subject, index);
      case 'design_list_design_systems': return this.catalog.systems(subject, index);
      case 'design_list_recents': {
        const request = operationSchemas.design_list_recents.parse(input);
        return this.catalog.recents(subject, index, request.limit, request.workingCopyId);
      }
      case 'design_touch_recent': return this.catalog.touchRecent(subject, index, operationSchemas.design_touch_recent.parse(input));
      case 'design_save_ui_state': {
        const { workingCopyId, ...state } = operationSchemas.design_save_ui_state.parse(input);
        return this.catalog.saveState(subject, index, workingCopyId, state);
      }
      case 'design_create_project': return this.lifecycle.create(operationSchemas.design_create_project.parse(input), subject, index);
      case 'design_clone_project': return this.lifecycle.clone(operationSchemas.design_clone_project.parse(input), subject, target);
      case 'design_archive_project':
        if (!target) throw unavailableTarget();
        return this.lifecycle.archive(operationSchemas.design_archive_project.parse(input), target, subject);
      case 'design_restore_archived_project':
        if (!target) throw unavailableTarget();
        return this.lifecycle.restore(target);
      case 'design_create_design_system':
        return createManagedSystem(workspace, store, operationSchemas.design_create_design_system.parse(input), subject.userId);
      case 'design_archive_design_system': {
        const request = operationSchemas.design_archive_design_system.parse(input);
        const record = await store.access({ action: 'readSystem', systemId: request.systemId });
        if (!record) throw unavailableTarget();
        const handlers = await this.ports.getHandlers();
        const result = await handlers.design_archive_design_system(request, actor);
        if (!await store.access({ action: 'archiveSystem', systemId: request.systemId, archiveId: result.archiveId,
          version: record.version })) throw unavailableTarget();
        return result;
      }
      case 'design_purge_design_system': {
        const request = operationSchemas.design_purge_design_system.parse(input);
        const record = await store.access({ action: 'readSystem', systemId: request.systemId });
        if (record?.archiveId !== request.archiveId) throw unavailableTarget();
        const result = await this.invoke('design_purge_design_system', request, actor).catch((error: unknown) => {
          // Purge can have removed the owned archive before the process stopped.
          if (error instanceof DesignError && error.code === 'missing_reference') return { ...request, purged: true };
          throw error;
        });
        if (!await store.integration({ action: 'detachGitSystem', ...request })) throw unavailableTarget();
        await this.ports.releaseSystemUi?.(request.systemId);
        return result;
      }
      case 'design_reply_comment':
        if ('editMessageId' in input) {
          if (!review.editMessage) throw forbidden();
          return review.editMessage(editReplyInputSchema.parse(input), { userId: subject.userId, admin: subject.globalRole === 'Admin' });
        }
        return review.replyThread(operationSchemas.design_reply_comment.parse(input), actor.kind, subject.userId);
      case 'design_get_context': {
        const request = operationSchemas.design_get_context.parse(input);
        return this.invoke('design_get_context', { ...request,
          ...(!projectPermissions(subject, target).includes('canvas.edit') && request.detail === undefined ? { detail: 'topology' } : {}),
        }, actor);
      }
      case 'design_export': {
        const request = operationSchemas.design_export.parse(input);
        if (request.format === 'source') {
          const { contentRevision } = await workspace.revision(request.workingCopyId);
          if (request.contentRevision && request.contentRevision !== contentRevision) throw forbidden();
          return this.invoke('design_export', { ...request, contentRevision }, actor);
        }
        return this.invoke('design_export', request, actor);
      }
      case 'design_prepare_source_export':
        if (!target) throw unavailableTarget();
        await this.ports.workflow.state(target);
        return this.ports.exports.prepare(operationSchemas.design_prepare_source_export.parse(input), scope);
      case 'design_get_source_export': return this.ports.exports.status(operationSchemas.design_get_source_export.parse(input), scope);
      default: return this.invoke(action, input, actor);
    }
  }

  private async invoke<N extends OperationName>(name: N, parsed: ExternalInput, actor: OperationActor) {
    // The dispatcher has already parsed this payload using the schema indexed by this exact name.
    const handlers = await this.ports.getHandlers();
    return handlers[name](parsed as z.output<(typeof operationSchemas)[N]>, actor);
  }
}

const externalInputSchemaCache = new Map<OperationName, Record<string, unknown>>();
function externalInputJsonSchema(name: OperationName): Record<string, unknown> {
  let cached = externalInputSchemaCache.get(name);
  if (!cached) {
    cached = z.toJSONSchema(inputSchema(name), { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
    externalInputSchemaCache.set(name, cached);
  }
  return structuredClone(cached);
}
