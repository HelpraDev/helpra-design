import { z } from 'zod';
import { idSchema } from './common.js';

export const recentCanvasItemSchema = z.strictObject({
  kind: z.literal('canvas'),
  workingCopyId: idSchema,
  projectId: idSchema,
  projectName: z.string().min(1).max(200),
  canvasId: idSchema,
  canvasName: z.string().min(1).max(200),
  openedAt: z.string().datetime(),
  pageCount: z.number().int().min(0).optional(),
  artboardCount: z.number().int().min(0).optional(),
  designSystemId: idSchema.optional(),
});

export const recentDesignSystemItemSchema = z.strictObject({
  kind: z.literal('design_system'),
  systemId: idSchema,
  name: z.string().min(1).max(200),
  openedAt: z.string().datetime(),
});

export const recentItemSchema = z.discriminatedUnion('kind', [
  recentCanvasItemSchema,
  recentDesignSystemItemSchema,
]);

export const listRecentsInputSchema = z.strictObject({
  limit: z.number().int().min(1).max(12).optional(),
});

export const listRecentsOutputSchema = z.strictObject({
  items: z.array(recentItemSchema),
});

export const touchRecentInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('canvas'),
    workingCopyId: idSchema,
    canvasId: idSchema,
  }),
  z.strictObject({
    kind: z.literal('design_system'),
    systemId: idSchema,
  }),
]);

export const touchRecentOutputSchema = z.strictObject({
  item: recentItemSchema,
});

export type RecentCanvasItem = z.infer<typeof recentCanvasItemSchema>;
export type RecentDesignSystemItem = z.infer<typeof recentDesignSystemItemSchema>;
export type RecentItem = z.infer<typeof recentItemSchema>;
export type ListRecentsInput = z.infer<typeof listRecentsInputSchema>;
export type ListRecentsOutput = z.infer<typeof listRecentsOutputSchema>;
export type TouchRecentInput = z.infer<typeof touchRecentInputSchema>;
export type TouchRecentOutput = z.infer<typeof touchRecentOutputSchema>;
