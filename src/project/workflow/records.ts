import { z } from 'zod';
import type { ArtboardApprovalStatus } from '../../contracts/artboard-approval.js';
import { idSchema, jsonValueSchema, relativePathSchema, revisionSchema } from '../../contracts/common.js';
import { workflowStatusSchema, workflowVersionSchema } from '../../contracts/workflow.js';
import { attachmentIdsSchema } from '../../contracts/review-image.js';
import { lifecycleKindSchema } from '../../contracts/project-events.js';

export const categories = ['in_progress', 'pending_approval', 'needs_rework', 'approved'] as const satisfies
  readonly ArtboardApprovalStatus[];
export const scopeSchema = z.strictObject({ projectKey: idSchema, workingCopyId: idSchema });
export type WorkflowScope = z.infer<typeof scopeSchema>;
export const workflowActorSchema = z.strictObject({
  actorId: idSchema.nullable(), actorDisplay: z.string().min(1).max(200),
  actorKind: z.enum(['human', 'agent', 'system', 'legacy']), channel: z.enum(['http', 'mcp', 'local', 'system', 'legacy']),
  credentialId: idSchema.nullable(),
});
export type WorkflowActor = z.infer<typeof workflowActorSchema>;
export const entityIdentitySchema = z.strictObject({ entityKind: lifecycleKindSchema, entityId: idSchema });
export const entityDescriptorSchema = entityIdentitySchema.extend({
  parentId: idSchema.nullable(), parentIndex: z.number().int().nonnegative(), preservedDescriptorHash: revisionSchema,
  path: relativePathSchema, descriptor: z.record(z.string(), jsonValueSchema),
});
export type EntityDescriptor = z.infer<typeof entityDescriptorSchema>;
export type EntityIdentity = z.infer<typeof entityIdentitySchema>;
export const assignmentSchema = z.strictObject({
  artboardId: idSchema, statusId: idSchema.nullable(), note: z.string().nullable(), attachmentIds: attachmentIdsSchema.nullable(),
  updatedById: idSchema.nullable(), updatedBy: z.string().nullable(), updatedAt: z.iso.datetime().nullable(),
  sequence: z.number().int().nonnegative().optional(),
});
export type Assignment = z.infer<typeof assignmentSchema>;

export const workflowStateSchema = z.strictObject({
  workflowVersion: workflowVersionSchema, reviewSequence: z.number().int().nonnegative(),
  visibilityVersion: workflowVersionSchema, reviewRevision: revisionSchema,
  statuses: z.array(workflowStatusSchema), assignments: z.array(assignmentSchema),
});
export type WorkflowState = z.infer<typeof workflowStateSchema>;
