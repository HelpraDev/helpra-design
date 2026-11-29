import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';

const appearance = {
  position: z.strictObject({ x: z.number().finite(), y: z.number().finite() }),
  width: z.number().finite().min(16).max(16384),
  text: z.string().max(20000),
  fontSize: z.number().finite().min(8).max(144),
  weight: z.number().int().min(100).max(900),
  italic: z.boolean(),
  textColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
};
const noteFill = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const textValueSchema = z.strictObject({ kind: z.literal('text'), ...appearance });
const noteValueSchema = z.strictObject({ kind: z.literal('note'), ...appearance, noteFill });

export const annotationValueSchema = z.discriminatedUnion('kind', [textValueSchema, noteValueSchema]);
export type AnnotationValue = z.infer<typeof annotationValueSchema>;
export const canvasAnnotationSchema = z.discriminatedUnion('kind', [
  textValueSchema.extend({ id: idSchema }), noteValueSchema.extend({ id: idSchema }),
]);
export type CanvasAnnotation = z.infer<typeof canvasAnnotationSchema>;
export const canvasAnnotationsSchema = z.array(canvasAnnotationSchema).max(1000).superRefine((annotations, context) => {
  const ids = new Set<string>();
  for (const [index, annotation] of annotations.entries()) {
    if (ids.has(annotation.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: 'Annotation IDs must be unique within a page' });
    ids.add(annotation.id);
  }
});
export const annotationPatchSchema = z.strictObject({ ...appearance, noteFill }).partial()
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), 'At least one annotation field is required');
export type AnnotationPatch = z.infer<typeof annotationPatchSchema>;

export const annotationListInputSchema = z.strictObject({ workingCopyId: idSchema, pageId: idSchema, contentRevision: revisionSchema.optional() });
export type AnnotationListInput = z.infer<typeof annotationListInputSchema>;
export const annotationListResultSchema = z.strictObject({ workingCopyId: idSchema, pageId: idSchema, contentRevision: revisionSchema, annotations: canvasAnnotationsSchema });
export type AnnotationListResult = z.infer<typeof annotationListResultSchema>;
const mutationBase = { workingCopyId: idSchema, operationId: idSchema, expectedRevision: revisionSchema, pageId: idSchema };
export const annotationMutationInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...mutationBase, kind: z.literal('create'), value: annotationValueSchema }),
  z.strictObject({ ...mutationBase, kind: z.literal('update'), id: idSchema, value: annotationPatchSchema }),
  z.strictObject({ ...mutationBase, kind: z.literal('delete'), id: idSchema }),
]);
export type AnnotationMutationInput = z.infer<typeof annotationMutationInputSchema>;
