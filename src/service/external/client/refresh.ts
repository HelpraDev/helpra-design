import type { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { oauthPaths, type oauthTokensSchema, type OAuthResource } from '../../../contracts/external-credentials.js';
import { missingCredential, withCredentials, type CliOAuthCredential } from './credentials.js';
import { exchange, NativeOAuthError, oauthForm } from './http.js';

export function saveAccess(issuer: string, resource: OAuthResource, tokens: z.infer<typeof oauthTokensSchema>,
  existing?: CliOAuthCredential): CliOAuthCredential {
  return { kind: 'oauth', issuer, refreshToken: tokens.refresh_token, access: { ...existing?.access,
    [resource]: { token: tokens.access_token, expiresAt: Date.now() + tokens.expires_in * 1000 } } };
}

export function externalAccess(issuer: string, resource: OAuthResource): Promise<string> {
  return withCredentials(issuer, async store => {
    const credential = await store.read();
    if (!credential || credential.kind === 'reauth') throw missingCredential();
    if (credential.kind === 'pat') return credential.token;
    const existing = credential.access[resource];
    if (existing && existing.expiresAt > Date.now() + 30_000) return existing.token;
    // A crash or an ambiguous network failure after rotation must never replay the previous refresh token.
    await store.save({ kind: 'reauth', issuer });
    try {
      const next = await exchange(issuer, resource, { grant_type: 'refresh_token', refresh_token: credential.refreshToken });
      const saved = saveAccess(issuer, resource, next, credential);
      await store.save(saved);
      return next.access_token;
    } catch (error) {
      if (error instanceof NativeOAuthError && error.code === 'invalid_target') {
        await store.save(credential);
        throw new DesignError('forbidden', 'This login does not include the requested service.');
      }
      throw missingCredential();
    }
  });
}

export async function logoutExternal(issuer: string): Promise<void> {
  await withCredentials(issuer, async store => {
    const credential = await store.read();
    if (credential && credential.kind !== 'reauth') {
      const token = credential.kind === 'pat' ? credential.token : credential.refreshToken;
      await oauthForm(issuer, oauthPaths.revoke, new URLSearchParams({ token }));
    }
    await store.remove();
  });
}
