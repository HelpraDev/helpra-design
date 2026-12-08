import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { accessTokenSchema, cliClientId, clientIdSchema, deviceGrantType, deviceLabelSchema, opaqueValue, patSecretSchema,
  pkceVerifierSchema, refreshTokenSchema, resourcePaths, scopeSet, type OAuthResource } from '../../../contracts/external-credentials.js';
import { header, readRequestText } from '../request.js';

export class OAuthInputError extends Error {
  constructor(readonly code: 'invalid_request' | 'invalid_client' | 'invalid_target' | 'invalid_scope') { super(code); }
}

function requireInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const input = schema.safeParse(value);
  if (!input.success) throw new OAuthInputError('invalid_request');
  return input.data;
}

const loopback = /^(?:http:\/\/127\.0\.0\.1|http:\/\/\[::1\]):([1-9][0-9]{0,4})\/oauth\/callback$/u;
export function isLoopbackRedirect(value: string): boolean {
  const port = loopback.exec(value)?.[1];
  return port !== undefined && Number(port) <= 65535;
}

function params(text: string): Record<string, string | string[]> {
  // URLSearchParams accepts malformed percent escapes and replacement characters, which are ambiguous in credentials.
  for (const pair of text.split('&')) {
    try { decodeURIComponent(pair.replaceAll('+', ' ')); }
    catch { throw new OAuthInputError('invalid_request'); }
  }
  const entries = new URLSearchParams(text);
  const result = new Map<string, string | string[]>();
  for (const [name, value] of entries) {
    if (name === 'resource') {
      const existing = result.get(name);
      if (Array.isArray(existing)) existing.push(value);
      else result.set(name, [value]);
    }
    else {
      if (result.has(name)) throw new OAuthInputError('invalid_request');
      result.set(name, value);
    }
  }
  return Object.fromEntries(result);
}

const resourceEntries: readonly [OAuthResource, string][] = Object.entries(resourcePaths)
  .map(([name, route]) => [name as OAuthResource, route]);

function resourceValues(values: string[], issuer: string): OAuthResource[] {
  const result = values.map(value => resourceEntries.find(([, route]) => issuer + route === value)?.[0]);
  if (result.some(value => value === undefined) || new Set(result).size !== result.length) throw new OAuthInputError('invalid_target');
  return result.filter((value): value is OAuthResource => value !== undefined);
}

const client = z.string().max(128);
const resource = z.array(z.string().max(512)).min(1).max(3);
const grantRequest = {
  client_id: client, resource, scope: z.string().max(80).default('read'),
  device_name: deviceLabelSchema.default('helpra-design CLI'),
};
const browserInput = z.strictObject({ ...grantRequest, response_type: z.literal('code'), redirect_uri: z.string().refine(isLoopbackRedirect),
  code_challenge: opaqueValue, code_challenge_method: z.literal('S256'), state: opaqueValue });
const deviceInput = z.strictObject(grantRequest);

function grantValues(input: z.infer<typeof deviceInput>, issuer: string) {
  assertClient(input.client_id);
  const scopes = scopeSet.safeParse(input.scope.split(' '));
  if (!scopes.success) throw new OAuthInputError('invalid_scope');
  return { clientId: cliClientId, scopes: scopes.data.sort(), resources: resourceValues(input.resource, issuer).sort(), label: input.device_name } as const;
}

export function browserAuthorization(search: string, issuer: string) {
  const input = requireInput(browserInput, params(search));
  return { ...grantValues(input, issuer), redirectUri: input.redirect_uri, challenge: input.code_challenge, state: input.state };
}

export function deviceAuthorization(form: Record<string, string | string[]>, issuer: string) {
  return grantValues(requireInput(deviceInput, form), issuer);
}

function assertClient(value: string): void {
  if (!clientIdSchema.safeParse(value).success) throw new OAuthInputError('invalid_client');
}

const exchangeInput = z.discriminatedUnion('grant_type', [
  z.strictObject({ grant_type: z.literal('authorization_code'), client_id: client, resource: resource.length(1),
    redirect_uri: z.string().refine(isLoopbackRedirect), code: opaqueValue, code_verifier: pkceVerifierSchema }),
  z.strictObject({ grant_type: z.literal('refresh_token'), client_id: client, resource: resource.length(1), refresh_token: refreshTokenSchema }),
  z.strictObject({ grant_type: z.literal(deviceGrantType), client_id: client, resource: resource.length(1), device_code: opaqueValue }),
]);
const revokeInput = z.strictObject({ client_id: client, token: z.union([refreshTokenSchema, accessTokenSchema, patSecretSchema]),
  token_type_hint: z.string().max(32).optional() });

export function tokenExchange(form: Record<string, string | string[]>, issuer: string) {
  const input = requireInput(exchangeInput, form);
  assertClient(input.client_id);
  const [target] = resourceValues(input.resource, issuer);
  if (!target) throw new OAuthInputError('invalid_target');
  return { input, clientId: cliClientId, resource: target } as const;
}

export function nativeRevocation(form: Record<string, string | string[]>) {
  const input = requireInput(revokeInput, form);
  assertClient(input.client_id);
  return { clientId: cliClientId, token: input.token } as const;
}

export function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export async function readOAuthForm(request: IncomingMessage, issuer: string) {
  const origin = header(request, 'origin');
  if (header(request, 'authorization') !== undefined || header(request, 'cookie') !== undefined ||
      origin !== undefined && origin !== issuer || header(request, 'content-encoding') !== undefined ||
      !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(header(request, 'content-type') ?? '')) {
    throw new OAuthInputError('invalid_request');
  }
  return params(await readRequestText(request, 4096));
}

export function rejectUrlCredential(url: URL): boolean {
  const names = ['access_token', 'token', 'authorization', 'bearer', 'refresh_token', 'id_token'];
  return [...url.searchParams.keys()].some(name => names.includes(name.toLowerCase()));
}
