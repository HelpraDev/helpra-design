import { z } from 'zod';
import { artboardApprovalItemSchema, artboardApprovalSchema } from '../../../contracts/artboard-approval.js';
import { hashSchema, idSchema, revisionSchema } from '../../../contracts/common.js';
import { projectEventSchema, projectEventsInputSchema } from '../../../contracts/project-events.js';
import { attachmentIdsSchema } from '../../../contracts/review-image.js';
import { trashListEntrySchema } from '../../../contracts/trash.js';
import { manageWorkflowStatusesSchema, setArtboardWorkflowSchema, workflowCatalogSchema, workflowVersionSchema } from '../../../contracts/workflow.js';
import { legacyApprovalStateSchema } from '../../../project/approval-state.js';
import { assignmentResultSchema, autoResetSchema } from '../../../project/workflow/assignments.js';
import { portableWorkflowSchema } from '../../../project/workflow/portable.js';
import { entityDescriptorSchema, entityIdentitySchema, scopeSchema, workflowActorSchema, workflowStateSchema } from '../../../project/workflow/records.js';
import { trashLookupSchema, trashMutationSchema } from '../../../project/workflow/trash.js';

const time = z.number().int().nonnegative();
const scope = scopeSchema.shape;
const mutation = { ...scope, actor: workflowActorSchema, operationId: idSchema, operation: idSchema,
  contentRevision: revisionSchema, fingerprint: hashSchema, now: time };
const trashMutation = { ...mutation, expectedRevision: revisionSchema, expectedVisibilityVersion: workflowVersionSchema.optional(),
  descriptors: z.array(entityDescriptorSchema) };
export const workflowCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('visibility'), workingCopyId: idSchema }),
  z.strictObject({ action: z.literal('read'), ...scope }),
  z.strictObject({ action: z.literal('checkpointRevisions'), ...scope }),
  z.strictObject({ action: z.literal('importV1'), ...scope, now: time, value: z.strictObject({
    state: legacyApprovalStateSchema, approvals: z.record(idSchema, artboardApprovalSchema.nullable()),
    contentRevision: revisionSchema, reviewDigest: hashSchema, portable: portableWorkflowSchema.optional(),
  }) }),
  z.strictObject({ action: z.literal('assign'), ...mutation, items: z.array(artboardApprovalItemSchema),
    input: setArtboardWorkflowSchema.omit({ workingCopyId: true, operationId: true, expectedWorkflowVersion: true }).extend({
      expectedWorkflowVersion: workflowVersionSchema.optional(), reviewOnly: z.boolean(), attachmentIds: attachmentIdsSchema.optional(),
    }) }),
  z.strictObject({ action: z.literal('manage'), ...mutation, input: manageWorkflowStatusesSchema, canMoveCategory: z.boolean() }),
  z.strictObject({ action: z.literal('approvalReceipt'), ...mutation }),
  z.strictObject({ action: z.literal('approvalImagesToStage'), ...mutation,
    artboardId: idSchema, approvalVersion: revisionSchema, attachmentIds: attachmentIdsSchema }),
  z.strictObject({ action: z.literal('events'), ...scope, filter: projectEventsInputSchema.pick({ entityKind: true, entityId: true, actions: true, includeDetails: true }),
    limit: z.number().int().min(1).max(200), watermark: time.optional(), after: time.optional() }),
  z.strictObject({ action: z.literal('trash'), ...scope, includeDetails: z.boolean().optional() }),
  z.strictObject({ action: z.literal('sourceDeletionReceipt'), ...mutation }),
  z.strictObject({ action: z.literal('delete'), ...trashMutation, targets: z.array(entityIdentitySchema).min(1), legacyArtboard: z.boolean().optional(),
    compatibleFingerprint: hashSchema.optional() }),
  z.strictObject({ action: z.literal('restore'), ...trashMutation, expectedVersion: workflowVersionSchema.optional(),
    lookup: trashLookupSchema }),
  z.strictObject({ action: z.literal('prepareReset'), intentId: z.uuid(), actor: workflowActorSchema, reset: autoResetSchema }),
]);
export type WorkflowCommand = z.infer<typeof workflowCommandSchema>;
export const workflowResults = {
  visibility: scopeSchema.extend({ visibilityVersion: workflowVersionSchema, hidden: z.array(entityIdentitySchema) }).nullable(),
  read: workflowStateSchema.nullable(),
  checkpointRevisions: z.array(revisionSchema),
  importV1: workflowStateSchema,
  assign: assignmentResultSchema,
  manage: z.strictObject({ catalog: workflowCatalogSchema, changed: z.boolean() }),
  approvalReceipt: assignmentResultSchema.nullable(),
  approvalImagesToStage: attachmentIdsSchema,
  events: z.strictObject({ items: z.array(projectEventSchema), watermark: time, more: z.boolean(),
    historyStartsAt: z.iso.datetime().nullable(), importedBaseline: z.iso.datetime().nullable() }),
  trash: z.array(trashListEntrySchema),
  sourceDeletionReceipt: trashMutationSchema.nullable(),
  delete: trashMutationSchema.extend({ changed: z.boolean() }),
  restore: trashMutationSchema.extend({ changed: z.boolean() }),
  prepareReset: z.null(),
} satisfies Record<WorkflowCommand['action'], z.ZodType>;
export type WorkflowResults = { [Action in keyof typeof workflowResults]: z.output<(typeof workflowResults)[Action]> };

export const workflowFailureSchema = z.strictObject({ code: z.string(), message: z.string(), details: z.strictObject({
  currentRevision: revisionSchema.optional(), currentReviewRevision: revisionSchema.optional(), currentWorkflowVersion: workflowVersionSchema.optional(),
  currentVisibilityVersion: workflowVersionSchema.optional(), affectedCount: time.optional(), defaultStatusId: idSchema.optional(),
  supersededApprovalOperationId: idSchema.optional(),
}).optional() });
