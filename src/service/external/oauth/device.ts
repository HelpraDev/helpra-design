import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalError } from '../../../contracts/external.js';
import { readPrivateFile, writePrivateFile } from '../private-storage.js';
import { secretDigest } from '../sessions.js';
import { bindConsent, consentIdentity, consentView } from './authorize.js';
import { consentLifetime, issueGrant, opaqueSecret, storedGrantRequest } from './grants.js';
import type { OAuthAction } from './protocol.js';

export const devicePollSeconds = 5;
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function deviceCodeKey(stateDir: string) {
  let key: Buffer | undefined;
  const filename = path.join(stateDir, 'device-codes.key');
  return async () => {
    if (key) return key;
    const saved = await readPrivateFile(filename, 64);
    if (saved === undefined) {
      const created = randomBytes(32);
      await writePrivateFile(filename, created.toString('base64url'));
      return key = created;
    }
    const decoded = Buffer.from(saved, 'base64url');
    if (decoded.length !== 32 || decoded.toString('base64url') !== saved) throw externalError('external_storage_unsafe');
    return key = decoded;
  };
}

function userCodeHmac(key: Buffer, code: string) { return createHmac('sha256', key).update(code).digest('hex'); }

function rateLimit(db: DatabaseSync, bucket: string, limit: number, now: number): number {
  const row = db.prepare('SELECT expires_at FROM auth_limits WHERE key = ? AND attempts >= ? AND expires_at > ?')
    .get(bucket, limit, now);
  return row ? Math.ceil((Number(row.expires_at) - now) / 1000) : 0;
}

function countAttempt(db: DatabaseSync, bucket: string, now: number): void {
  db.prepare(`
    INSERT INTO auth_limits (key, attempts, expires_at) VALUES (?, 1, ?)
    ON CONFLICT (key) DO UPDATE SET attempts = CASE WHEN expires_at <= ? THEN 1 ELSE attempts + 1 END,
      expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
  `).run(bucket, now + consentLifetime, now, now);
}

export function startDevice(db: DatabaseSync, input: OAuthAction<'startDevice'>, key: Buffer) {
  const global = 'oauth:device:start';
  const network = input.network ? global + ':' + input.network : undefined;
  const retryAfter = rateLimit(db, global, 2000, input.now) || (network ? rateLimit(db, network, 40, input.now) : 0);
  if (retryAfter) return { retryAfter };
  countAttempt(db, global, input.now);
  if (network) countAttempt(db, network, input.now);
  // A code collision is harmless and never reveals another device's code.
  const insert = db.prepare(`
    INSERT INTO device_codes (id, device_digest, user_code_hmac, issuer, client_id, scopes, resources, label, poll_interval, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_code_hmac) DO NOTHING
  `);
  for (let attempt = 0; attempt < 4; attempt++) {
    const raw = Array.from(randomBytes(8), byte => alphabet[byte % alphabet.length]).join('');
    const user_code = raw.slice(0, 4) + '-' + raw.slice(4);
    const device_code = opaqueSecret();
    if (insert.run(randomUUID(), secretDigest(device_code), userCodeHmac(key, user_code), input.issuer, input.clientId,
      JSON.stringify(input.scopes), JSON.stringify(input.resources), input.label, devicePollSeconds, input.now + consentLifetime)
      .changes === 1) return { device_code, user_code };
  }
  throw externalError('external_store_unavailable');
}

export function prepareDevice(db: DatabaseSync, input: OAuthAction<'prepareDevice'>, key: Buffer) {
  const user = consentIdentity(db, input);
  if (!user) return null;
  const bucket = 'oauth:device:code:' + input.ownerId;
  const retryAfter = rateLimit(db, bucket, 8, input.now);
  if (retryAfter) return { retryAfter };
  const row = db.prepare(`
    SELECT id FROM device_codes
    WHERE issuer = ? AND user_code_hmac = ? AND expires_at > ? AND status = 'pending'
      AND (owner_id IS NULL OR (owner_id = ? AND epoch = ?))
  `).get(input.issuer, userCodeHmac(key, input.userCode), input.now, input.ownerId, input.epoch);
  if (!row) {
    countAttempt(db, bucket, input.now);
    return null;
  }
  const bound = bindConsent(db, 'device_codes', String(row.id), input);
  return bound && consentView(db, 'device', bound, user, input.userCode);
}

const device = storedGrantRequest.extend({
  id: z.uuid(), owner_id: z.uuid().nullable(), epoch: z.number().int().nullable(), status: z.string(),
  expires_at: z.number().int(), poll_interval: z.number().int(), last_poll_at: z.number().int().nullable(),
});

export function pollDevice(db: DatabaseSync, input: OAuthAction<'pollDevice'>) {
  const row = db.prepare('SELECT * FROM device_codes WHERE device_digest = ? AND issuer = ? AND client_id = ?')
    .get(input.digest, input.issuer, input.clientId);
  if (!row) return { error: 'expired_token' };
  const found = device.parse(row);
  if (found.expires_at <= input.now) return { error: 'expired_token' };
  if (found.status === 'consumed') return { error: 'invalid_grant' };
  if (!found.resources.includes(input.resource)) return { error: 'invalid_target' };
  const early = found.last_poll_at !== null && input.now < found.last_poll_at + found.poll_interval * 1000;
  db.prepare('UPDATE device_codes SET last_poll_at = ?, attempts = attempts + 1, poll_interval = poll_interval + ? WHERE id = ?')
    .run(input.now, early ? devicePollSeconds : 0, found.id);
  if (early) return { error: 'slow_down' };
  if (found.status === 'pending') return { error: 'authorization_pending' };
  if (found.status === 'denied' || !found.owner_id || found.epoch === null || !db.prepare(`
    SELECT 1 FROM users WHERE id = ? AND auth_epoch = ? AND state = 'active' AND recovery_required = 0
  `).get(found.owner_id, found.epoch)) return { error: 'access_denied' };
  const { tokens } = issueGrant(db, { ...found, owner_id: found.owner_id, epoch: found.epoch }, input.resource, input.now, 'device');
  db.prepare("UPDATE device_codes SET status = 'consumed' WHERE id = ?").run(found.id);
  return tokens;
}
