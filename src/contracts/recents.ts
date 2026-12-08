import { z } from 'zod';
import { idSchema } from './common.js';

const recentPageIdSchema = z.union([idSchema, z.literal('*')]);
export const HOME_RECENTS_LIMIT = 4;

export const recentCanvasItemSchema = z.strictObject({
  kind: z.literal('canvas'),
  workingCopyId: idSchema,
  projectId: idSchema,
  projectName: z.string().min(1),
  canvasId: idSchema,
  canvasName: z.string().min(1),
  pageId: recentPageIdSchema.optional(),
  pageName: z.string().min(1).optional(),
  openedAt: z.string().datetime(),
  pageCount: z.number().int().min(0).optional(),
  artboardCount: z.number().int().min(0).optional(),
  designSystemId: idSchema.optional(),
});

const recentCanvasIdentitySchema = recentCanvasItemSchema.pick({
  projectId: true, workingCopyId: true, canvasId: true, pageId: true,
});

export const recentDesignSystemItemSchema = z.strictObject({
  kind: z.literal('design_system'),
  systemId: idSchema,
  name: z.string().min(1),
  openedAt: z.string().datetime(),
});

export const recentItemSchema = z.discriminatedUnion('kind', [
  recentCanvasItemSchema,
  recentDesignSystemItemSchema,
]);

export const listRecentsInputSchema = z.strictObject({
  limit: z.number().int().min(1).optional(),
  workingCopyId: idSchema.optional(),
});

export const listRecentsOutputSchema = z.strictObject({
  items: z.array(recentItemSchema),
  unavailableSystemIds: z.array(idSchema).optional(),
  unverifiedSystemIds: z.array(idSchema).optional(),
  unverifiedCanvases: z.array(recentCanvasIdentitySchema).optional(),
});

export const touchRecentInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('canvas'),
    workingCopyId: idSchema,
    canvasId: idSchema,
    pageId: recentPageIdSchema.optional(),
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
export type RecentCanvasIdentity = z.infer<typeof recentCanvasIdentitySchema>;
export type RecentDesignSystemItem = z.infer<typeof recentDesignSystemItemSchema>;
export type RecentItem = z.infer<typeof recentItemSchema>;
export type ListRecentsInput = z.infer<typeof listRecentsInputSchema>;
export type ListRecentsOutput = z.infer<typeof listRecentsOutputSchema>;
export type TouchRecentInput = z.infer<typeof touchRecentInputSchema>;
export type TouchRecentOutput = z.infer<typeof touchRecentOutputSchema>;

export function recentItemKey(item: RecentItem): string {
  return item.kind === 'canvas' ? `project:${item.projectId}` : `design_system:${item.systemId}`;
}

export function recentsByTime(items: readonly RecentItem[]): RecentItem[] {
  return [...items].sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt));
}

export function newestRecents(items: readonly RecentItem[]): RecentItem[] {
  const newest = new Map<string, RecentItem>();
  for (const item of recentsByTime(items)) {
    const key = recentItemKey(item);
    if (!newest.has(key)) newest.set(key, item);
  }
  return [...newest.values()];
}

const legacyCanvasSchema = recentCanvasItemSchema.partial({ projectId: true });
const storedItemsSchema = z.array(z.unknown());

export function readStoredRecents(value: unknown, projects: ReadonlyMap<string, string>): RecentItem[] {
  const raw = storedItemsSchema.safeParse(value);
  if (!raw.success) return [];
  return recentsByTime(raw.data.flatMap((item): RecentItem[] => {
    const canvas = legacyCanvasSchema.safeParse(item);
    if (canvas.success) {
      const projectId = projects.get(canvas.data.workingCopyId);
      return projectId ? [{ ...canvas.data, projectId }] : [];
    }
    const system = recentDesignSystemItemSchema.safeParse(item);
    return system.success ? [system.data] : [];
  }));
}
