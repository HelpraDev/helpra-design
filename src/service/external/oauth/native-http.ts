import type { IncomingMessage, ServerResponse } from 'node:http';
import { oauthPaths } from '../../../contracts/external-credentials.js';
import { DesignError } from '../../../contracts/design-error.js';
import type { ExternalTransportConfiguration } from '../../../contracts/external.js';
import { sendJson } from '../../http-json.js';
import { clientNetworkKey, secretDigest } from '../sessions.js';
import type { ExternalStore } from '../store.js';
import type { WriteFence } from '../write-fence.js';
import { devicePollSeconds } from './device.js';
import { consentLifetime } from './grants.js';
import { OAuthInputError, deviceAuthorization, nativeRevocation, readOAuthForm, s256, tokenExchange } from './input.js';
import { authorizationMetadata, protectedResourceMetadata } from './metadata.js';

const metadataPaths = new Set<string>([oauthPaths.metadata, oauthPaths.resourceMetadata]);
const nativePaths = new Set<string>([oauthPaths.deviceAuthorization, oauthPaths.token, oauthPaths.revoke]);
export const isNativeOAuthRoute = (path: string) => metadataPaths.has(path) || nativePaths.has(path);

export class NativeOAuthHttp {
  constructor(private readonly store: ExternalStore, private readonly writes: WriteFence, private readonly issuer: string,
    private readonly config: ExternalTransportConfiguration, private readonly credentialChanged: () => Promise<void>) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const metadata = metadataPaths.has(url.pathname);
    const method = metadata ? 'GET' : 'POST';
    if (request.method !== method) {
      response.setHeader('Allow', method);
      return sendJson(response, 405, { error: 'invalid_request' });
    }
    const issuer = this.issuer;
    try {
      if (url.search) throw new OAuthInputError('invalid_request');
      if (metadata) return sendJson(response, 200,
        url.pathname === oauthPaths.metadata ? authorizationMetadata(issuer) : protectedResourceMetadata(issuer));
      const form = await readOAuthForm(request, issuer);
      if (url.pathname === oauthPaths.deviceAuthorization) {
        const grant = deviceAuthorization(form, issuer);
        const result = await this.store.oauth({ action: 'startDevice', ...grant, issuer,
          now: Date.now(), network: clientNetworkKey(request, this.config) });
        if ('retryAfter' in result) {
          response.setHeader('Retry-After', result.retryAfter);
          return sendJson(response, 429, { error: 'slow_down' });
        }
        return sendJson(response, 200, { ...result, verification_uri: issuer + oauthPaths.device,
          expires_in: consentLifetime / 1000, interval: devicePollSeconds });
      }
      if (url.pathname === oauthPaths.revoke) {
        const { token, clientId } = nativeRevocation(form);
        const changed = await this.writes.run(() =>
          this.store.oauth({ action: 'revoke', digest: secretDigest(token), clientId, issuer, now: Date.now() }));
        if (changed) await this.credentialChanged();
        response.writeHead(200, { 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      return await this.exchange(response, form);
    } catch (error) {
      if (error instanceof OAuthInputError) return sendJson(response, 400, { error: error.code });
      if (error instanceof DesignError && (error.code === 'invalid_input' || error.code === 'forbidden')) {
        return sendJson(response, 400, { error: 'invalid_request' });
      }
      throw error;
    }
  }

  private async exchange(response: ServerResponse, form: Record<string, string | string[]>) {
    const { input, clientId, resource } = tokenExchange(form, this.issuer);
    const request = { clientId, resource, issuer: this.issuer };
    const result = await this.writes.run(() => {
      const now = Date.now();
      switch (input.grant_type) {
        case 'authorization_code': return this.store.oauth({ ...request, now, action: 'redeemCode', digest: secretDigest(input.code),
          challenge: s256(input.code_verifier), redirectUri: input.redirect_uri });
        case 'refresh_token': return this.store.oauth({ ...request, now, action: 'refresh', digest: secretDigest(input.refresh_token) });
        default: return this.store.oauth({ ...request, now, action: 'pollDevice', digest: secretDigest(input.device_code) });
      }
    });
    if ('error' in result) {
      if (result.revoked) await this.credentialChanged();
      return sendJson(response, 400, { error: result.error });
    }
    sendJson(response, 200, result);
  }
}
