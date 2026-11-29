import { z } from 'zod';
import { idSchema } from './common.js';

const point = z.strictObject({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() });
const button = z.enum(['left', 'middle', 'right']).optional();
export const interactionsSchema = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('move'), at: point }),
  z.strictObject({ kind: z.literal('click'), at: point, button }),
  z.strictObject({ kind: z.literal('drag'), from: point, to: point, button, steps: z.number().int().min(1).max(60).optional() }),
])).min(1).max(32).describe('Replay viewport CSS-pixel coordinates in order using the browser pointer.');
export const compareAgainstSchema = z.strictObject({
  captureId: idSchema, maxDifferentPixels: z.number().int().nonnegative().default(0),
}).describe('Compare against a saved screenshot from this artboard. A size mismatch always fails.');
export const visualDiffSchema = z.strictObject({
  baselineCaptureId: idSchema, differentPixels: z.number().int().nonnegative(),
  maxDifferentPixels: z.number().int().nonnegative(), dimensionsMatch: z.boolean(), passed: z.boolean(),
  resource: z.strictObject({ id: idSchema, url: z.string() }).optional(),
});
export type CaptureInteractions = z.infer<typeof interactionsSchema>;
export type CaptureComparison = z.infer<typeof compareAgainstSchema>;
export type VisualDiff = z.infer<typeof visualDiffSchema>;
