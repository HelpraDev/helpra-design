import { z } from 'zod';
import { idSchema, rectSchema } from './common.js';

export const tokenBindingSchema = z.strictObject({
  customProperty: z.string().min(3).max(256).startsWith('--'),
  tokenPath: z.string().min(1).max(1024).optional(),
  match: z.enum(['reference', 'computed-value']),
});
export type TokenBinding = z.infer<typeof tokenBindingSchema>;

export const stylePropertyInspectionSchema = z.strictObject({
  computedValue: z.string().max(4096),
  bindings: z.array(tokenBindingSchema).max(16),
  // null means the winning authored declaration could not be established.
  isHardcoded: z.boolean().nullable(),
});
export type StylePropertyInspection = z.infer<typeof stylePropertyInspectionSchema>;

export const inspectedStylePropertySchema = z.enum([
  'display', 'flexDirection', 'justifyContent', 'alignItems', 'gap',
  'gridTemplateColumns', 'gridTemplateRows', 'padding', 'margin', 'fontFamily',
  'fontSize', 'fontWeight', 'lineHeight', 'color', 'backgroundColor', 'borderRadius', 'boxShadow',
]);
export const computedNodeStylesSchema = z.record(inspectedStylePropertySchema, stylePropertyInspectionSchema);
export type ComputedNodeStyles = z.infer<typeof computedNodeStylesSchema>;

// Generation and DOM IDs belong to one mounted document, including on a cached render.
export const treeGenerationSchema = z.number().int().nonnegative();
export const inspectionReadySchema = z.strictObject({ generation: treeGenerationSchema, afterLoad: z.boolean().optional() });
// The SDK advertises with inspection-ready. Only this editor command changes delivery.
export const enableLazyTreeSchema = z.strictObject({ requestId: idSchema });
export const lazyTreeEnabledSchema = enableLazyTreeSchema.extend({ generation: treeGenerationSchema });
export const selectDomSchema = z.strictObject({ generation: treeGenerationSchema, domId: idSchema });
export const highlightDomSchema = selectDomSchema.extend({ domId: idSchema.nullable() });
export const treeDirtySchema = z.strictObject({
  generation: treeGenerationSchema,
  reason: z.enum(['mutation', 'resize', 'scroll']),
});

const request = { requestId: idSchema, generation: treeGenerationSchema };
export const queryNodeStylesSchema = z.strictObject({ ...request, domId: idSchema, computedOnly: z.literal(true).optional() });
const unavailable = z.strictObject({ ...request, status: z.enum(['missing', 'stale', 'unavailable']) });
export const nodeStylesResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...request, status: z.literal('exact'), domId: idSchema, styles: computedNodeStylesSchema }),
  unavailable,
]);

// Null clears the Alt-hover overlay. Geometry is sent only in a correlated result.
export const spacingHoverSchema = z.strictObject({ generation: treeGenerationSchema, hoveredId: idSchema.nullable() });
export const querySpacingSchema = z.strictObject({ ...request, selectedId: idSchema, hoveredId: idSchema });
const geometry = { selectedRect: rectSchema, hoveredRect: rectSchema };
const distance = z.number().finite();
export const spacingMeasurementSchema = z.discriminatedUnion('relation', [
  z.strictObject({
    relation: z.literal('parent'), ...geometry,
    insets: z.strictObject({ top: distance, right: distance, bottom: distance, left: distance }),
  }),
  z.strictObject({
    relation: z.literal('sibling'), ...geometry,
    gapX: distance.nonnegative(), gapY: distance.nonnegative(),
  }),
]);
export type SpacingMeasurement = z.infer<typeof spacingMeasurementSchema>;
export const spacingResultSchema = z.discriminatedUnion('status', [
  querySpacingSchema.extend({ status: z.literal('exact'), measurement: spacingMeasurementSchema }),
  unavailable.extend({ status: z.enum(['missing', 'stale', 'unavailable', 'unrelated']) }),
]);

export type InspectionReady = z.infer<typeof inspectionReadySchema>;
export type TreeDirty = z.infer<typeof treeDirtySchema>;
export type QueryNodeStyles = z.infer<typeof queryNodeStylesSchema>;
export type NodeStylesResult = z.infer<typeof nodeStylesResultSchema>;
export type SpacingHover = z.infer<typeof spacingHoverSchema>;
export type QuerySpacing = z.infer<typeof querySpacingSchema>;
export type SpacingResult = z.infer<typeof spacingResultSchema>;
