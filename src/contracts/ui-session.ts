import { z } from 'zod';
import { idSchema } from './common.schemas.js';

export const uiSessionHeader = 'x-helpra-ui-session';
export const uiSessionIdSchema = z.uuid({ version: 'v4' });
export const uiStateSchema = z.strictObject({
  selectedIds: z.array(idSchema).max(1000),
  camera: z.strictObject({ x: z.number().finite(), y: z.number().finite(), zoom: z.number().min(0.001).max(8) }),
  pageId: z.union([idSchema, z.literal(''), z.literal('*')]).optional(),
});
export type UiState = z.infer<typeof uiStateSchema>;
