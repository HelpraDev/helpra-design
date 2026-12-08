import { z } from 'zod';
import { idSchema, relativePathSchema, revisionSchema, viewportSchema } from './common.js';
import { artboardBackgroundInputSchema, artboardBorderRadiusSchema, artboardPlacementSchema, artboardThemeSchema } from './artboard-appearance.js';
import { artboardSchema } from './project.schemas.js';

export const artboardPresets = {
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1280, height: 800 },
  tablet: { width: 834, height: 1194 },
  mobile: { width: 390, height: 844 },
  modal: { width: 640, height: 480 },
  card: { width: 400, height: 320 },
};
const mutation = { workingCopyId: idSchema, operationId: idSchema, expectedRevision: revisionSchema };
export const deleteArtboardInputSchema = z.strictObject({ ...mutation, artboardId: idSchema });
export const restoreArtboardInputSchema = z.strictObject({ ...mutation, deletionOperationId: idSchema,
  group: z.literal(true).optional().describe('Restore the artboards from one batch deletion together.') });
export const artboardTopologyPatchSchema = z.strictObject({
  artboardId: idSchema, pageId: idSchema, path: relativePathSchema,
  index: z.number().int().nonnegative(), artboard: artboardSchema.nullable(),
});
export type ArtboardTopologyPatch = z.infer<typeof artboardTopologyPatchSchema>;
const defaultPlacement = { mode: 'relative', position: 'right', align: 'start', avoidOverlap: true } as const;
export const cloneContentSchema = z.enum(['full', 'empty_shell']);
export const createArtboardInputSchema = z.strictObject({
  ...mutation, pageId: idSchema,
  name: z.string().trim().min(1).max(120).default('Новый макет'),
  cloneFromArtboardId: idSchema.optional(), cloneContent: cloneContentSchema.default('full'),
  preset: z.enum(['desktop', 'laptop', 'tablet', 'mobile', 'modal', 'card']).optional(),
  viewport: viewportSchema.optional(), placement: artboardPlacementSchema.default(defaultPlacement),
  theme: artboardThemeSchema.optional(), background: artboardBackgroundInputSchema.optional(),
  borderRadius: artboardBorderRadiusSchema.optional(),
  mode: z.enum(['empty_sketch', 'recipe']).default('empty_sketch'), composition: z.unknown().optional(),
});
export const duplicateArtboardInputSchema = z.strictObject({
  ...mutation, sourceArtboardId: idSchema, targetCanvasId: idSchema.optional(), targetPageId: idSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(), cloneContent: cloneContentSchema.default('full'),
  copyTransitions: z.boolean().default(false), theme: artboardThemeSchema.optional(),
  placement: artboardPlacementSchema.optional(),
  position: artboardSchema.shape.position.optional(), scenario: artboardSchema.shape.scenario.optional(),
}).refine(input => !input.position || !input.placement, { path: ["position"], message: "Choose position or placement" });
export const setArtboardReferenceInputSchema = z.strictObject({
  workingCopyId: idSchema, operationId: idSchema.optional(), expectedRevision: revisionSchema.optional(),
  artboardId: idSchema.optional(), artboardIds: z.array(idSchema).min(1).max(20).optional(),
  isReference: z.boolean(), referenceNote: z.string().trim().max(280).nullable().optional(),
}).refine(input => Boolean(input.artboardId) !== Boolean(input.artboardIds), 'Provide artboardId or artboardIds');
