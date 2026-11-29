import { z } from 'zod';
import { changeScopeSchema, hashSchema, idSchema, relativePathSchema, revisionSchema } from './common.js';

const mutation = { workingCopyId: idSchema, operationId: idSchema, expectedRevision: revisionSchema };
export const patchFilesInputSchema = z.strictObject({
  ...mutation, changeScope: changeScopeSchema,
  threadRefs: z.array(z.strictObject({ threadId: idSchema, threadVersion: z.number().int().positive() })).max(100).optional(),
  patches: z.array(z.strictObject({
    path: relativePathSchema, expectedHash: hashSchema.optional(),
    hunks: z.array(z.strictObject({ oldText: z.string().min(1), newText: z.string(), replaceAll: z.boolean().default(false) })).min(1).max(100),
  })).min(1).max(100),
});
export const layoutPageInputSchema = z.strictObject({
  workingCopyId: idSchema, operationId: idSchema.optional(), expectedRevision: revisionSchema, pageId: idSchema,
  mode: z.enum(['grid', 'theme_columns', 'flow_horizontal']), gapX: z.number().int().min(0).max(2000).default(120),
  gapY: z.number().int().min(0).max(2000).default(160),
});
