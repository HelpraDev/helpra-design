import { z } from 'zod';
import { t3ThreadIdSchema } from '../../contracts/agent-providers.js';

const runStatus = z.string().min(1).max(80);
const knownRunStatus = z.enum(['preparing', 'queued', 'starting', 'running', 'waiting', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back']);
const thread = z.object({
  threadId: t3ThreadIdSchema,
  projectId: t3ThreadIdSchema,
  title: z.string().max(4096),
  status: runStatus,
  createdAt: z.iso.datetime({ offset: true }),
  settled: z.boolean(),
  snoozed: z.boolean(),
  relationshipToParent: z.string().max(80).nullable(),
});
export const t3ListSchema = z.array(thread).max(1000).refine(items =>
  items.every(item => item.projectId === items[0]?.projectId)
  && new Set(items.map(item => item.threadId)).size === items.length, 'Mixed project or duplicate thread ID');
export const t3DetailSchema = z.object({
  thread: thread.extend({
    archived: z.boolean(), branch: z.string().max(4096).nullable(), worktreePath: z.string().max(16384).nullable(),
    activeRunId: t3ThreadIdSchema.nullable(), pendingRequestCount: z.number().int().nonnegative(),
    delegatedFrom: z.unknown().optional(),
  }),
  messages: z.array(z.unknown()).max(0),
  error: z.string().nullish(),
});
export const t3SendSchema = z.object({
  threadId: t3ThreadIdSchema, messageId: t3ThreadIdSchema, runId: t3ThreadIdSchema,
  status: knownRunStatus, delivery: z.enum(['started', 'queued']),
});
export type T3ListItem = z.infer<typeof thread>;
export type T3Detail = z.infer<typeof t3DetailSchema>['thread'];

export function parseCliJson<T>(schema: z.ZodType<T>, stdout: string): T | undefined {
  try { return schema.safeParse(JSON.parse(stdout)).data; }
  catch { return undefined; }
}
