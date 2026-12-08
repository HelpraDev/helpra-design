import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import { workflowPageFields, workflowStatusSnapshotSchema } from './workflow.js';

export const lifecycleKindSchema = z.enum(['artboard', 'page', 'canvas']);
export const projectEventKindSchema = z.enum([...lifecycleKindSchema.options, 'project', 'workflow_status']);
export const projectEventActionSchema = z.enum([
  'imported_baseline', 'artboard_status_changed', 'approval_note_changed',
  'workflow_status_created', 'workflow_status_updated', 'workflow_status_archived', 'workflow_statuses_reordered',
  'entity_deleted', 'entity_restored', 'project_sources_saved', 'git_sources_imported',
]);
export const projectEventsInputSchema = z.strictObject({
  workingCopyId: idSchema, ...workflowPageFields, entityKind: projectEventKindSchema.optional(), entityId: idSchema.optional(),
  actions: z.array(projectEventActionSchema).min(1).max(projectEventActionSchema.options.length).optional(),
  includeDetails: z.boolean().optional().describe('Include saved object names for deletion and restoration events.'),
});
export type ProjectEventsInput = z.infer<typeof projectEventsInputSchema>;

export const eventValueSchema = z.union([
  workflowStatusSnapshotSchema,
  z.strictObject({ parentId: idSchema.nullable(), parentIndex: z.number().int().nonnegative() }),
  z.strictObject({ statusIds: z.array(idSchema) }),
  z.strictObject({ importedSequence: z.number().int().nonnegative(), assignments: z.number().int().nonnegative(),
    sourceDigest: revisionSchema, reviewDigest: revisionSchema }),
]);
export const projectEventSchema = z.strictObject({
  eventId: idSchema, workingCopyId: idSchema.nullable(), seq: z.number().int().positive(),
  entityKind: projectEventKindSchema, entityId: idSchema, action: projectEventActionSchema, displayName: z.string().optional(),
  actorId: idSchema.nullable(), actorDisplay: z.string(), actorKind: z.enum(['human', 'agent', 'system', 'legacy']),
  channel: z.enum(['http', 'mcp', 'local', 'system', 'legacy']), credentialId: idSchema.nullable(),
  at: z.iso.datetime(), operationId: idSchema.nullable(), contentRevision: revisionSchema.nullable(),
  correlationId: idSchema.nullable(), from: eventValueSchema.nullable(), to: eventValueSchema.nullable(),
});
export type ProjectEvent = z.infer<typeof projectEventSchema>;
export const projectEventsSchema = z.strictObject({
  items: z.array(projectEventSchema), historyStartsAt: z.iso.datetime().nullable(),
  importedBaseline: z.iso.datetime().nullable(), nextCursor: workflowPageFields.cursor,
});
export type ProjectEvents = z.infer<typeof projectEventsSchema>;
