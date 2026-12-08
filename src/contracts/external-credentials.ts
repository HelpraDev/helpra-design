import { z } from 'zod';
import { externalUserSchema } from './external-auth.js';
import { projectPermissionsSchema } from './external-access.js';

export const cliClientId = 'helpra-design-cli';
export const deviceGrantType = 'urn:ietf:params:oauth:grant-type:device_code';
export const oauthPaths = {
  authorize: '/oauth/authorize',
  callback: '/oauth/callback',
  device: '/device',
  deviceAuthorization: '/oauth/device_authorization',
  token: '/oauth/token',
  revoke: '/oauth/revoke',
  metadata: '/.well-known/oauth-authorization-server',
  resourceMetadata: '/.well-known/oauth-protected-resource/mcp',
  consent: '/api/external/oauth/consent',
  identity: '/api/external/identity',
  tokens: '/api/external/me/tokens',
  devices: '/api/external/me/devices',
} as const;
export const resourcePaths = { mcp: '/mcp', api: '/api', bridge: '/api/bridge' } as const;
export const resourceSchema = z.enum(['mcp', 'api', 'bridge']);
export type OAuthResource = z.infer<typeof resourceSchema>;
export const resourceSet = z.array(resourceSchema).min(1).max(3)
  .refine(items => new Set(items).size === items.length);
export const scopeSchema = z.enum(['read', 'edit', 'review', 'export', 'admin']);
export type CredentialScope = z.infer<typeof scopeSchema>;
export const credentialScopes = scopeSchema.options;
export const scopeSet = z.array(scopeSchema).min(1).max(5).refine(items => new Set(items).size === items.length);

const base64url = '[A-Za-z0-9_-]{43}';
export const opaqueValue = z.string().regex(new RegExp('^' + base64url + '$'));
export const accessTokenSchema = z.string().regex(new RegExp('^hda_' + base64url + '$'));
export const refreshTokenSchema = z.string().regex(new RegExp('^hdr_' + base64url + '$'));
export const patSecretSchema = z.string().regex(new RegExp('^hdp_' + base64url + '$'));
export const pkceVerifierSchema = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/u);
export const userCodeSchema = z.string().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u);
export const deviceLabelSchema = z.string().trim().min(1).max(80).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u);
export const patLabelSchema = deviceLabelSchema.max(32);
export const patLifetimeSchema = z.union([z.literal(7), z.literal(30), z.literal(90)]);
export const clientIdSchema = z.literal(cliClientId);
export const versionSchema = z.number().int().positive();

export const personalIdentitySchema = externalUserSchema.extend({ email: z.string(), defaultRole: z.string().nullable() });
export const consentSchema = z.strictObject({
  kind: z.enum(['browser', 'device']), id: z.uuid(), nonce: opaqueValue, deviceLabel: deviceLabelSchema,
  user: personalIdentitySchema, scopes: scopeSet, resources: resourceSet, compareCode: userCodeSchema.optional(),
  permissions: projectPermissionsSchema,
  role: z.strictObject({ id: z.string(), name: z.string() }).nullable(),
  multipleRoles: z.boolean(),
});
const credentialRow = z.strictObject({
  id: z.uuid(), label: deviceLabelSchema, createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(), version: versionSchema,
});
export const personalTokenSchema = credentialRow.extend({ displayPrefix: z.string().regex(/^hdp_[A-Za-z0-9_-]{8}$/u) });
export const connectedDeviceSchema = credentialRow.extend({ clientId: clientIdSchema, flow: z.enum(['browser', 'device']) });
export const issuedPatSchema = z.strictObject({ token: personalTokenSchema, secret: patSecretSchema });
export const oauthTokensSchema = z.strictObject({
  access_token: accessTokenSchema, refresh_token: refreshTokenSchema, token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(900), scope: z.string(),
  resource: z.url(),
});
export const deviceAuthorizationSchema = z.strictObject({
  device_code: opaqueValue, user_code: userCodeSchema, verification_uri: z.url(),
  expires_in: z.number().int().positive().max(600), interval: z.number().int().min(5).max(60),
});
