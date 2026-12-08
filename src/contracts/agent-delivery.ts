import { z } from 'zod';
import { dispatchIdSchema } from './agent-targets.js';
import { idSchema } from './common.schemas.js';
import { maxCommentPoolItems } from './comment-pool.js';
import { agentDeliveryErrorSchema, agentTargetKeySchema, agentTargetSchema, providerDiscoverySchema, t3ThreadIdSchema } from './agent-providers.js';

export const agentContractHeader = 'X-Helpra-Agent-Contract';
export const agentSelectionScopeHeader = 'X-Helpra-Agent-Selection-Scope';
export const agentRuntimeStatusHeader = 'X-Helpra-Agent-Runtime-Status';
const selectionVersion = z.number().int().nonnegative();
const selectionScope = z.string().regex(/^[a-f0-9]{64}$/);
export const orcaTargetRestorationSchema = z.strictObject({
  id: z.uuid(),
  generation: z.string().min(1).max(4096),
});
export const scopedAgentTargetsSchema = z.strictObject({
  schemaVersion: z.literal(2),
  providers: z.array(providerDiscoverySchema),
  targets: z.array(agentTargetSchema),
  selectedTarget: agentTargetKeySchema.nullable(),
  selectedLabel: z.string().max(512).optional(),
  currentOrcaLabel: z.string().max(512).optional(),
  orcaRestoration: orcaTargetRestorationSchema.optional(),
  selectionState: z.enum(['none', 'default', 'selected', 'stale']),
  selectionVersion, selectionScope: selectionScope.nullable().optional(),
  requested: z.boolean(),
});
export const selectAgentTargetSchema = z.strictObject({
  destination: agentTargetKeySchema.nullable().optional(),
  requested: z.boolean().optional(),
  restoreLegacyOrca: z.literal(true).optional(),
  orcaRestoration: orcaTargetRestorationSchema.optional(),
  expectedSelectionVersion: selectionVersion,
  expectedSelectionScope: selectionScope.optional(),
}).refine(value => value.destination !== undefined || value.requested !== undefined, 'Select a target or change delivery intent')
  .refine(value => !value.restoreLegacyOrca || value.destination?.providerId === 'orca', 'Restore an Orca target')
  .refine(value => !value.orcaRestoration || value.restoreLegacyOrca, 'Associate the operation with an Orca restoration');
export const bindT3TargetSchema = z.strictObject({
  threadId: t3ThreadIdSchema, expectedSelectionVersion: selectionVersion, expectedSelectionScope: selectionScope.optional(),
});
export const requestAgentDeliverySchema = z.strictObject({
  workingCopyId: idSchema, messageId: idSchema, destination: agentTargetKeySchema.optional(), retry: z.boolean().optional(),
}).refine(value => value.retry === true || value.destination !== undefined, 'Choose a destination');

export const connectorOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.enum(['accepted', 'queued']),
    externalMessageId: z.string().max(220).optional(), externalRunId: z.string().max(220).optional(),
  }),
  z.strictObject({ status: z.literal('failed'), code: agentDeliveryErrorSchema, retry: z.enum(['same-target', 'none']) }),
  z.strictObject({ status: z.literal('unknown'), code: agentDeliveryErrorSchema, retry: z.literal('none') }),
]);
export const agentDeliveryStateSchema = z.discriminatedUnion('phase', [
  z.strictObject({ phase: z.enum(['preparing', 'sending']) }),
  z.strictObject({
    phase: z.literal('settled'),
    status: z.enum(['accepted', 'queued', 'failed', 'unknown']), code: agentDeliveryErrorSchema.optional(),
    retryable: z.boolean(), externalMessageId: z.string().max(220).optional(), externalRunId: z.string().max(220).optional(),
  }),
]);
export const deliveryEvidenceSchema = z.strictObject({
  screenshot: z.enum(['available', 'not-captured', 'unavailable']),
  items: z.array(z.strictObject({
    id: idSchema, mode: z.enum(['local-path', 'mcp-resource', 'unavailable', 'native-png']),
  })).max(7 * maxCommentPoolItems),
});
export const agentDeliveryReceiptSchema = z.strictObject({
  schemaVersion: z.literal(2), dispatchId: dispatchIdSchema, messageId: idSchema,
  updatedAt: z.string(), attempt: z.number().int().positive(), destination: agentTargetKeySchema,
  targetLabel: z.string().max(512), delivery: agentDeliveryStateSchema, evidence: deliveryEvidenceSchema.optional(),
});
export const agentDeliveryStatusesSchema = z.array(z.strictObject({ messageId: idSchema, dispatch: agentDeliveryReceiptSchema }));

export type ScopedAgentTargets = z.infer<typeof scopedAgentTargetsSchema>;
export type SelectAgentTarget = z.infer<typeof selectAgentTargetSchema>;
export type BindT3Target = z.infer<typeof bindT3TargetSchema>;
export type RequestAgentDelivery = z.infer<typeof requestAgentDeliverySchema>;
export type AgentDeliveryReceipt = z.infer<typeof agentDeliveryReceiptSchema>;
export type AgentDeliveryState = z.infer<typeof agentDeliveryStateSchema>;
export type ConnectorOutcome = z.infer<typeof connectorOutcomeSchema>;
export type DeliveryEvidence = z.infer<typeof deliveryEvidenceSchema>;
