import { z } from 'zod';
import { idSchema } from './common.js';

export const directoryPickerPath = '/api/local/pick-directory';
export const directoryPickerInputSchema = z.strictObject({ workingCopyId: idSchema.optional() });
export const directoryPickerResultSchema = z.discriminatedUnion('canceled', [
  z.object({ canceled: z.literal(true) }),
  z.object({ canceled: z.literal(false), path: z.string().min(1).max(4096) }),
]);
