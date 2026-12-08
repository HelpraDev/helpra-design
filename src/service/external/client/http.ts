import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { cliClientId, oauthPaths, oauthTokensSchema, resourcePaths, type OAuthResource } from '../../../contracts/external-credentials.js';
import { exchangeError } from '../oauth/protocol.js';

export class NativeOAuthError extends Error {
  constructor(readonly code: string) { super(code); }
}

export async function externalFetch(issuer: string, route: string, init: RequestInit, signal?: AbortSignal, timeout = 12_000) {
  const bound = AbortSignal.timeout(timeout);
  try {
    return await fetch(issuer + route, { ...init, credentials: 'omit', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, bound]) : bound });
  } catch {
    if (signal?.aborted) throw new DesignError('sign_in_cancelled', 'Sign-in was cancelled.');
    throw new DesignError('service_unavailable', 'Could not reach the selected Helpra Design server.');
  }
}

const errors = z.object({ error: z.union([exchangeError, z.enum(['invalid_request', 'invalid_client', 'invalid_scope'])]) });
export async function oauthForm(issuer: string, route: string, body: URLSearchParams, signal?: AbortSignal): Promise<unknown> {
  body.set('client_id', cliClientId);
  const response = await externalFetch(issuer, route, { method: 'POST', body }, signal);
  if (response.ok && route === oauthPaths.revoke) return;
  const result: unknown = await response.json().catch(() => undefined);
  if (response.ok) return result;
  const error = errors.safeParse(result);
  if (error.success) throw new NativeOAuthError(error.data.error);
  throw new DesignError('service_unavailable', 'The Helpra Design authorization server could not complete the request.');
}

export async function exchange(issuer: string, resource: OAuthResource, parameters: Record<string, string>, signal?: AbortSignal) {
  const target = issuer + resourcePaths[resource];
  const form = new URLSearchParams({ ...parameters, resource: target });
  const result = oauthTokensSchema.safeParse(await oauthForm(issuer, oauthPaths.token, form, signal));
  if (!result.success || result.data.resource !== target) {
    throw new DesignError('service_unavailable', 'The authorization server returned an invalid token response.');
  }
  return result.data;
}
