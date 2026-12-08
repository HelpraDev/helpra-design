import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { secretDigest } from '../sessions.js';
import { securityEvent } from '../security-events.js';
import { opaqueSecret, patResources, revokeGrant, revokePatById } from './grants.js';
import type { OAuthAction } from './protocol.js';

const day = 24 * 60 * 60_000;
const limit = 100;
const iso = (value: unknown) => new Date(Number(value)).toISOString();

type List = OAuthAction<'listPat' | 'listDevices'>;
type Revoke = OAuthAction<'revokePat' | 'revokeDevice'>;
type Table = 'personal_tokens' | 'device_grants';

function activeOwner(db: DatabaseSync, input: List | Revoke | OAuthAction<'createPat'>): boolean {
  return !!db.prepare('SELECT 1 FROM users WHERE id = ? AND auth_epoch = ? AND state = ? AND recovery_required = 0')
    .get(input.ownerId, input.epoch, 'active');
}

export function listCredentials(db: DatabaseSync, input: List) {
  if (!activeOwner(db, input)) return [];
  const isPat = input.action === 'listPat';
  const table: Table = isPat ? 'personal_tokens' : 'device_grants';
  const extra = isPat ? 'display_prefix AS displayPrefix' : 'client_id AS clientId, flow';
  const rows = db.prepare(`
    SELECT id, label, version, created_at, expires_at, last_used_at, ${extra} FROM ${table}
    WHERE owner_id = ? AND issuer = ? AND epoch = ? AND revoked_at IS NULL AND expires_at > ?
    ORDER BY created_at DESC, id
  `).all(input.ownerId, input.issuer, input.epoch, input.now);
  return rows.map(({ created_at, expires_at, last_used_at, ...row }) => ({
    ...row, createdAt: iso(created_at), expiresAt: iso(expires_at), lastUsedAt: last_used_at === null ? null : iso(last_used_at),
  }));
}

export function createPat(db: DatabaseSync, input: OAuthAction<'createPat'>) {
  if (!activeOwner(db, input)) return null;
  const { ownerId, issuer, label, now } = input;
  if (db.prepare('SELECT 1 FROM personal_tokens WHERE owner_id = ? AND issuer = ? AND creation_key = ?')
    .get(ownerId, issuer, input.creationKey)) return 'conflict';
  if (Number(db.prepare(`
    SELECT count(*) AS total FROM personal_tokens
    WHERE owner_id = ? AND issuer = ? AND epoch = ? AND revoked_at IS NULL AND expires_at > ?
  `).get(ownerId, issuer, input.epoch, now)?.total) >= limit) return 'limit';
  const id = randomUUID();
  const secret = 'hdp_' + opaqueSecret();
  const displayPrefix = secret.slice(0, 12);
  const expiresAt = now + input.days * day;
  db.prepare(`
    INSERT INTO personal_tokens (id, owner_id, issuer, label, display_prefix, digest, scopes, resources, epoch, created_at, expires_at, creation_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, ownerId, issuer, label, displayPrefix, secretDigest(secret), JSON.stringify(input.scopes),
    JSON.stringify(patResources), input.epoch, now, expiresAt, input.creationKey);
  securityEvent(db, { entity: 'personal_credential', action: 'pat_created', id, actorId: ownerId, now });
  return { token: { id, label, displayPrefix, createdAt: iso(now), expiresAt: iso(expiresAt), lastUsedAt: null, version: 1 }, secret };
}

export function revokePersonalCredential(db: DatabaseSync, input: Revoke) {
  if (!activeOwner(db, input)) return 'missing';
  const table: Table = input.action === 'revokePat' ? 'personal_tokens' : 'device_grants';
  const row = db.prepare(`SELECT version, revoked_at, expires_at FROM ${table} WHERE id = ? AND owner_id = ? AND issuer = ? AND epoch = ?`)
    .get(input.id, input.ownerId, input.issuer, input.epoch);
  if (!row) return 'missing';
  if (row.revoked_at !== null || Number(row.expires_at) <= input.now) return 'already_revoked';
  if (row.version !== input.version) return 'conflict';
  if (input.action === 'revokePat') revokePatById(db, input.id, input.ownerId, input.now);
  else {
    revokeGrant(db, input.id, input.now);
    securityEvent(db, { entity: 'personal_credential', action: 'device_revoked', id: input.id, actorId: input.ownerId, now: input.now });
  }
  return 'revoked';
}
