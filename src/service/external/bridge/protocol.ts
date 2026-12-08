import { z } from 'zod';
import { connectorOutcomeSchema, deliveryEvidenceSchema } from '../../../contracts/agent-delivery.js';
import { agentTargetKeySchema, agentTargetSchema } from '../../../contracts/agent-providers.js';
import { dispatchIdSchema } from '../../../contracts/agent-targets.js';
import { bridgeGenerationSchema, bridgeHashSchema, bridgeIdSchema, bridgeProviderSchema, bridgePublicKeySchema,
  bridgeSignatureSchema } from '../../../contracts/bridge.js';
import { idSchema } from '../../../contracts/common.schemas.js';
import { deviceLabelSchema, opaqueValue } from '../../../contracts/external-credentials.js';
import { dispatchPayloadSchema } from '../../agent/payload.js';

const now = z.number().int().nonnegative();
const id = bridgeIdSchema;
const hash = bridgeHashSchema;
const attempt = bridgeGenerationSchema;
export const bridgeTargetLimit = 64;
export const bridgeResponseLimit = 4 * 1024 * 1024;
export const installInput = z.strictObject({ installId: id });
export const registerInput = installInput.extend({
  nonce: opaqueValue, publicKey: bridgePublicKeySchema, proof: bridgeSignatureSchema, deviceLabel: deviceLabelSchema,
});
export const leaseSchema = z.strictObject({
  sessionId: id, generation: bridgeGenerationSchema, leaseExpires: now,
});
export type BridgeLease = z.infer<typeof leaseSchema>;
export const bridgeProjectSchema = z.strictObject({ projectKey: id, workingCopyId: idSchema });
export type BridgeProject = z.infer<typeof bridgeProjectSchema>;
export function sameProject(left: BridgeProject, right: BridgeProject) {
  return left.projectKey === right.projectKey && left.workingCopyId === right.workingCopyId;
}

export const bridgeProjectsSchema = z.array(bridgeProjectSchema);
export const bridgeCatalogSchema = z.strictObject({ ownerId: id, instanceId: id, projects: bridgeProjectsSchema });
export const registerReply = leaseSchema.extend({ credentialExpiresAt: now });

export const advertisementSchema = z.strictObject({
  target: agentTargetSchema,
  identity: hash, project: bridgeProjectSchema.nullable(),
}).refine(({ target, project }) => bridgeProviderSchema.safeParse(target.providerId).success
  && target.transport === 'local-cli' && target.selectable && (target.providerId === 'orca' || project !== null));
export type Advertisement = z.infer<typeof advertisementSchema>;
const discoveryState = z.enum(['ready', 'no_threads', 'discovery_failed']);
const bridgeDiscoverySchema = z.strictObject({ project: bridgeProjectSchema, providerId: bridgeProviderSchema, state: discoveryState });
export type BridgeDiscovery = z.infer<typeof bridgeDiscoverySchema>;
export const heartbeatInput = z.strictObject({
  targets: z.array(advertisementSchema).max(bridgeTargetLimit),
  discoveries: z.array(bridgeDiscoverySchema).max(bridgeTargetLimit).default([]),
  discoveryOverflow: z.literal(true).optional(),
});
export const heartbeatReply = z.strictObject({ projects: bridgeProjectsSchema, leaseExpires: now });
export const nativeIdentitySchema = z.strictObject({
  ownerId: id, credentialRef: id, credentialDigest: hash, origin: z.url(),
});
export type BridgeIdentity = z.infer<typeof nativeIdentitySchema>;
export const bridgePeerSchema = nativeIdentitySchema.extend({
  installId: id, sessionId: id, generation: bridgeGenerationSchema,
});
export type BridgePeer = z.infer<typeof bridgePeerSchema>;
export const workKey = z.strictObject({ dispatchId: dispatchIdSchema, attempt, payloadHash: hash });
export type BridgeWorkKey = z.infer<typeof workKey>;
export const nativeReceiptIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,220}$/u);
export const deliveryReportSchema = z.strictObject({
  outcome: connectorOutcomeSchema, evidence: deliveryEvidenceSchema.optional(),
}).refine(({ outcome }) => outcome.status !== 'accepted' && outcome.status !== 'queued' ||
  [outcome.externalMessageId, outcome.externalRunId].every(id => id === undefined || nativeReceiptIdSchema.safeParse(id).success));
export type DeliveryReport = z.infer<typeof deliveryReportSchema>;
export const resultInput = workKey.extend({ report: deliveryReportSchema });
export const workSchema = z.discriminatedUnion('kind', [
  workKey.extend({ kind: z.literal('deliver'), project: bridgeProjectSchema, advertisement: advertisementSchema,
    payload: dispatchPayloadSchema }),
  workKey.extend({ kind: z.literal('recover') }),
]);
export type BridgeWork = z.infer<typeof workSchema>;

