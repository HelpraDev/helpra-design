import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { clientIdSchema, resourcePaths, resourceSet, scopeSet,
  type CredentialScope, type OAuthResource } from '../../../contracts/external-credentials.js';
import { secretDigest } from '../sessions.js';
import { securityEvent } from '../security-events.js';
import type { OAuthAction } from './protocol.js';

export const consentLifetime = 10 * 60_000;
export const codeLifetime = 90_000;
export const accessLifetime = 15 * 60_000;
const day = 24 * 60 * 60_000;
const refreshIdle = 30 * day;
const grantLifetime = 90 * day;
const touchInterval = 60_000;

export function opaqueSecret(): string { return randomBytes(32).toString('base64url'); }
export const storedScopes = z.string().transform(value => scopeSet.parse(JSON.parse(value)));
export const storedResources = z.string().transform(value => resourceSet.parse(JSON.parse(value)));
export const storedGrantRequest = z.object({
  client_id: clientIdSchema, issuer: z.url(), label: z.string(), scopes: storedScopes, resources: storedResources,
});
type GrantRequest = z.infer<typeof storedGrantRequest>;
type Grant = GrantRequest & { id: string; owner_id: string; epoch: number; expires_at: number };

export function issueGrant(db: DatabaseSync, input: GrantRequest & { owner_id: string; epoch: number },
  resource: OAuthResource, now: number, flow: 'browser' | 'device') {
  const id = randomUUID();
  const expires_at = now + grantLifetime;
  db.prepare(`
    INSERT INTO device_grants (id, owner_id, issuer, client_id, flow, label, scopes, resources, epoch, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, input.owner_id, input.issuer, input.client_id, flow, input.label, JSON.stringify(input.scopes),
    JSON.stringify(input.resources), input.epoch, now, expires_at);
  securityEvent(db, { entity: 'personal_credential', action: 'device_connected', id, actorId: input.owner_id, now });
  return { grantId: id, tokens: issueTokens(db, { ...input, id, expires_at }, id, resource, now) };
}

function issueTokens(db: DatabaseSync, grant: Grant, family: string, resource: OAuthResource, now: number,
  previous?: { id: string; generation: number }) {
  const access_token = 'hda_' + opaqueSecret();
  const refresh_token = 'hdr_' + opaqueSecret();
  const generation = previous ? previous.generation + 1 : 0;
  const accessExpiry = Math.min(grant.expires_at, now + accessLifetime);
  const insert = db.prepare(`
    INSERT INTO oauth_tokens (id, digest, grant_id, kind, audience, family_id, parent_id, generation, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(randomUUID(), secretDigest(access_token), grant.id, 'access', resource, family, previous?.id ?? null, generation, accessExpiry);
  insert.run(randomUUID(), secretDigest(refresh_token), grant.id, 'refresh', null, family, previous?.id ?? null, generation,
    Math.min(grant.expires_at, now + refreshIdle));
  return { access_token, refresh_token, token_type: 'Bearer', expires_in: Math.ceil((accessExpiry - now) / 1000),
    scope: grant.scopes.join(' '), resource: grant.issuer + resourcePaths[resource] };
}

const storedRefresh = storedGrantRequest.extend({
  grantId: z.uuid(), tokenId: z.uuid(), owner_id: z.uuid(), family_id: z.uuid(), epoch: z.number().int(),
  grantExpiry: z.number().int(), tokenExpiry: z.number().int(), consumed_at: z.number().int().nullable(), generation: z.number().int(),
});

export function rotateRefresh(db: DatabaseSync, input: OAuthAction<'refresh'>) {
  const row = db.prepare(`
    SELECT g.*, g.id AS grantId, t.id AS tokenId, g.expires_at AS grantExpiry, t.expires_at AS tokenExpiry,
      t.consumed_at, t.family_id, t.generation
    FROM oauth_tokens t JOIN device_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.owner_id
    WHERE t.digest = ? AND t.kind = 'refresh' AND t.revoked_at IS NULL AND g.issuer = ? AND g.client_id = ?
      AND g.revoked_at IS NULL AND g.expires_at > ? AND u.auth_epoch = g.epoch AND u.state = 'active' AND u.recovery_required = 0
  `).get(input.digest, input.issuer, input.clientId, input.now);
  if (!row) return { error: 'invalid_grant' };
  const refresh = storedRefresh.parse(row);
  if (refresh.consumed_at !== null) {
    // This transaction commits the revocation even though the HTTP exchange returns invalid_grant.
    revokeGrant(db, refresh.grantId, input.now);
    securityEvent(db, { entity: 'personal_credential', action: 'refresh_reused', id: refresh.grantId, actorId: refresh.owner_id, now: input.now });
    return { error: 'invalid_grant', revoked: true };
  }
  if (refresh.tokenExpiry <= input.now) return { error: 'invalid_grant' };
  if (!refresh.resources.includes(input.resource)) return { error: 'invalid_target' };
  db.prepare('UPDATE oauth_tokens SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(input.now, refresh.tokenId);
  touchCredential(db, 'device_grants', refresh.grantId, input.now);
  return issueTokens(db, { ...refresh, id: refresh.grantId, expires_at: refresh.grantExpiry }, refresh.family_id,
    input.resource, input.now, { id: refresh.tokenId, generation: refresh.generation });
}

export function revokeGrant(db: DatabaseSync, id: string, now: number): void {
  db.prepare('UPDATE device_grants SET revoked_at = ?, version = version + 1 WHERE id = ? AND revoked_at IS NULL').run(now, id);
  db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL').run(now, id);
  db.prepare(`
    DELETE FROM resource_grants WHERE owner_id = (SELECT owner_id FROM device_grants WHERE id = ?)
      AND credential_ref IN (SELECT digest FROM oauth_tokens WHERE grant_id = ?)
  `).run(id, id);
}

export function activeCredentialScopes(db: DatabaseSync, { ownerId, issuer, credentialRef, resource, now }: {
  ownerId: string; issuer: string; credentialRef: string; resource: OAuthResource; now: number;
}): CredentialScope[] | null {
  const row = db.prepare(`
    SELECT c.scopes, c.resources FROM (
      SELECT owner_id, issuer, scopes, resources, epoch, expires_at, revoked_at FROM personal_tokens WHERE id = ?
      UNION ALL
      SELECT owner_id, issuer, scopes, resources, epoch, expires_at, revoked_at FROM device_grants WHERE id = ?
    ) c JOIN users u ON u.id = c.owner_id
    WHERE c.owner_id = ? AND c.issuer = ? AND c.revoked_at IS NULL AND c.expires_at > ?
      AND u.auth_epoch = c.epoch AND u.state = 'active' AND u.recovery_required = 0
  `).get(credentialRef, credentialRef, ownerId, issuer, now);
  return row && storedResources.parse(row.resources).includes(resource) ? storedScopes.parse(row.scopes) : null;
}

export function authenticateCredential(db: DatabaseSync, { digest, issuer, resource, now, touch }: OAuthAction<'authenticate'>) {
  const row = db.prepare(`
    SELECT p.id, p.owner_id, p.epoch, p.scopes, p.resources, p.expires_at AS expiresAt, 'pat' AS kind
    FROM personal_tokens p JOIN users u ON u.id = p.owner_id
    WHERE p.digest = ? AND p.issuer = ? AND p.revoked_at IS NULL AND p.expires_at > ?
      AND u.auth_epoch = p.epoch AND u.state = 'active' AND u.recovery_required = 0
    UNION ALL
    SELECT g.id, g.owner_id, g.epoch, g.scopes, g.resources, min(g.expires_at, t.expires_at), 'access' AS kind
    FROM oauth_tokens t JOIN device_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.owner_id
    WHERE t.digest = ? AND t.kind = 'access' AND t.audience = ? AND g.issuer = ?
      AND t.revoked_at IS NULL AND g.revoked_at IS NULL AND t.expires_at > ? AND g.expires_at > ?
      AND u.auth_epoch = g.epoch AND u.state = 'active' AND u.recovery_required = 0
  `).get(digest, issuer, now, digest, resource, issuer, now, now);
  if (!row || !storedResources.parse(row.resources).includes(resource)) return null;
  if (touch) touchCredential(db, row.kind === 'pat' ? 'personal_tokens' : 'device_grants', row.id, now);
  return { ownerId: row.owner_id, epoch: row.epoch, scopes: storedScopes.parse(row.scopes), credentialRef: row.id, expiresAt: row.expiresAt };
}

function touchCredential(db: DatabaseSync, table: 'personal_tokens' | 'device_grants', id: SQLOutputValue | undefined, now: number) {
  db.prepare(`UPDATE ${table} SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`)
    .run(now, String(id), now - touchInterval);
}

export function revokeNative(db: DatabaseSync, input: OAuthAction<'revoke'>): boolean {
  const grant = db.prepare(`
    SELECT g.id, g.owner_id FROM oauth_tokens t JOIN device_grants g ON g.id = t.grant_id
    WHERE t.digest = ? AND g.issuer = ? AND g.client_id = ? AND g.revoked_at IS NULL AND g.expires_at > ?
      AND t.revoked_at IS NULL AND (t.kind = 'refresh' OR t.expires_at > ?)
  `).get(input.digest, input.issuer, input.clientId, input.now, input.now);
  if (grant) {
    revokeGrant(db, String(grant.id), input.now);
    securityEvent(db, { entity: 'personal_credential', action: 'device_revoked', id: String(grant.id), actorId: String(grant.owner_id), now: input.now });
    return true;
  }
  const pat = db.prepare(`SELECT id, owner_id FROM personal_tokens WHERE digest = ? AND issuer = ? AND revoked_at IS NULL AND expires_at > ?`)
    .get(input.digest, input.issuer, input.now);
  if (!pat) return false;
  revokePatById(db, String(pat.id), String(pat.owner_id), input.now);
  return true;
}

export const patResources: readonly OAuthResource[] = ['mcp', 'api', 'bridge'];

export function revokePatById(db: DatabaseSync, id: string, ownerId: string, now: number): void {
  db.prepare('UPDATE personal_tokens SET revoked_at = ?, version = version + 1 WHERE id = ? AND revoked_at IS NULL').run(now, id);
  db.prepare('DELETE FROM resource_grants WHERE owner_id = ? AND credential_ref = (SELECT digest FROM personal_tokens WHERE id = ?)')
    .run(ownerId, id);
  securityEvent(db, { entity: 'personal_credential', action: 'pat_revoked', id, actorId: ownerId, now });
}
