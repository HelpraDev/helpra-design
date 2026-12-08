import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';

export const renameCanvasInputSchema = z.strictObject({
  workingCopyId: idSchema,
  canvasId: idSchema,
  operationId: idSchema.optional(),
  expectedRevision: revisionSchema,
  name: z.string().trim().min(1),
});

export const canvasNameEditSchema = z.object({
  canvasId: idSchema,
  name: z.string().min(1),
  previousRevision: revisionSchema,
  contentRevision: revisionSchema,
});

export type RenameCanvasInput = z.infer<typeof renameCanvasInputSchema>;
export type CanvasNameEdit = z.infer<typeof canvasNameEditSchema>;
