import type { DatabaseSync } from 'node:sqlite';
import type { AccountAction } from './account-protocol.js';
import { inTransaction, startBrowserSession } from './auth-store.js';
import { activePerson, cancelEmailChanges, revokeAccountAccess } from './person-record.js';
import { securityEvent } from './security-events.js';

export function readProfile(db: DatabaseSync, input: AccountAction<'readProfile'>) {
  const record = activePerson(db, input.userId);
  if (!record || record.epoch !== input.epoch || record.recoveryRequired) return null;
  const { id, name, email, globalRole, defaultRole, version, createdAt } = record;
  return { id, name, email, globalRole, defaultRole, version, createdAt: new Date(createdAt).toISOString(), mailEnabled: input.mailEnabled };
}

export function changeName(db: DatabaseSync, { userId, version, epoch, name }: AccountAction<'changeName'>): boolean {
  return db.prepare(`
    UPDATE users SET name = ?, version = version + 1
    WHERE id = ? AND version = ? AND auth_epoch = ? AND state = 'active' AND recovery_required = 0
  `).run(name, userId, version, epoch).changes === 1;
}

export function changePassword(db: DatabaseSync, input: AccountAction<'changePassword'>) {
  return inTransaction(db, () => {
    const { userId, version, epoch, passwordRecord, session, now } = input;
    const updated = db.prepare(`
      UPDATE users SET password_record = ?, version = version + 1, auth_epoch = auth_epoch + 1
      WHERE id = ? AND version = ? AND auth_epoch = ? AND state = 'active' AND recovery_required = 0
    `).run(passwordRecord, userId, version, epoch);
    if (updated.changes !== 1) return null;
    revokeAccountAccess(db, userId, now);
    cancelEmailChanges(db, userId);
    securityEvent(db, { entity: 'user', action: 'password_changed', id: userId, actorId: userId, now });
    const state = startBrowserSession(db, userId, epoch + 1, session, now);
    if (!state) throw new Error('Password changed without a replacement session');
    return state;
  });
}

const reauthLimit = 5;
const reauthWindow = 15 * 60_000;
const reauthKey = (userId: string): string => 'reauth:account:' + userId;

export function beginReauth(db: DatabaseSync, { userId, epoch, now }: AccountAction<'beginReauth'>) {
  const user = activePerson(db, userId);
  if (!user || user.epoch !== epoch || user.recoveryRequired) return { retryAfter: 0, record: null };
  const limit = db.prepare('SELECT expires_at FROM auth_limits WHERE key = ? AND attempts >= ? AND expires_at > ?')
    .get(reauthKey(userId), reauthLimit, now);
  const retryAfter = limit ? Math.max(1, Math.ceil((Number(limit.expires_at) - now) / 1000)) : 0;
  return { retryAfter, record: retryAfter ? null : user.passwordRecord };
}

export function recordReauthFailure(db: DatabaseSync, { userId, now }: AccountAction<'recordReauthFailure'>): null {
  return inTransaction(db, () => {
    db.prepare('DELETE FROM auth_limits WHERE expires_at <= ?').run(now);
    db.prepare(`
      INSERT INTO auth_limits (key, attempts, expires_at) VALUES (?, 1, ?)
      ON CONFLICT (key) DO UPDATE SET attempts = attempts + 1
    `).run(reauthKey(userId), now + reauthWindow);
    return null;
  });
}