export const savedTargetSchema = z.strictObject({
  ownerId: id, installId: id, credentialRef: id, generation: bridgeGenerationSchema,
  advertisement: advertisementSchema, deviceLabel: deviceLabelSchema,
});
export type SavedBridgeTarget = z.infer<typeof savedTargetSchema>;
const destinationSchema = z.strictObject({
  key: agentTargetKeySchema, identity: hash,
});
export const selectionSchema = z.strictObject({
  version: bridgeGenerationSchema, requested: z.boolean(), destination: destinationSchema.nullable(),
  label: z.string().max(512).nullable(),
});
export type BridgeSelection = z.infer<typeof selectionSchema>;
const receiptKey = { ownerId: id, ...bridgeProjectSchema.shape, threadId: idSchema, messageId: idSchema };
const receipt = {
  ...receiptKey, ...workKey.shape, installId: id, credentialRef: id,
  destination: savedTargetSchema, payload: dispatchPayloadSchema, messageHash: hash,
};
export const storedReceiptSchema = z.strictObject({
  ...receipt, generation: z.number().int().nonnegative(), startedGeneration: bridgeGenerationSchema.nullable(), updatedAt: now,
  state: z.enum(['prepared', 'started', 'unknown', 'settled']), report: deliveryReportSchema.nullable(),
});
export type StoredBridgeReceipt = z.infer<typeof storedReceiptSchema>;
// List/status responses can omit the potentially large snapshot.
export const receiptStatusSchema = storedReceiptSchema.omit({ payload: true, payloadHash: true });
export type BridgeReceiptStatus = z.infer<typeof receiptStatusSchema>;
const sessionScope = {
  ownerId: id, tabKey: hash, ...bridgeProjectSchema.shape,
};
const statuses = { ownerId: id, ...bridgeProjectSchema.shape, threadId: idSchema };
const lease = { peer: bridgePeerSchema, now };
export const bridgeCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('recover'), now }),
  z.strictObject({ action: z.literal('register'), ...nativeIdentitySchema.shape, ...installInput.shape,
    publicKey: bridgePublicKeySchema, deviceLabel: deviceLabelSchema, sessionId: id, now }),
  z.strictObject({ action: z.literal('check'), ...lease }),
  z.strictObject({ action: z.literal('disconnect'), ...lease }),
  z.strictObject({ action: z.literal('heartbeat'), ...lease, ...heartbeatInput.pick({ targets: true }).shape }),
  z.strictObject({ action: z.literal('presence'), ownerId: id, origin: z.url(), now }),
  z.strictObject({ action: z.literal('selection'), ...sessionScope }),
  z.strictObject({ action: z.literal('select'), ...sessionScope, value: selectionSchema, expectedVersion: z.number().int().nonnegative(), now }),
  z.strictObject({ action: z.literal('receipt'), ...receiptKey }),
  z.strictObject({ action: z.literal('canvasTaskReceipt'), ...receiptKey, fence: z.boolean() }),
  z.strictObject({ action: z.literal('statuses'), ...statuses }),
  z.strictObject({ action: z.literal('prepare'), ...receipt, now }),
  z.strictObject({ action: z.literal('retry'), ...receiptKey, dispatchId: dispatchIdSchema, attempt, now }),
  z.strictObject({ action: z.literal('next'), ...lease }),
  z.strictObject({ action: z.literal('offer'), ...lease, ...workKey.shape }),
  z.strictObject({ action: z.literal('offered'), ...lease, ...workKey.shape }),
  z.strictObject({ action: z.literal('started'), ...lease, ...workKey.shape }),
  z.strictObject({ action: z.literal('result'), ...lease, ...resultInput.shape }),
  z.strictObject({ action: z.literal('decline'), ...lease, ...resultInput.shape }),
]);
export type BridgeCommand = z.infer<typeof bridgeCommandSchema>;
export type BridgeAction<A extends BridgeCommand['action']> = Extract<BridgeCommand, { action: A }>;

const liveInstallation = z.strictObject({
  ...bridgePeerSchema.shape, lastSeen: now, leaseExpires: now, deviceLabel: deviceLabelSchema,
  targets: z.array(advertisementSchema),
});
export type LiveInstallation = z.infer<typeof liveInstallation>;
const fencedReceiptSchema = z.union([receiptStatusSchema, z.literal('fenced')]).nullable();
export const bridgeResults = {
  recover: z.null(), register: z.union([leaseSchema, z.literal('limit')]).nullable(), check: leaseSchema.nullable(),
  disconnect: z.null(), heartbeat: leaseSchema.nullable(), presence: z.array(liveInstallation),
  selection: selectionSchema.nullable(), select: z.boolean(),
  receipt: receiptStatusSchema.nullable(), canvasTaskReceipt: fencedReceiptSchema, statuses: z.array(receiptStatusSchema),
  prepare: z.union([fencedReceiptSchema, z.literal('reply-reserved')]),
  retry: z.union([receiptStatusSchema, z.literal('reply-reserved')]).nullable(), next: storedReceiptSchema.nullable(),
  offer: z.boolean(), offered: storedReceiptSchema.nullable(), started: z.boolean(), result: z.boolean(), decline: z.boolean(),
} satisfies Record<BridgeCommand['action'], z.ZodType>;
