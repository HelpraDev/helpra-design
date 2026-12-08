import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { externalError } from '../../contracts/external.js';
import { readInstance } from './instance.js';
import { closeInvitationsForEmail } from './invitation-retirement.js';
import type { StoreCommand } from './store-protocol.js';
import type { SessionGrant } from './account-protocol.js';

export const sessionIdleMs = 12 * 60 * 60_000;
export const sessionLifetimeMs = 7 * 24 * 60 * 60_000;
const sessionActivityIntervalMs = 60_000;
const windowMs = 15 * 60_000;
const loginLimits = { account: 5, network: 30 };

export function inTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = operation();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite can roll back automatically. */ }
    throw error;
  }
}

export function bootstrapAdmin(db: DatabaseSync, command: Extract<StoreCommand, { type: 'bootstrap' }>): null {
  return inTransaction(db, () => {
    const instance = readInstance(db);
    if (instance.adminBootstrappedAt !== null || db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
      throw externalError('external_admin_exists');
    }
    const now = Date.now();
    const userId = randomUUID();
    db.prepare(`
      INSERT INTO users (id, name, email_display, email_key, password_record, global_role, created_at)
      VALUES (?, ?, ?, ?, ?, 'Admin', ?)
    `).run(userId, command.name, command.emailDisplay, command.emailKey, command.passwordRecord, now);
    closeInvitationsForEmail(db, command.emailKey, userId, now);
    const result = db.prepare('UPDATE instance SET admin_bootstrapped_at = ? WHERE singleton = 1 AND admin_bootstrapped_at IS NULL').run(now);
    if (result.changes !== 1) throw externalError('external_admin_exists');
    db.prepare(`
      INSERT INTO project_events (event_id, entity_kind, entity_id, action, actor_id, actor_display, actor_kind, channel, at)
      VALUES (?, 'instance', ?, 'instance_bootstrapped', ?, ?, 'human', 'cli', ?)
    `).run(randomUUID(), instance.instanceId, userId, command.name, now);
    return null;
  });
}

function accountKey(emailKey: string): string {
  return 'login:account:' + createHash('sha256').update(emailKey).digest('hex');
}

function loginBuckets(emailKey: string, networkKey: string | undefined) {
  const account = { key: accountKey(emailKey), limit: loginLimits.account };
  if (!networkKey) return [account];
  // The old network buckets also counted successful logins.
  return [{ key: 'login:network-failures:' + networkKey, limit: loginLimits.network }, account];
}

export function beginLogin(db: DatabaseSync, { emailKey, networkKey, now }: Extract<StoreCommand, { type: 'beginLogin' }>) {
  const read = db.prepare('SELECT attempts, expires_at FROM auth_limits WHERE key = ? AND expires_at > ?');
  for (const { key, limit } of loginBuckets(emailKey, networkKey)) {
    const bucket = read.get(key, now);
    if (bucket && Number(bucket.attempts) >= limit) {
      return { limited: true, retryAfter: Math.max(1, Math.ceil((Number(bucket.expires_at) - now) / 1000)) };
    }
  }
  const credential = db.prepare(`
    SELECT id, auth_epoch AS epoch, password_record AS passwordRecord
    FROM users WHERE email_key = ? AND state = 'active' AND recovery_required = 0
  `).get(emailKey);
  return { limited: false, credential: credential ?? null };
}

export function recordLoginFailure(db: DatabaseSync, { emailKey, networkKey, now }: Extract<StoreCommand, { type: 'recordLoginFailure' }>): null {
  return inTransaction(db, () => {
    db.prepare('DELETE FROM auth_limits WHERE expires_at <= ?').run(now);
    const increment = db.prepare(`
      INSERT INTO auth_limits (key, attempts, expires_at) VALUES (?, 1, ?)
      ON CONFLICT (key) DO UPDATE SET attempts = attempts + 1
    `);
    for (const { key } of loginBuckets(emailKey, networkKey)) increment.run(key, now + windowMs);
    return null;
  });
}

export function startBrowserSession(db: DatabaseSync, id: string, epoch: number, session: SessionGrant, now: number) {
  const user = db.prepare(`
    SELECT id, name, global_role AS globalRole FROM users
    WHERE id = ? AND auth_epoch = ? AND state = 'active' AND recovery_required = 0
  `).get(id, epoch);
  if (!user) return null;
  const { digest, csrfToken, previous } = session;
  db.prepare('DELETE FROM browser_sessions WHERE idle_expires_at <= ? OR expires_at <= ?').run(now, now);
  if (previous) revokeSession(db, { type: 'revokeSession', digest: previous, now });
  db.prepare(`
    INSERT INTO browser_sessions (digest, user_id, epoch, csrf_secret, created_at, last_used_at, idle_expires_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(digest, id, epoch, csrfToken, now, now, now + sessionIdleMs, now + sessionLifetimeMs);
  return { user, csrfToken };
}

export function createSession(db: DatabaseSync, command: Extract<StoreCommand, { type: 'createSession' }>) {
  const { credential, emailKey, now } = command;
  return inTransaction(db, () => {
    const result = startBrowserSession(db, credential.id, credential.epoch, command, now);
    if (result) db.prepare('DELETE FROM auth_limits WHERE key = ?').run(accountKey(emailKey));
    return result;
  });
}

export function readSession(db: DatabaseSync, { digest, now }: { digest: string; now: number }) {
  // The worker owns the only connection that can change users or sessions.
  const row = db.prepare(`
    SELECT u.id, u.name, u.global_role AS globalRole, s.csrf_secret AS csrfToken
    FROM browser_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.digest = ? AND s.revoked_at IS NULL AND s.epoch = u.auth_epoch AND u.state = 'active' AND u.recovery_required = 0
      AND s.idle_expires_at > ? AND s.expires_at > ?
  `).get(digest, now, now);
  if (!row) return null;
  const { csrfToken, ...user } = row;
  return { user, csrfToken };
}

export function touchSession(db: DatabaseSync, { digest, now }: Extract<StoreCommand, { type: 'touchSession' }>): boolean {
  if (!readSession(db, { digest, now })) return false;
  db.prepare(`
    UPDATE browser_sessions SET last_used_at = ?, idle_expires_at = min(expires_at, max(idle_expires_at, ?))
    WHERE digest = ? AND last_used_at <= ?
  `).run(now, now + sessionIdleMs, digest, now - sessionActivityIntervalMs);
  return true;
}

export function revokeSession(db: DatabaseSync, { digest, now }: Extract<StoreCommand, { type: 'revokeSession' }>): null {
  db.prepare('UPDATE browser_sessions SET revoked_at = ? WHERE digest = ? AND revoked_at IS NULL').run(now, digest);
  return null;
}
