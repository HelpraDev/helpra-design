import { z } from 'zod';

export const agentProviderIdSchema = z.enum(['orca', 't3code', 'webhook', 'host', 'opencode', 'vscode-cline', 'openclaw']);
export const ideProviderIdSchema = agentProviderIdSchema.exclude(['webhook']);
export const sessionIdeSchema = z.union([ideProviderIdSchema, z.literal('auto')]);
export const ideStatusPath = '/api/ide-status';
export const sessionIdeHeader = 'X-Helpra-Session-IDE';
export const deliveryTransportSchema = z.enum(['local-cli', 'orca-bridge', 'host-bridge', 'webhook', 'personal-bridge']);
export const agentDeliveryErrorSchema = z.enum([
  'cli_not_found', 'cli_unsupported', 'runtime_unavailable', 'project_unbound', 'target_unavailable',
  'target_changed', 'protocol_mismatch', 'delivery_rejected', 'delivery_unknown', 'message_too_large',
  'evidence_unavailable', 'agent_unavailable', 'delivery_failed',
]);

const threadPrefix = 't3code:thread:';
export const t3ThreadIdSchema = z.string().min(1).max(200).refine(id =>
  id === id.trim() && !id.startsWith('-') && !/[\p{Cc}\p{Cs}]/u.test(id));
export function t3ThreadRef(id: string): string { return threadPrefix + id; }
export function t3ThreadIdFromRef(ref: string): string | undefined {
  if (!ref.startsWith(threadPrefix)) return undefined;
  return t3ThreadIdSchema.safeParse(ref.slice(threadPrefix.length)).data;
}

const targetIdentitySchema = z.strictObject({
  providerId: agentProviderIdSchema,
  instanceId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/),
  targetRef: z.string().min(1).max(220).refine(ref => ref === ref.trim() && !/[\p{Cc}\p{Cs}]/u.test(ref)),
});
const validTarget = (key: z.infer<typeof targetIdentitySchema>) =>
  key.providerId !== 't3code' || t3ThreadIdFromRef(key.targetRef) !== undefined;
export const agentTargetKeySchema = targetIdentitySchema.refine(validTarget, 'Invalid target reference');
export const agentCapabilitiesSchema = z.strictObject({
  mode: z.enum(['push', 'current-task', 'draft']),
  imageModes: z.array(z.enum(['local-path', 'mcp-resource', 'native-png'])),
  idempotentDispatch: z.boolean(),
  receiptLookup: z.boolean(),
});
export const agentTargetSchema = targetIdentitySchema.extend({
  label: z.string().min(1).max(512),
  project: z.strictObject({
    label: z.string().min(1).max(512), externalId: t3ThreadIdSchema.optional(),
    match: z.enum(['exact', 'bound', 'unknown']),
  }),
  environment: z.strictObject({ label: z.string().min(1).max(200), locality: z.enum(['same-host', 'remote', 'unknown']) }),
  transport: deliveryTransportSchema,
  branch: z.string().max(200).optional(),
  state: z.enum(['ready', 'busy', 'waiting-input', 'unavailable', 'unknown']),
  selectable: z.boolean(),
  unavailableReason: agentDeliveryErrorSchema.optional(),
  capabilities: agentCapabilitiesSchema,
}).refine(validTarget, 'Invalid target reference');

export const providerDiscoverySchema = z.strictObject({
  providerId: agentProviderIdSchema,
  state: z.enum(['not_installed', 'unsupported_cli', 'runtime_unavailable', 'project_unbound', 'no_threads', 'discovery_failed', 'ready']),
  runtimeDetected: z.boolean().optional(),
  version: z.string().max(80).optional(),
});

export type AgentProviderId = z.infer<typeof agentProviderIdSchema>;
export type IdeProviderId = z.infer<typeof ideProviderIdSchema>;
export type SessionIde = z.infer<typeof sessionIdeSchema>;
export type DeliveryTransport = z.infer<typeof deliveryTransportSchema>;
export type AgentDeliveryErrorCode = z.infer<typeof agentDeliveryErrorSchema>;
export type AgentTargetKey = z.infer<typeof agentTargetKeySchema>;
export type AgentTarget = z.infer<typeof agentTargetSchema>;
export type ProviderDiscovery = z.infer<typeof providerDiscoverySchema>;
