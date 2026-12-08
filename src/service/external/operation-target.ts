import type { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import { operationSchemas, type OperationName } from '../../contracts/operations.js';
import { replyThreadInputSchema, type ReviewService, type Thread } from '../../contracts/review.js';
import { visibleReviewThread } from '../../review/drawing-observation.js';
import { hasReplyReceipt } from '../../review/thread-reply.js';
import type { LocalRendererService } from '../../render/renderer.types.js';
import type { ExternalGrants, GrantScope } from './grants.js';
import { authorize, forbidden, projectPermissions, ruleFor, unavailableTarget } from './policy.js';
import type { ProjectTarget } from './project-protocol.js';
import type { AccessIndex, ResourceOwners } from './resource-owner.js';
import type { ExternalStore } from './store.js';
import type { Subject } from './subjects.js';
import type { ExternalWorkflow } from './workflow/service.js';

export type ExternalInput = z.output<(typeof operationSchemas)[OperationName]>;

export async function resolveTargets(action: OperationName, input: ExternalInput, subject: Subject,
  index: AccessIndex, owners: ResourceOwners): Promise<{ projects: ProjectTarget[]; systemId?: string }> {
  const rule = ruleFor(action);
  if (rule.availability) throw forbidden();
  if (rule.target === 'asset' && 'target' in input && 'kind' in input.target) {
    if (input.target.kind === 'project') return { projects: [owners.project(subject, index, input.target.workingCopyId, action)] };
    if (input.target.kind !== 'design_system' || action === 'design_upload_asset') throw forbidden();
    await owners.systemTargets(subject, index, input.target.systemId, action);
    return { projects: [], systemId: input.target.systemId };
  }
  if (rule.target === 'trash' && 'trashId' in input) {
    const row = index.all.find(target => target.trashId === input.trashId && target.lifecycle === 'archived');
    if (!row) throw unavailableTarget();
    authorize(subject, action, row);
    return { projects: [row] };
  }
  if (rule.target === 'clone') {
    if (!('sourceWorkingCopyId' in input)) throw forbidden();
    return { projects: [owners.project(subject, index, input.sourceWorkingCopyId, action)] };
  }
  if (rule.target === 'system' && 'systemId' in input && input.systemId) {
    return { projects: await owners.systemTargets(subject, index, input.systemId, action), systemId: input.systemId };
  }
  if (rule.target === 'recent' && 'kind' in input && input.kind === 'design_system' && 'systemId' in input && input.systemId) {
    await owners.systemTargets(subject, index, input.systemId, 'design_browse_design_system');
    authorize(subject, action, undefined, index.permissions);
    return { projects: [], systemId: input.systemId };
  }
  if ('workingCopyId' in input && input.workingCopyId && rule.target !== 'instance') {
    return { projects: [owners.project(subject, index, input.workingCopyId, action)] };
  }
  authorize(subject, action, undefined, index.permissions);
  return { projects: [] };
}

export async function assertVariants(action: OperationName, input: ExternalInput, scope: GrantScope, ports: {
  renderer: LocalRendererService; review: ReviewService; grants: ExternalGrants; store: ExternalStore; workflow: ExternalWorkflow;
}, receiptOnly = false): Promise<void> {
  const { subject, target } = scope;
  const { renderer, review, grants, store } = ports;
  const permissions = projectPermissions(subject, target);
  const author = permissions.includes('canvas.edit');
  const readComments = permissions.includes('comments.read');

  if (action === 'design_get_context' && !author &&
    ('detail' in input && input.detail !== undefined && input.detail !== 'summary' && input.detail !== 'topology' ||
      'paths' in input && input.paths !== undefined)) throw forbidden();
  if (action === 'design_get_comment_evidence' && !author && 'paths' in input && input.paths !== undefined) throw forbidden();
  if (action === 'design_export' && 'format' in input && input.format === 'source' && (!author || input.scope.kind !== 'project')) throw forbidden();
  if (!readComments && ('includePencilOverlay' in input && input.includePencilOverlay ||
    'includeCommentPins' in input && input.includeCommentPins || 'annotations' in input && input.annotations)) throw forbidden();
  if ('sourcePath' in input && input.sourcePath !== undefined) throw forbidden();
  if (action === 'design_list_workflow_statuses' && 'includeUsage' in input && input.includeUsage && !author) throw forbidden();

  if (action === 'design_mutate_topology' || action === 'design_batch_topology') {
    const steps = action === 'design_batch_topology' ? operationSchemas.design_batch_topology.parse(input).steps
      : [operationSchemas.design_mutate_topology.parse(input)];
    if (steps.some(step => step.kind === 'compose' ||
        step.value && Object.keys(step.value).some(key => !['name', 'position', 'order', 'theme', 'viewport'].includes(key)))) throw forbidden();
  }
  if (action === 'design_restore_archived_project' && 'newSlug' in input && input.newSlug !== undefined) throw forbidden();
  if (action === 'design_upload_asset') {
    const request = operationSchemas.design_upload_asset.parse(input);
    if (!request.operationId || !request.expectedRevision) throw new DesignError('invalid_input', 'A source operation ID and revision are required.');
  }
  if ('forceDetach' in input && input.forceDetach) throw forbidden();
  if ('designSystemId' in input && input.designSystemId) {
    const system = await store.access({ action: 'readSystem', systemId: input.designSystemId });
    if (!system || system.archiveId) throw unavailableTarget();
  }
  if (!target) return;
  if (!['design_delete_artboard', 'design_restore_entity', 'design_list_project_events', 'design_list_trash'].includes(action) &&
      target.visibilityVersion > 1) await assertVisibleVariants(action, input, target, ports.workflow);
  if (action === 'design_create_comment' && 'observed' in input) {
    const required = input.drawingGeometry ? 'drawing.annotate' : 'comments.write';
    if (!permissions.includes(required)) throw forbidden();
    if (input.target.projectId !== target.portableProjectId) throw unavailableTarget();
    if (!author && input.changeScope && (input.changeScope.kind !== 'artboard' || input.changeScope.artboardId !== input.target.artboardId)) throw forbidden();
    if (receiptOnly) return;
  }

  // Every derived ID is checked before a handler can open its bytes or an attachment.
  const renderIds = new Set([
    ...('renderId' in input && input.renderId ? [input.renderId] : []),
    ...('observed' in input && input.observed.renderId ? [input.observed.renderId] : []),
    ...('drawingLayerRenders' in input ? input.drawingLayerRenders?.flatMap(layer => layer.renderId ? [layer.renderId] : []) ?? [] : []),
  ]);
  for (const id of renderIds) {
    const render = await renderer.getRender(id);
    if (render.workingCopyId !== target.workingCopyId || (render.visibilityVersion ?? 1) !== target.visibilityVersion ||
      ('artboardId' in input && input.artboardId && input.artboardId !== render.artboardId)) throw unavailableTarget();
  }
  const captureIds = [
    ...('compareAgainst' in input && input.compareAgainst ? [input.compareAgainst.captureId] : []),
    ...('originalCaptureId' in input && input.originalCaptureId ? [input.originalCaptureId] : []),
  ];
  for (const id of captureIds) {
    const capture = await renderer.getCapture(id);
    if (capture.workingCopyId !== target.workingCopyId ||
        ((await renderer.getRender(capture.renderId)).visibilityVersion ?? 1) !== target.visibilityVersion) throw unavailableTarget();
  }
  if ('threadId' in input && input.threadId && (action === 'design_delete_comment' || action === 'design_set_comment_status' || action === 'design_reply_comment')) {
    const thread = await review.getThread(target.workingCopyId, input.threadId);
    if (action !== 'design_reply_comment' && subject.globalRole !== 'Admin' && thread.extensions?.externalOwnerId !== subject.userId) throw forbidden();
    if (action === 'design_reply_comment') {
      await assertVisibleCommentLayers(thread, target, ports.workflow);
      const reply = replyThreadInputSchema.safeParse(input);
      if (reply.success && hasReplyReceipt(thread, reply.data, subject.kind, subject.userId)) return;
    }
    if ('expectedThreadVersion' in input && input.expectedThreadVersion !== thread.threadVersion) throw new DesignError('thread_conflict', 'The discussion changed.');
  }
  if ('attachmentIds' in input && input.attachmentIds?.length) {
    const ids = action === 'design_set_artboard_approval' || action === 'design_set_artboard_workflow'
      ? await ports.workflow.approvalImagesToStage(operationSchemas[action].parse(input), target, subject)
      : input.attachmentIds;
    await grants.requireStaged(scope, ids);
  }
}

async function assertVisibleVariants(action: OperationName, input: ExternalInput, target: ProjectTarget, workflow: ExternalWorkflow) {
  const visibility = await workflow.visibility(target.workingCopyId);
  const hidden = new Set(visibility?.hidden.map(row => row.entityId));
  if (!hidden.size) return;
  // A topology navigation hint may name a frame the user just lost. The visibility
  // projection removes it before context resolves the selection from visible rows.
  const fields = ['artboardId', 'canvasId', 'pageId', 'sourceArtboardId', 'targetArtboardId', 'targetCanvasId', 'targetPageId', 'cloneFromArtboardId'];
  for (const field of fields) {
    const value: unknown = Reflect.get(input, field);
    if (typeof value === 'string' && hidden.has(value)) throw unavailableTarget();
  }
  if (action === 'design_batch_topology' || action === 'design_mutate_topology') {
    const steps = action === 'design_batch_topology' ? operationSchemas[action].parse(input).steps : [operationSchemas[action].parse(input)];
    if (steps.some(step => step.kind !== 'delete' && (step.id && hidden.has(step.id) || step.parentId && hidden.has(step.parentId)))) throw unavailableTarget();
  }
  if (action === 'design_create_comment' && 'target' in input && 'artboardId' in input.target && hidden.has(input.target.artboardId)) throw unavailableTarget();
  if (action === 'design_prepare_source_export' || action === 'design_get_source_export' || action === 'design_export' && 'format' in input && input.format === 'source' ||
      action === 'design_clone_project') {
    throw new DesignError('visibility_conflict', 'Restore trashed items before copying the full source. Visual exports use the visible topology.');
  }
}

export async function assertVisibleCommentLayers(thread: Thread, target: ProjectTarget, workflow: ExternalWorkflow): Promise<void> {
  if (target.visibilityVersion <= 1 || !thread.drawingGeometry) return;
  const visibility = await workflow.visibility(target.workingCopyId);
  if (!visibleReviewThread(thread, new Set(visibility?.hidden.map(row => row.entityId)))) throw unavailableTarget();
}
