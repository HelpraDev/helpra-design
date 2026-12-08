import { z } from 'zod';
import { idSchema } from './common.js';

export const MAX_REVIEW_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_REVIEW_ATTACHMENTS = 6;
export const reviewImageMimeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp']);
export const reviewImageIdSchema = z.string().regex(/^att_[a-f0-9]{64}$/);
export const reviewImageInputSchema = z.strictObject({
  fileName: z.string().trim().min(1).max(160).refine(value => !/[\\/]/.test(value) && Array.from(value).every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127), 'Invalid attachment filename'),
  mimeType: reviewImageMimeSchema,
  base64: z.string().min(4).max(Math.ceil(MAX_REVIEW_IMAGE_BYTES / 3) * 4),
});
export const uploadReviewImageSchema = reviewImageInputSchema.extend({ workingCopyId: idSchema });
export const attachmentIdsSchema = z.array(reviewImageIdSchema).max(MAX_REVIEW_ATTACHMENTS);
export const missingStagedAttachmentsSchema = z.object({ stagedAttachmentIds: attachmentIdsSchema.min(1) });
export const inlineAttachmentFields = {
  attachmentIds: attachmentIdsSchema.optional(),
  inlineAttachments: z.array(reviewImageInputSchema).max(MAX_REVIEW_ATTACHMENTS).optional(),
};
export const reviewImageSchema = z.strictObject({
  id: reviewImageIdSchema, attachmentId: reviewImageIdSchema,
  fileName: reviewImageInputSchema.shape.fileName, mimeType: reviewImageMimeSchema,
  byteLength: z.number().int().min(1).max(MAX_REVIEW_IMAGE_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), url: z.string(), resourceUri: z.string(),
});
export type ReviewImage = z.infer<typeof reviewImageSchema>;
export type ReviewImageInput = z.infer<typeof reviewImageInputSchema>;
