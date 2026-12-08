import { z } from 'zod';
import { setArtboardApprovalInputSchema } from './artboard-approval.js';
import { idSchema, revisionSchema } from './common.schemas.js';
import { setArtboardWorkflowSchema } from './workflow.js';

export const approvalCommentRequestSchema = z.strictObject({
  approvalOperation: setArtboardApprovalInputSchema,
  expectedReviewRevision: revisionSchema,
  observedRenderId: idSchema.optional(),
}).refine(({ approvalOperation: op }) => Boolean(op.operationId && op.artboardId && op.expectedRevision
  && op.status && !op.inlineAttachments && (op.note?.trim() || op.comment?.trim() || op.attachmentIds?.length)),
  'An approval operation with one saved note or attachment is required');

export const workflowCommentRequestSchema = z.strictObject({
  workflowOperation: setArtboardWorkflowSchema, expectedReviewRevision: revisionSchema, observedRenderId: idSchema.optional(),
}).refine(({ workflowOperation: op }) => op.artboardIds.length === 1 && op.statusId !== null &&
  Boolean(op.note?.trim() || op.attachmentIds?.length), 'One saved artboard workflow note or attachment is required');
export const externalApprovalCommentRequestSchema = z.union([approvalCommentRequestSchema, workflowCommentRequestSchema]);
export type ExternalApprovalCommentRequest = z.infer<typeof externalApprovalCommentRequestSchema>;

export const approvalCommentResultSchema = z.strictObject({
  threadId: idSchema, messageId: idSchema, threadVersion: z.number().int().positive(),
  sourceApprovalOperationId: idSchema,
});
export type ApprovalCommentRequest = z.infer<typeof approvalCommentRequestSchema>;
export type ApprovalCommentResult = z.infer<typeof approvalCommentResultSchema>;
