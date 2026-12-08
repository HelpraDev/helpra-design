import { z } from 'zod';
import { gitAutoSyncViewSchema } from './external-integrations.js';
import { idSchema } from './common.schemas.js';
import { projectPermissionsSchema, type ProjectCapabilities } from './external-access.js';
import { OPERATION_NAME_SET } from './operation-names.js';
import type { OperationName } from './operations.js';

export const editorEventPath = '/api/events';
export const editorHeartbeatMs = 8000;
export const editorEventFrameLimit = 128 * 1024;
const eventSequence = z.number().int().positive();
export const supportedOperation = z.custom<OperationName>(name => typeof name === 'string' && OPERATION_NAME_SET.has(name));
export const projectCapabilitiesSchema: z.ZodType<ProjectCapabilities> = z.strictObject({
  projectKey: z.uuid(), workingCopyId: idSchema, aclVersion: z.number().int().positive(),
  role: z.string().min(1), permissions: projectPermissionsSchema, operations: z.array(supportedOperation),
});

export const gitStatusEventSchema = z.strictObject({
  type: z.literal('git-sync-state'), target: z.enum(['project', 'system', 'ui']), targetId: idSchema,
  copyId: idSchema.optional(), seq: eventSequence.optional(), canManualSync: z.boolean().optional(), view: gitAutoSyncViewSchema.nullable(),
});
export const gitStatusSnapshotSchema = z.strictObject({
  type: z.literal('git-sync-snapshot'), seq: eventSequence.optional(), statuses: z.array(gitStatusEventSchema),
});
export const gitSnapshotFrameSchema = z.strictObject({
  type: z.literal('git-sync-snapshot-frame'), seq: eventSequence, index: z.number().int().nonnegative(),
  count: z.number().int().positive(), statuses: z.array(gitStatusEventSchema),
});
export type GitStatusEvent = z.infer<typeof gitStatusEventSchema>;
export type GitSnapshotFrame = z.infer<typeof gitSnapshotFrameSchema>;

export const gitLibraryEventSchema = z.strictObject({
  type: z.literal('git-library-changed'), systemId: idSchema, uiLibrary: z.string().optional(), workingCopyIds: z.array(idSchema).optional(),
});
export type GitEditorEvent = z.infer<typeof gitStatusEventSchema> | z.infer<typeof gitLibraryEventSchema>;

export const externalEditorEventSchema = z.discriminatedUnion('type', [
  gitStatusEventSchema, gitStatusSnapshotSchema, gitSnapshotFrameSchema, gitLibraryEventSchema,
  z.strictObject({ type: z.literal('session-ended') }),
  z.strictObject({ type: z.literal('session-changed') }),
  z.strictObject({ type: z.literal('project-unavailable'), workingCopyId: idSchema }),
  z.strictObject({ type: z.literal('external-state'), bridge: z.string(), gitCatalog: z.string().optional(), uiLibrary: z.string().optional(),
    project: z.strictObject({ access: projectCapabilitiesSchema, visibilityVersion: z.number().int().positive(),
      source: z.string(), workflow: z.string(), review: z.string().optional(), git: z.string().optional(), uiLibrary: z.string().optional(),
    }).optional() }),
]);
export type ExternalEditorEvent = z.infer<typeof externalEditorEventSchema>;
export type ExternalEditorState = Extract<ExternalEditorEvent, { type: 'external-state' }>;
