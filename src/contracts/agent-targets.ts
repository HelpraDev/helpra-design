import { z } from 'zod';
import { idSchema } from './common.schemas.js';

export const activeAgentTargetSchema = z.strictObject({
  ideId: z.string().min(1).max(64),
  ideLabel: z.string().min(1).max(80),
  hasOpenAgent: z.literal(true),
  currentAgent: z.strictObject({
    targetRef: z.string().min(1).max(200),
    agentName: z.string().min(1).max(120),
    workspaceLabel: z.string().max(120).optional(),
  }),
  isSelectedForSession: z.boolean(),
});
export const agentTargetsSchema = z.strictObject({
  status: z.enum(['none', 'detected']),
  selectedIdeId: z.string().nullable(),
  discoveryIncomplete: z.boolean().optional(),
  activeIdeTargets: z.array(activeAgentTargetSchema),
  webhook: z.strictObject({ targetRef: z.string().min(1).max(200) }).optional(),
});
export const ideSelectionSchema = z.strictObject({ ideId: idSchema.max(64) });
export const dispatchIdSchema = z.string().regex(/^dsp_[a-f0-9]{32}$/);
export const agentDispatchSchema = z.strictObject({
  dispatchId: dispatchIdSchema, targetId: z.string(), targetName: z.string(),
  status: z.enum(['queued', 'delivered', 'failed']), updatedAt: z.string(),
  externalMessageId: z.string().optional(), errorCode: z.string().optional(),
});
export const dispatchDestinationSchema = /* @__PURE__ */ (() => z.strictObject({
  ideId: idSchema.max(64).optional(),
  targetRef: z.string().min(1).max(200).optional(),
  hostTarget: z.string().min(1).max(200).optional(),
  hostKind: z.enum(['orca', 'desktop']).optional(),
}).refine(value => Boolean(value.hostTarget) === Boolean(value.hostKind)
  && !(value.ideId && value.hostTarget) && (!value.targetRef || Boolean(value.ideId)),
  'Choose one destination'))();
export const requestDispatchSchema = /* @__PURE__ */ (() => dispatchDestinationSchema.safeExtend({
  workingCopyId: idSchema, messageId: idSchema, retry: z.boolean().optional(),
}))();
export type DispatchDestination = z.infer<typeof dispatchDestinationSchema>;
export type ActiveAgentTarget = z.infer<typeof activeAgentTargetSchema>;
export type AgentTargets = z.infer<typeof agentTargetsSchema>;
export type AgentDispatch = z.infer<typeof agentDispatchSchema>;
export type LegacyDispatchRequest = z.infer<typeof requestDispatchSchema>;
