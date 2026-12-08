import { z } from 'zod';
import { agentDeliveryReceiptSchema } from './agent-delivery.js';
import { agentTargetKeySchema } from './agent-providers.js';
import { commentPoolRequestSchema } from './comment-pool.js';
import { idSchema, revisionSchema } from './common.schemas.js';
import { attachmentIdsSchema } from './review-image.js';

export const canvasTaskPath = (workingCopyId: string) => `/api/working-copies/${encodeURIComponent(workingCopyId)}/canvas-tasks`;
export const canvasTaskReceiptPath = (workingCopyId: string, operationId: string) =>
  `${canvasTaskPath(workingCopyId)}/${encodeURIComponent(operationId)}`;
export const canvasTaskRoute = /^\/api\/working-copies\/([^/]+)\/canvas-tasks(?:\/([^/]+)(\/fence)?)?$/u;
export const canvasTaskReceiptNotFound = 'canvas_task_receipt_not_found';

export const canvasTaskStatusSchema = z.union([
  z.strictObject({ dispatch: agentDeliveryReceiptSchema }),
  z.strictObject({ pending: z.literal(true) }),
]);
export const canvasTaskReconciliationSchema = z.union([canvasTaskStatusSchema, z.strictObject({ fenced: z.literal(true) })]);
export type CanvasTaskReconciliation = z.infer<typeof canvasTaskReconciliationSchema>;

export const maxCanvasTaskText = 10_000;
export const canvasTaskRequestSchema = z.strictObject({
  operationId: z.uuid({ version: 'v4' }),
  expectedRevision: revisionSchema,
  artboardIds: z.array(idSchema).min(1).max(200).refine(ids => new Set(ids).size === ids.length),
  destination: agentTargetKeySchema.refine(target => target.providerId === 'orca' || target.providerId === 't3code'),
  attachmentIds: attachmentIdsSchema.optional(),
  text: z.string().trim().min(1).max(maxCanvasTaskText),
});
export type CanvasTaskRequest = z.infer<typeof canvasTaskRequestSchema>;
export const canvasDeliveryRequestSchema = z.union([canvasTaskRequestSchema, commentPoolRequestSchema]);
export type CanvasDeliveryRequest = z.infer<typeof canvasDeliveryRequestSchema>;

export const canvasTaskScreenSchema = z.strictObject({
  artboardId: idSchema, pageId: idSchema, canvasId: idSchema, name: z.string().max(512),
});
