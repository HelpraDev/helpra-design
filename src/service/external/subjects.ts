import type { IncomingMessage } from 'node:http';
import { DesignError } from '../../contracts/design-error.js';
import type { ExternalUser } from '../../contracts/external-auth.js';
import type { ProjectPermission } from '../../contracts/external-access.js';
import { accessTokenSchema, credentialScopes, patSecretSchema, type CredentialScope } from '../../contracts/external-credentials.js';
import { bridgeScopes } from '../../contracts/bridge.js';
import { uiSessionHeader, uiSessionIdSchema } from '../../contracts/ui-session.js';
import { assertCsrf } from './csrf.js';
import type { CredentialRef } from './project-protocol.js';
import { assertAuthRequest, header } from './request.js';
import { requestCookies, secretDigest } from './sessions.js';
import type { ExternalStore } from './store.js';

export type Scope = CredentialScope;
export type Channel = 'http' | 'mcp';
export interface Subject extends CredentialRef {
  name: string;
  globalRole: ExternalUser['globalRole'];
  kind: 'human' | 'agent';
  channel: Channel;
  scopes: readonly Scope[];
  audience: Channel;
  tabKey: string;
  defaultRole?: { roleId: string; permissions: readonly ProjectPermission[] } | null;
}

interface BearerClaim {
  userId: string;
  authEpoch: number;
  audience: Channel;
  scopes: readonly Scope[];
}

/** Credential verification port for W6. The issuer owns token expiry, revocation and audience. */
export type BearerIssuer = (digest: string, audience: Channel) => Promise<BearerClaim | null>;

const invalidCredential = () => new DesignError('unauthorized', 'An active external credential is required.');

function subject(user: ExternalUser, credential: CredentialRef, channel: Channel, scopes: readonly Scope[], tabKey: string,
  defaultRole: Subject['defaultRole']): Subject {
  return { ...credential, name: user.name, globalRole: user.globalRole, kind: credential.credentialKind === 'browser' ? 'human' : 'agent',
    channel, scopes, audience: channel, tabKey, defaultRole };
}

export class ExternalSubjects {
  constructor(private readonly store: ExternalStore, private readonly controlOrigin: string, private readonly issuer?: BearerIssuer) {}

  async authenticate(request: IncomingMessage, channel: Channel): Promise<Subject> {
    const authorization = header(request, 'authorization');
    if (authorization !== undefined || channel === 'mcp') {
      if (header(request, 'cookie') !== undefined) throw invalidCredential();
      const bearer = /^Bearer ([A-Za-z0-9_-]{43,256})$/i.exec(authorization ?? '')?.[1];
      const origin = header(request, 'origin');
      if (origin !== undefined && origin !== this.controlOrigin) throw new DesignError('forbidden', 'Unexpected request origin.');
      if (!bearer || !this.issuer && !accessTokenSchema.safeParse(bearer).success && !patSecretSchema.safeParse(bearer).success) {
        throw invalidCredential();
      }
      const credentialId = secretDigest(bearer);
      const claim = await this.verifyBearer(credentialId, channel, true);
      if (!claim || claim.audience !== channel) throw invalidCredential();
      return this.bearerSubject({ ...claim, credentialKind: 'bearer', credentialId }, channel, claim.scopes, 'default');
    }
    const mutation = request.method !== 'GET' && request.method !== 'HEAD';
    assertAuthRequest(request, this.controlOrigin, mutation);
    const session = requestCookies(request).session;
    if (!session) throw invalidCredential();
    const credentialId = secretDigest(session);
    const active = await this.store.access({ action: 'readBrowserPrincipal', digest: credentialId, now: Date.now() });
    if (!active) throw invalidCredential();
    if (mutation || header(request, 'x-csrf-token') !== undefined) assertCsrf(request, active.csrfToken);
    const tab = uiSessionIdSchema.safeParse(header(request, uiSessionHeader));
    return subject(active.user, { userId: active.user.id, credentialId, credentialKind: 'browser', authEpoch: active.epoch },
      channel, credentialScopes, tab.data ?? 'default', active.defaultRole);
  }

  async refresh(credential: CredentialRef, channel: Channel, tabKey = 'default'): Promise<Subject> {
    if (credential.credentialKind === 'browser') {
      const active = await this.store.access({ action: 'readBrowserPrincipal', digest: credential.credentialId, now: Date.now() });
      if (!active || active.user.id !== credential.userId || active.epoch !== credential.authEpoch) throw invalidCredential();
      return subject(active.user, credential, channel, credentialScopes, tabKey, active.defaultRole);
    }
    const claim = await this.verifyBearer(credential.credentialId, channel, false);
    if (!claim || claim.audience !== channel || claim.userId !== credential.userId || claim.authEpoch !== credential.authEpoch) throw invalidCredential();
    return this.bearerSubject(credential, channel, claim.scopes, tabKey);
  }

  async authenticateBridge(request: IncomingMessage) {
    const origin = header(request, 'origin');
    if (origin !== undefined && origin !== this.controlOrigin) throw new DesignError('forbidden', 'Unexpected request origin.');
    if (header(request, 'cookie') !== undefined) throw invalidCredential();
    const bearer = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(header(request, 'authorization') ?? '')?.[1];
    if (!accessTokenSchema.safeParse(bearer).success && !patSecretSchema.safeParse(bearer).success || !bearer) throw invalidCredential();
    return this.bridgePrincipal(secretDigest(bearer), true);
  }

  async bridgePrincipal(credentialDigest: string, touch = false) {
    const origin = this.controlOrigin;
    const claim = await this.store.oauth({ action: 'authenticate', issuer: origin, digest: credentialDigest,
      resource: 'bridge', touch, now: Date.now() });
    if (!claim) throw invalidCredential();
    if (!bridgeScopes.every(scope => claim.scopes.includes(scope))) throw new DesignError('forbidden', 'The bridge requires read and review access.');
    const { ownerId, credentialRef, expiresAt } = claim;
    return { ownerId, credentialRef, expiresAt, credentialDigest, origin,
      subject: await this.bearerSubject({ userId: ownerId, credentialId: credentialDigest, credentialKind: 'bearer', authEpoch: claim.epoch },
        'http', claim.scopes, 'default') };
  }

  private async verifyBearer(digest: string, channel: Channel, touch: boolean): Promise<BearerClaim | null> {
    const claim = await this.store.oauth({ action: 'authenticate', issuer: this.controlOrigin,
      digest, resource: channel === 'http' ? 'api' : 'mcp', touch, now: Date.now() });
    if (claim) return { userId: claim.ownerId, authEpoch: claim.epoch, scopes: claim.scopes, audience: channel };
    return await this.issuer?.(digest, channel) ?? null;
  }

  private async bearerSubject(credential: CredentialRef, channel: Channel, scopes: readonly Scope[], tabKey: string): Promise<Subject> {
    const active = await this.store.access({ action: 'readUser', userId: credential.userId });
    if (!active || active.epoch !== credential.authEpoch) throw invalidCredential();
    return subject(active.user, credential, channel, scopes, tabKey, active.defaultRole);
  }
}
