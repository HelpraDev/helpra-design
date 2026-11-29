import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import type { ApplyChangesResult } from './project.types.js';

export const MAX_ARTBOARD_TRANSITIONS = 200;

export const screenTransitionSchema = z.strictObject({
  id: idSchema,
  nodeId: z.string().min(1).max(200).optional(),
  instanceId: z.string().min(1).max(200).optional(),
  selector: z.string().min(1).max(500).optional(),
  targetArtboardId: idSchema,
  label: z.string().min(1).max(200).optional(),
  updatedAt: z.iso.datetime().optional(),
  updatedBy: z.string().min(1).max(200).optional(),
}).superRefine((value, ctx) => {
  if (!value.nodeId && !value.selector) {
    ctx.addIssue({
      code: 'custom',
      path: ['nodeId'],
      message: 'Provide nodeId or selector for a screen transition',
    });
  }
});
export type ScreenTransition = z.infer<typeof screenTransitionSchema>;

export const artboardTransitionsPatchSchema = z.strictObject({
  artboardId: idSchema,
  transitions: z.array(screenTransitionSchema).max(MAX_ARTBOARD_TRANSITIONS),
});
export type ArtboardTransitionsPatch = z.infer<typeof artboardTransitionsPatchSchema>;

export const screenTransitionItemSchema = z.strictObject({
  id: idSchema,
  artboardId: idSchema,
  artboardName: z.string(),
  pageId: idSchema,
  pageName: z.string(),
  canvasId: idSchema,
  canvasName: z.string(),
  nodeId: z.string().nullable(),
  instanceId: z.string().nullable(),
  selector: z.string().nullable(),
  targetArtboardId: idSchema,
  targetArtboardName: z.string().nullable(),
  targetPageId: idSchema.nullable(),
  targetCanvasId: idSchema.nullable(),
  targetExists: z.boolean(),
  label: z.string().nullable(),
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: z.string().nullable(),
});
export type ScreenTransitionItem = z.infer<typeof screenTransitionItemSchema>;

export const listScreenTransitionsInputSchema = z.strictObject({
  workingCopyId: idSchema,
  contentRevision: revisionSchema.optional(),
  artboardId: idSchema.optional(),
  targetArtboardId: idSchema.optional(),
  canvasId: idSchema.optional(),
  pageId: idSchema.optional(),
});
export type ListScreenTransitionsInput = z.infer<typeof listScreenTransitionsInputSchema>;

export const listScreenTransitionsOutputSchema = z.strictObject({
  projectId: idSchema,
  workingCopyId: idSchema,
  contentRevision: revisionSchema,
  total: z.number().int().nonnegative(),
  transitions: z.array(screenTransitionItemSchema),
});
export type ListScreenTransitionsOutput = z.infer<typeof listScreenTransitionsOutputSchema>;

export const screenTransitionMutationEntrySchema = z.strictObject({
  artboardId: idSchema,
  transitionId: idSchema.optional(),
  nodeId: z.string().min(1).max(200).optional(),
  instanceId: z.string().min(1).max(200).optional(),
  selector: z.string().min(1).max(500).optional(),
  targetArtboardId: idSchema.nullable(),
  label: z.string().max(200).nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.targetArtboardId === null) {
    if (!value.transitionId && !value.nodeId && !value.selector) {
      ctx.addIssue({
        code: 'custom',
        path: ['transitionId'],
        message: 'Provide transitionId, nodeId, or selector to remove a screen transition',
      });
    }
    return;
  }
  if (!value.nodeId && !value.selector) {
    ctx.addIssue({
      code: 'custom',
      path: ['nodeId'],
      message: 'Provide nodeId or selector to set a screen transition',
    });
  }
});
export type ScreenTransitionMutationEntry = z.infer<typeof screenTransitionMutationEntrySchema>;

export const setScreenTransitionsInputSchema = z.strictObject({
  workingCopyId: idSchema,
  operationId: idSchema.optional(),
  expectedRevision: revisionSchema.optional(),
  artboardId: idSchema.optional(),
  transitionId: idSchema.optional(),
  nodeId: z.string().min(1).max(200).optional(),
  instanceId: z.string().min(1).max(200).optional(),
  selector: z.string().min(1).max(500).optional(),
  targetArtboardId: idSchema.nullable().optional(),
  label: z.string().max(200).nullable().optional(),
  transitions: z.array(screenTransitionMutationEntrySchema).min(1).max(MAX_ARTBOARD_TRANSITIONS).optional(),
  updatedBy: z.string().min(1).max(200).optional(),
}).superRefine((value, ctx) => {
  const hasSingle = value.artboardId !== undefined;
  const hasBatch = value.transitions !== undefined && value.transitions.length > 0;
  if (!hasSingle && !hasBatch) {
    ctx.addIssue({
      code: 'custom',
      path: ['artboardId'],
      message: 'Provide artboardId (single update) or transitions (batch update)',
    });
    return;
  }
  if (hasSingle && hasBatch) {
    ctx.addIssue({
      code: 'custom',
      path: ['transitions'],
      message: 'Provide either single artboardId fields or transitions batch, not both',
    });
    return;
  }
  if (hasSingle) {
    if (value.targetArtboardId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['targetArtboardId'],
        message: 'Provide targetArtboardId (or null to remove)',
      });
      return;
    }
    if (value.targetArtboardId === null) {
      if (!value.transitionId && !value.nodeId && !value.selector) {
        ctx.addIssue({
          code: 'custom',
          path: ['transitionId'],
          message: 'Provide transitionId, nodeId, or selector to remove a screen transition',
        });
      }
    } else if (!value.nodeId && !value.selector) {
      ctx.addIssue({
        code: 'custom',
        path: ['nodeId'],
        message: 'Provide nodeId or selector to set a screen transition',
      });
    }
  }
});
export type SetScreenTransitionsInput = z.infer<typeof setScreenTransitionsInputSchema>;

export interface SetScreenTransitionsOutput extends ApplyChangesResult {
  updatedArtboards: ArtboardTransitionsPatch[];
  transitions: ScreenTransitionItem[];
}
