import { z } from 'zod';
import { agentTargetKeySchema } from './agent-providers.js';
import { idSchema, revisionSchema } from './common.schemas.js';

export const maxCommentPoolItems = 200;
export const replyDeliveryConflict = 'reply_delivery_conflict';
export const replyDeliveryRefSchema = z.strictObject({ threadId: idSchema, messageId: idSchema });
export type ReplyDeliveryRef = z.infer<typeof replyDeliveryRefSchema>;
export const commentPoolThreadRefSchema = z.strictObject({
  threadId: idSchema,
  expectedThreadVersion: z.number().int().positive(),
  includeRoot: z.literal(false).optional(),
  replyIds: z.array(idSchema).min(1).max(maxCommentPoolItems)
    .refine(ids => new Set(ids).size === ids.length).optional(),
}).refine(ref => ref.includeRoot !== false || Boolean(ref.replyIds?.length));

export const commentPoolRequestSchema = z.strictObject({
  operationId: z.uuid({ version: 'v4' }),
  expectedRevision: revisionSchema,
  canvasId: idSchema,
  threads: z.array(commentPoolThreadRefSchema).min(1).max(maxCommentPoolItems)
    .refine(threads => new Set(threads.map(thread => thread.threadId)).size === threads.length &&
      threads.reduce((count, thread) => count + Number(thread.includeRoot !== false) + (thread.replyIds?.length ?? 0), 0) <= maxCommentPoolItems),
  destination: agentTargetKeySchema.refine(target => ['host', 'orca', 't3code'].includes(target.providerId)),
});
export type CommentPoolRequest = z.infer<typeof commentPoolRequestSchema>;
export type CommentPoolThreadRef = z.infer<typeof commentPoolThreadRefSchema>;
