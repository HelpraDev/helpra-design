import { z } from 'zod';
import { clientIdSchema, connectedDeviceSchema, consentSchema, deviceLabelSchema, issuedPatSchema, oauthTokensSchema,
  opaqueValue, patLabelSchema, patLifetimeSchema, personalTokenSchema, resourceSchema, resourceSet, scopeSet,
  userCodeSchema, versionSchema } from '../../../contracts/external-credentials.js';

export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const identity = { ownerId: z.uuid(), epoch: z.number().int().positive() };
const identitySchema = z.strictObject(identity);
const timed = { issuer: z.url(), now: z.number().int().nonnegative() };
const grantRequest = { clientId: clientIdSchema, label: deviceLabelSchema, scopes: scopeSet, resources: resourceSet };
const browser = { ...identity, sessionDigest: digestSchema };
const exchange = { digest: digestSchema, clientId: clientIdSchema, resource: resourceSchema };
const target = { id: z.uuid(), version: versionSchema };

export const oauthCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('prepareBrowser'), ...timed, ...browser, ...grantRequest,
    redirectUri: z.string(), challenge: opaqueValue, state: opaqueValue }),
  z.strictObject({ action: z.literal('prepareDevice'), ...timed, ...browser, userCode: userCodeSchema }),
  z.strictObject({ action: z.literal('decide'), ...timed, ...browser, id: z.uuid(), nonce: opaqueValue,
    kind: z.enum(['browser', 'device']), allow: z.boolean() }),
  z.strictObject({ action: z.literal('startDevice'), ...timed, ...grantRequest, network: digestSchema.optional() }),
  z.strictObject({ action: z.literal('redeemCode'), ...timed, ...exchange, redirectUri: z.string(), challenge: opaqueValue }),
  z.strictObject({ action: z.literal('pollDevice'), ...timed, ...exchange }),
  z.strictObject({ action: z.literal('refresh'), ...timed, ...exchange }),
  z.strictObject({ action: z.literal('revoke'), ...timed, digest: digestSchema, clientId: clientIdSchema }),
  z.strictObject({ action: z.literal('authenticate'), ...timed, digest: digestSchema, resource: resourceSchema,
    touch: z.boolean() }),
  z.strictObject({ action: z.literal('listPat'), ...timed, ...identity }),
  z.strictObject({ action: z.literal('listDevices'), ...timed, ...identity }),
  z.strictObject({ action: z.literal('createPat'), ...timed, ...identity, label: patLabelSchema,
    days: patLifetimeSchema, scopes: scopeSet, creationKey: digestSchema }),
  z.strictObject({ action: z.literal('revokePat'), ...timed, ...identity, ...target }),
  z.strictObject({ action: z.literal('revokeDevice'), ...timed, ...identity, ...target }),
]);
export type OAuthCommand = z.infer<typeof oauthCommandSchema>;
export type OAuthAction<Action extends OAuthCommand['action']> = Extract<OAuthCommand, { action: Action }>;

export const exchangeError = z.enum(['invalid_grant', 'invalid_target', 'authorization_pending', 'slow_down', 'access_denied', 'expired_token']);
const exchangeResult = z.union([oauthTokensSchema, z.strictObject({ error: exchangeError, revoked: z.literal(true).optional() })]);
const rateLimitSchema = z.strictObject({ retryAfter: z.number().int().positive() });
const revokeResult = z.enum(['revoked', 'already_revoked', 'missing', 'conflict']);
export const oauthResults = {
  prepareBrowser: consentSchema.nullable(),
  prepareDevice: z.union([consentSchema, rateLimitSchema]).nullable(),
  decide: z.strictObject({ redirectTo: z.string().optional() }).nullable(),
  startDevice: z.union([z.strictObject({ device_code: opaqueValue, user_code: userCodeSchema }), rateLimitSchema]),
  redeemCode: exchangeResult,
  pollDevice: exchangeResult,
  refresh: exchangeResult,
  revoke: z.boolean(),
  authenticate: identitySchema.extend({ scopes: scopeSet, credentialRef: z.uuid(), expiresAt: z.number().int().nonnegative() }).nullable(),
  listPat: z.array(personalTokenSchema),
  listDevices: z.array(connectedDeviceSchema),
  createPat: z.union([issuedPatSchema, z.enum(['conflict', 'limit'])]).nullable(),
  revokePat: revokeResult,
  revokeDevice: revokeResult,
} satisfies Record<OAuthCommand['action'], z.ZodType>;
