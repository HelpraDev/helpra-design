import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import { lifecycleKindSchema } from './project-events.js';
import { workflowPageFields, workflowVersionSchema } from './workflow.js';

export const listTrashSchema = z.strictObject({
  workingCopyId: idSchema, ...workflowPageFields, entityKind: lifecycleKindSchema.optional(), parentId: idSchema.optional(),
  includeDetails: z.boolean().optional().describe('Include the saved object name and information about a parent in the trash.'),
});
export const restoreEntitySchema = z.strictObject({
  workingCopyId: idSchema, trashId: idSchema, expectedVersion: workflowVersionSchema,
  expectedRevision: revisionSchema, expectedVisibilityVersion: workflowVersionSchema, operationId: idSchema,
});
export const trashEntrySchema = z.strictObject({
  trashId: idSchema, entityKind: lifecycleKindSchema, entityId: idSchema, parentId: idSchema.nullable(),
  parentIndex: z.number().int().nonnegative(), beforeRevision: revisionSchema, preservedDescriptorHash: revisionSchema,
  cascadeId: idSchema, deletedEventId: idSchema, restoredEventId: idSchema.nullable(), version: workflowVersionSchema,
});
export type TrashEntry = z.infer<typeof trashEntrySchema>;
export const trashListEntrySchema = trashEntrySchema.extend({
  displayName: z.string().optional(), parentName: z.string().optional(), parentInTrash: z.boolean().optional(),
});
export type TrashListEntry = z.infer<typeof trashListEntrySchema>;
export const trashListSchema = z.strictObject({
  visibilityVersion: workflowVersionSchema, items: z.array(trashListEntrySchema), nextCursor: workflowPageFields.cursor,
});
export type TrashList = z.infer<typeof trashListSchema>;
export const restoreEntityResultSchema = z.strictObject({
  contentRevision: revisionSchema, visibilityVersion: workflowVersionSchema, restored: z.array(trashEntrySchema),
});
export type RestoreEntityResult = z.infer<typeof restoreEntityResultSchema>;
