import { dsThemeIdSchema } from './design-system-themes.js';
import { z } from 'zod';
import { idSchema, revisionSchema, viewportSchema } from './common.js';
import type { ApplyChangesResult, Artboard } from './project.types.js';

export const DEFAULT_ARTBOARD_BORDER_RADIUS = 17;
export const ARTBOARD_BORDER_RADII = [0, 8, 16, DEFAULT_ARTBOARD_BORDER_RADIUS, 24] as const;
export const artboardBorderRadiusSchema = z.literal(ARTBOARD_BORDER_RADII);
export type ArtboardBorderRadius = z.infer<typeof artboardBorderRadiusSchema>;
export const artboardThemeSchema = dsThemeIdSchema;
export const artboardPositionSchema = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
export const artboardPositionUpdateSchema = z.strictObject({ artboardId: idSchema, position: artboardPositionSchema });
export type ArtboardPositionUpdate = z.infer<typeof artboardPositionUpdateSchema>;
export const artboardPlacementSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('exact'), ...artboardPositionSchema.shape,
    snapToGridPx: z.number().int().min(1).max(128).optional(), avoidOverlap: z.boolean().default(false),
  }),
  z.strictObject({
    mode: z.literal('relative'), relativeToArtboardId: idSchema.optional(),
    position: z.enum(['right', 'left', 'below', 'above', 'after_pair', 'row_end']).default('right'),
    align: z.enum(['start', 'center', 'end']).default('start'),
    gapPx: z.number().int().min(0).max(2000).optional(), avoidOverlap: z.boolean().default(true),
  }),
]);
export const artboardBackgroundSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('theme_default') }),
  z.strictObject({ kind: z.literal('token'), token: z.string().regex(/^--[a-zA-Z0-9-]+$/).max(120) }),
  z.strictObject({ kind: z.literal('solid'), color: z.string().regex(/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i) }),
]);
export const artboardBackgroundInputSchema = z.union([
  artboardBackgroundSchema,
  z.strictObject({ kind: z.literal('token'), value: artboardBackgroundSchema.options[1].shape.token })
    .transform(({ value: token }) => ({ kind: 'token' as const, token })),
  z.strictObject({ kind: z.literal('solid'), value: artboardBackgroundSchema.options[2].shape.color })
    .transform(({ value: color }) => ({ kind: 'solid' as const, color })),
]);
export const artboardReferenceSchema = z.strictObject({
  enabled: z.boolean(), note: z.string().trim().max(280).optional(),
  updatedAt: z.iso.datetime().optional(), updatedBy: z.enum(['human', 'agent']).optional(),
});
const properties = {
  name: z.string().trim().min(1).max(120).optional(),
  viewport: viewportSchema.optional(),
  width: viewportSchema.shape.width.optional(), height: viewportSchema.shape.height.optional(),
  position: artboardPositionSchema.optional(),
  x: artboardPositionSchema.shape.x.optional(), y: artboardPositionSchema.shape.y.optional(),
  placement: artboardPlacementSchema.optional(), theme: artboardThemeSchema.optional(),
  background: artboardBackgroundInputSchema.optional(), borderRadius: artboardBorderRadiusSchema.optional(),
  isReference: z.boolean().optional(), referenceNote: z.string().trim().max(280).nullable().optional(),
  reference: artboardReferenceSchema.pick({ enabled: true, note: true }).extend({ note: artboardReferenceSchema.shape.note.nullable() }).optional(),
};
export const setArtboardAppearanceInputSchema = z.strictObject({
  workingCopyId: idSchema, operationId: idSchema.optional(), artboardId: idSchema,
  expectedRevision: revisionSchema.optional(), ...properties,
}).refine(input => Object.keys(properties).some(key => input[key as keyof typeof properties] !== undefined),
  'Specify at least one artboard property to update');
export type SetArtboardAppearanceInput = z.infer<typeof setArtboardAppearanceInputSchema>;

export interface ArtboardAppearanceUpdate {
  artboard?: Artboard;
  artboardId: string;
  borderRadius?: ArtboardBorderRadius;
  position?: Artboard['position'];
}

export interface SetArtboardAppearanceOutput extends ApplyChangesResult {
  artboardId: string;
  borderRadius?: ArtboardBorderRadius;
  artboard?: Artboard;
}
