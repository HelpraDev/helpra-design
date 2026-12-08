import { attachmentIdsSchema, inlineAttachmentFields, reviewImageSchema } from './review-image.js';
import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import type { ApplyChangesResult } from './project.types.js';

export const ARTBOARD_APPROVAL_STATUSES = [
  'pending_approval',
  'in_progress',
  'needs_rework',
  'approved',
] as const;

export const artboardApprovalStatusSchema = z.enum(ARTBOARD_APPROVAL_STATUSES);
export type ArtboardApprovalStatus = z.infer<typeof artboardApprovalStatusSchema>;

export const artboardApprovalSchema = z.strictObject({
  status: artboardApprovalStatusSchema,
  updatedAt: z.iso.datetime(),
  updatedBy: z.string().min(1).max(200).optional(),
  note: z.string().max(2000).optional(),
  attachmentIds: attachmentIdsSchema.optional(),
});
export type ArtboardApproval = z.infer<typeof artboardApprovalSchema>;

export const artboardApprovalCountsSchema = z.strictObject({
  pending_approval: z.number().int().nonnegative(),
  in_progress: z.number().int().nonnegative(),
  needs_rework: z.number().int().nonnegative(),
  approved: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type ArtboardApprovalCounts = z.infer<typeof artboardApprovalCountsSchema>;

export const artboardApprovalItemSchema = z.strictObject({
  canvasId: idSchema,
  canvasName: z.string(),
  pageId: idSchema,
  pageName: z.string(),
  pageTitle: z.string(),
  artboardId: idSchema,
  artboardName: z.string(),
  title: z.string(),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  status: artboardApprovalStatusSchema,
  explicitStatus: artboardApprovalStatusSchema.nullable(),
  comment: z.string().nullable(),
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: z.string().nullable(),
  approvalVersion: revisionSchema.optional(),
  approval: artboardApprovalSchema.extend({ attachments: z.array(reviewImageSchema).max(6).optional() }).nullable(),
  attachments: z.array(reviewImageSchema).max(6).optional(),
});
export type ArtboardApprovalItem = z.infer<typeof artboardApprovalItemSchema>;

export const listArtboardApprovalsInputSchema = z.strictObject({
  workingCopyId: idSchema,
  contentRevision: revisionSchema.optional(),
  status: z.union([
    artboardApprovalStatusSchema,
    z.array(artboardApprovalStatusSchema).min(1).max(4),
  ]).optional(),
  canvasId: idSchema.optional(),
  pageId: idSchema.optional(),
  search: z.string().trim().max(200).optional(),
});
export type ListArtboardApprovalsInput = z.infer<typeof listArtboardApprovalsInputSchema>;

export const listArtboardApprovalsOutputSchema = z.strictObject({
  projectId: idSchema,
  workingCopyId: idSchema,
  contentRevision: revisionSchema,
  reviewRevision: revisionSchema,
  reviewSequence: z.number().int().nonnegative().optional(),
  counts: artboardApprovalCountsSchema,
  artboards: z.array(artboardApprovalItemSchema),
});
export type ListArtboardApprovalsOutput = z.infer<typeof listArtboardApprovalsOutputSchema>;

export const setArtboardApprovalInputSchema = z.strictObject({
  workingCopyId: idSchema,
  operationId: idSchema.optional(),
  expectedRevision: revisionSchema.optional(),
  expectedReviewRevision: revisionSchema.optional(),
  expectedArtboardApprovalVersion: revisionSchema.optional(),
  observedApprovalReviewSequence: z.number().int().nonnegative().optional(),
  artboardId: idSchema.optional(),
  artboardIds: z.array(idSchema).min(1).max(200).optional(),
  status: artboardApprovalStatusSchema.nullable(),
  ...inlineAttachmentFields,
  note: z.string().max(2000).nullable().optional(),
  comment: z.string().max(2000).nullable().optional(),
  updatedBy: z.string().min(1).max(200).optional(),
}).superRefine((value, ctx) => {
  const hasSingle = value.artboardId !== undefined;
  const hasBatch = value.artboardIds !== undefined && value.artboardIds.length > 0;
  if (value.expectedArtboardApprovalVersion && !hasSingle) {
    ctx.addIssue({ code: 'custom', path: ['artboardId'], message: 'An approval version applies to one artboard' });
  }
  if (!hasSingle && !hasBatch) {
    ctx.addIssue({ code: 'custom', path: ['artboardId'], message: 'Provide artboardId or artboardIds' });
  }
  if (hasSingle && hasBatch) {
    ctx.addIssue({ code: 'custom', path: ['artboardIds'], message: 'Provide either artboardId or artboardIds, not both' });
  }
});
export type SetArtboardApprovalInput = z.infer<typeof setArtboardApprovalInputSchema>;

export interface SetArtboardApprovalOutput extends ApplyChangesResult {
  reviewRevision: string;
  savedApprovalReviewRevision?: string;
  reviewSequence: number;
  updated: ArtboardApprovalItem[];
  counts: ArtboardApprovalCounts;
}
