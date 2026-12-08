import { z } from 'zod';
import { artboardApprovalCountsSchema, artboardApprovalItemSchema, artboardApprovalStatusSchema } from './artboard-approval.js';
import { idSchema, revisionSchema } from './common.js';
import { attachmentIdsSchema } from './review-image.js';

export const workflowVersionSchema = z.number().int().positive();
export const workflowNameSchema = z.string().trim().min(1).max(80).regex(/^[^<>\p{Cc}]+$/u);
export const workflowColorTokens = ['muted', 'amber', 'red', 'green', 'copper', 'blue', 'purple'] as const;
export const workflowColorSchema = z.union([
  z.enum(workflowColorTokens),
  z.string().regex(/^#[0-9a-fA-F]{6}$/).transform(color => color.toUpperCase()),
]);
export const workflowDefaults = {
  in_progress: { name: 'В работе', color: 'muted' },
  pending_approval: { name: 'На одобрении', color: 'amber' },
  needs_rework: { name: 'На доработку', color: 'red' },
  approved: { name: 'Одобрено', color: 'green' },
} as const;
const fields = { category: artboardApprovalStatusSchema, name: workflowNameSchema, color: workflowColorSchema };
const copy = { workingCopyId: idSchema };
const mutation = { ...copy,
  operationId: idSchema.describe('Unique key for this change. Reuse it only when retrying the same request.'),
  expectedWorkflowVersion: workflowVersionSchema.describe('Current workflowVersion from the project workflow catalog.'),
};
export const workflowCursorSchema = z.string().min(1).max(4096);
export const workflowPageFields = { cursor: workflowCursorSchema.optional(), limit: z.number().int().min(1).max(200).optional() };
const statusIds = z.array(idSchema).min(1).max(200);
export const workflowStatusSchema = z.strictObject({
  ...fields, statusId: idSchema, sortKey: z.number().int().nonnegative(), isDefault: z.boolean(),
  archivedAt: z.iso.datetime().nullable(), version: workflowVersionSchema,
});
export type WorkflowStatus = z.infer<typeof workflowStatusSchema>;
export const workflowStatusSnapshotSchema = workflowStatusSchema.pick({ statusId: true, category: true, name: true, color: true })
  .extend({ explicit: z.boolean() });
export type WorkflowStatusSnapshot = z.infer<typeof workflowStatusSnapshotSchema>;

export const listWorkflowStatusesSchema = z.strictObject({ ...copy,
  includeUsage: z.boolean().optional().describe('Include assignment counts for editors, including assignments in the trash.'),
});
const countsByStatusSchema = z.record(idSchema, z.number().int().nonnegative());
export const workflowCatalogSchema = z.strictObject({
  workflowVersion: workflowVersionSchema, categories: z.array(artboardApprovalStatusSchema), statuses: z.array(workflowStatusSchema),
  usage: z.strictObject({ reviewRevision: revisionSchema, countsByStatus: countsByStatusSchema }).optional(),
});
export type WorkflowCatalog = z.infer<typeof workflowCatalogSchema>;

export const getArtboardWorkflowSchema = z.strictObject({
  ...copy, ...workflowPageFields, pageId: idSchema.optional(), artboardIds: statusIds.optional(),
  statusIds: statusIds.optional(), category: artboardApprovalStatusSchema.optional(),
});
export const setArtboardWorkflowSchema = z.strictObject({
  ...mutation, artboardIds: statusIds, statusId: idSchema.nullable().describe('Active status ID from this project, or null to clear the explicit assignment.'),
  expectedRevision: revisionSchema, expectedReviewRevision: revisionSchema,
  expectedArtboardApprovalVersion: revisionSchema.optional(),
  note: z.string().max(2000).nullable().optional(), attachmentIds: attachmentIdsSchema.optional(),
});
export type SetArtboardWorkflow = z.infer<typeof setArtboardWorkflowSchema>;
export const manageWorkflowStatusesSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...mutation, ...fields, action: z.literal('create') }),
  z.strictObject({ ...mutation, action: z.literal('update'), statusId: idSchema,
    category: fields.category.optional(), name: fields.name.optional(), color: fields.color.optional(),
    expectedReviewRevision: revisionSchema.optional(), expectedAffectedCount: z.number().int().nonnegative().optional() }),
  z.strictObject({ ...mutation, action: z.literal('reorder'), category: fields.category,
    statusIds: statusIds.describe('Complete ordered list of active status IDs in the category.') }),
  z.strictObject({ ...mutation, action: z.literal('archive'), statusId: idSchema,
    replacementStatusId: idSchema.optional().describe('Required for a status in use. Choose another active status in the same category.'),
    expectedReviewRevision: revisionSchema.optional() }),
]);
export type ManageWorkflowStatuses = z.infer<typeof manageWorkflowStatusesSchema>;

export const workflowItemSchema = artboardApprovalItemSchema.extend({
  statusId: idSchema, explicitStatusId: idSchema.nullable(),
  statusDetails: workflowStatusSnapshotSchema, updatedById: idSchema.nullable(),
});
export const workflowReviewSchema = z.strictObject({
  contentRevision: revisionSchema, visibilityVersion: workflowVersionSchema, reviewRevision: revisionSchema,
  reviewSequence: z.number().int().nonnegative(), workflowVersion: workflowVersionSchema,
  items: z.array(workflowItemSchema), countsByCategory: artboardApprovalCountsSchema,
  countsByStatus: countsByStatusSchema, nextCursor: workflowCursorSchema.optional(),
});
export type WorkflowReview = z.infer<typeof workflowReviewSchema>;
