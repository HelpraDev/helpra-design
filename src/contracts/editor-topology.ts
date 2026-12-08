import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';

export const editorTopologyPath = '/api/editor/topology';
export const editorTopologyInput = z.strictObject({
  workingCopyId: idSchema,
  contentRevision: revisionSchema,
  offset: z.number().int().positive().max(20_000),
});
