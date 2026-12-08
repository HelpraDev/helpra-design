import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { credentialScopes, oauthPaths, opaqueValue, patLabelSchema, patLifetimeSchema, scopeSet,
  userCodeSchema } from '../../../contracts/external-credentials.js';
import { sendJson } from '../../http-json.js';
import type { AccountHttpContext } from '../account-http-context.js';
import { accountInput, expectNoQuery, sendAccount, unavailableAccount, versionHeader } from '../account-http-input.js';
import { forbidden } from '../policy.js';
import { header } from '../request.js';
import { secretDigest } from '../sessions.js';
import { OAuthInputError, browserAuthorization } from './input.js';

const userCodeInput = z.string().trim().toUpperCase().transform(value => value.replace(/[ -]/gu, ''))
  .transform(value => value.slice(0, 4) + '-' + value.slice(4)).pipe(userCodeSchema);
const consentStart = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('browser'), query: z.string().max(4096).startsWith('?') }),
  z.strictObject({ kind: z.literal('device'), userCode: userCodeInput }),
]);
const consentDecision = z.strictObject({ kind: z.enum(['browser', 'device']), id: z.uuid(), nonce: opaqueValue, allow: z.boolean() });
const createToken = z.strictObject({
  label: patLabelSchema, days: patLifetimeSchema, password: z.string().max(1024), scopes: scopeSet.default([...credentialScopes]),
});
const invalidConsent = () => new DesignError('invalid_oauth_request', 'This sign-in request is unavailable. Start again from the terminal.');

export function isPersonalCredentialRoute(path: string): boolean {
  return [oauthPaths.consent, oauthPaths.tokens, oauthPaths.devices].some(base => path === base || path.startsWith(base + '/')) ||
    path === oauthPaths.identity;
}

export class BrowserCredentialHttp {
  constructor(private readonly context: AccountHttpContext, private readonly credentialChanged: () => Promise<void>) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    expectNoQuery(url);
    const { context } = this;
    if (url.pathname === oauthPaths.identity && request.method === 'GET') {
      const subject = await context.subjects.authenticate(request, 'http');
      if (subject.credentialKind !== 'bearer') throw new DesignError('unauthorized', 'A personal access token is required.');
      if (!subject.scopes.includes('read')) throw forbidden();
      const profile = await context.store.account({ action: 'readProfile', userId: subject.userId, epoch: subject.authEpoch, mailEnabled: false });
      await context.requireCurrent(subject);
      if (!profile) throw unavailableAccount();
      const { id, name, email, globalRole, defaultRole } = profile;
      return sendAccount(response, { id, name, email, globalRole, defaultRole });
    }
    const subject = await context.human(request);
    const auth = { issuer: context.origin, ownerId: subject.userId, epoch: subject.authEpoch };
    if (url.pathname.startsWith(oauthPaths.consent + '/')) {
      if (request.method !== 'POST') throw unavailableAccount();
      const identity = { ...auth, sessionDigest: subject.credentialId };
      if (url.pathname === oauthPaths.consent + '/prepare') {
        const input = await accountInput(request, consentStart);
        const result = await context.write(subject, () => this.prepare(input, identity));
        if (!result) throw invalidConsent();
        if ('retryAfter' in result) {
          response.setHeader('Retry-After', result.retryAfter);
          return sendJson(response, 429, { ok: false, error: { code: 'auth_rate_limited', message: 'Try again later.' } });
        }
        return sendAccount(response, result);
      }
      if (url.pathname === oauthPaths.consent + '/decision') {
        const input = await accountInput(request, consentDecision);
        const result = await context.write(subject, () => context.store.oauth({ ...identity, ...input, action: 'decide', now: Date.now() }));
        if (!result) throw invalidConsent();
        return sendAccount(response, result);
      }
      throw unavailableAccount();
    }
    const isPat = url.pathname === oauthPaths.tokens || url.pathname.startsWith(oauthPaths.tokens + '/');
    const base = isPat ? oauthPaths.tokens : oauthPaths.devices;
    if (url.pathname === base && request.method === 'GET') {
      const items = await context.store.oauth({ ...auth, action: isPat ? 'listPat' : 'listDevices', now: Date.now() });
      await context.requireCurrent(subject);
      return sendAccount(response, items);
    }
    if (url.pathname === oauthPaths.tokens && request.method === 'POST') {
      const idempotencyKey = header(request, 'idempotency-key');
      if (!idempotencyKey || !/^[A-Za-z0-9_-]{16,128}$/u.test(idempotencyKey)) {
        throw new DesignError('invalid_input', 'A valid Idempotency-Key is required.');
      }
      const { password, ...input } = await accountInput(request, createToken);
      return context.reauthenticate(response, subject, password, async () => {
        const result = await context.write(subject, () => context.store.oauth({ ...auth, ...input,
          action: 'createPat', creationKey: secretDigest(idempotencyKey), now: Date.now() }));
        if (!result) throw unavailableAccount();
        if (result === 'conflict') throw new DesignError('credential_conflict', 'A token was already issued for this request.');
        if (result === 'limit') throw new DesignError('resource_limit', 'The account has too many active tokens.');
        sendAccount(response, result, 201);
      });
    }
    const id = z.uuid().safeParse(url.pathname.startsWith(base + '/') ? url.pathname.slice(base.length + 1) : '');
    if (request.method !== 'DELETE' || !id.success) throw unavailableAccount();
    const version = versionHeader(request);
    const result = await context.write(subject, () => context.store.oauth({ ...auth, id: id.data, version,
      action: isPat ? 'revokePat' : 'revokeDevice', now: Date.now() }));
    if (result === 'missing') throw unavailableAccount();
    if (result === 'conflict') throw new DesignError('credential_conflict', 'The credential has changed.');
    if (result === 'revoked') await this.credentialChanged();
    sendAccount(response, { revoked: true });
  }

  private prepare(input: z.infer<typeof consentStart>, identity: { issuer: string; ownerId: string; epoch: number; sessionDigest: string }) {
    const now = Date.now();
    if (input.kind === 'device') {
      return this.context.store.oauth({ ...identity, action: 'prepareDevice', now, userCode: input.userCode });
    }
    try {
      return this.context.store.oauth({ ...identity, ...browserAuthorization(input.query, identity.issuer), action: 'prepareBrowser', now });
    } catch (error) {
      if (error instanceof OAuthInputError) throw invalidConsent();
      throw error;
    }
  }
}
