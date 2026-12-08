import { z } from 'zod';
import { agentTargetSchema } from './agent-providers.js';
import { deviceLabelSchema, opaqueValue } from './external-credentials.js';

export const bridgePath = '/api/bridge';
export const bridgeHeartbeatMs = 15_000;
export const bridgeLeaseMs = 45_000;
export const bridgeIdSchema = z.uuid();
export const bridgeGenerationSchema = z.number().int().positive();
export const bridgeHashSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const bridgeProviderSchema = z.enum(['orca', 't3code']);
export const bridgeScopes = ['read', 'review'] as const;
export const bridgeSessionHeaders = {
  id: 'x-helpra-bridge-session', generation: 'x-helpra-bridge-generation', proof: 'x-helpra-bridge-proof',
} as const;

export const bridgePresenceSchema = z.strictObject({
  origin: z.url(), connected: z.boolean(),
  reason: z.enum(['offline', 'no-ide', 'ready']),
  devices: z.array(z.strictObject({
    installId: bridgeIdSchema, deviceLabel: deviceLabelSchema, lastSeenAt: z.iso.datetime(), providers: z.array(bridgeProviderSchema),
  })),
  targets: z.array(agentTargetSchema),
});
export type BridgePresence = z.infer<typeof bridgePresenceSchema>;

const proofFields = {
  origin: z.url(), instanceId: bridgeIdSchema, ownerId: bridgeIdSchema, credentialRef: bridgeIdSchema, installId: bridgeIdSchema,
};
export const bridgeChallengeSchema = z.strictObject({ ...proofFields, nonce: opaqueValue });
export type BridgeChallenge = z.infer<typeof bridgeChallengeSchema>;
export const bridgeSignatureSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/u);
export const bridgePublicKeySchema = z.string().regex(/^MCowBQYDK2VwAyEA[A-Za-z0-9_-]{43}$/u);
export function bridgeProof(challenge: BridgeChallenge, session?: { sessionId: string; generation: number }): string {
  const { origin, instanceId, ownerId, credentialRef, installId, nonce } = challenge;
  return JSON.stringify(['helpra-design bridge v1', session ? 'stream' : 'register', origin, instanceId,
    ownerId, credentialRef, installId, nonce, session?.sessionId, session?.generation]);
}
