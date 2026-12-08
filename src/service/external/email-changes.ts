import { randomInt, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalError } from '../../contracts/external.js';
import type { AccountAction } from './account-protocol.js';
import type { AccountSecrets } from './account-secrets.js';
import { inTransaction, startBrowserSession } from './auth-store.js';
import { browserSecret } from './csrf.js';
import { closeInvitationsForEmail } from './invitation-retirement.js';
import { cancelMail } from './mail-cancellation.js';
import { enqueueMail, noticeLifetimeMs } from './mail-outbox.js';
import { activePerson, cancelEmailChanges, emailTaken, hasOtherAdmin, revokeAccountAccess } from './person-record.js';
import { securityEvent } from './security-events.js';
import { secretDigest } from './sessions.js';

const oldCodeLifetime = 10 * 60_000;
const newLinkLifetime = 30 * 60_000;
const maxAttempts = 5;
export const verifyEmailUrl = (origin: string, token: string): string => new URL('/verify-email#' + token, origin).href;

export function startEmailChange(db: DatabaseSync, secrets: AccountSecrets | undefined, input: AccountAction<'startEmailChange'>) {
  if (!secrets) throw externalError('external_account_key_unavailable');
  return inTransaction(db, () => {
    const { userId, now, email, transportVersion } = input;
    const user = activePerson(db, userId);
    if (!user || user.version !== input.version || user.epoch !== input.epoch || user.recoveryRequired) return 'conflict';
    if (emailTaken(db, email.key)) return 'email_unavailable';
    cancelEmailChanges(db, userId);
    const id = randomUUID();
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const expiresAt = now + oldCodeLifetime;
    db.prepare(`
      INSERT INTO email_changes(id, user_id, auth_epoch, old_email_key, old_email_display, new_email_key, new_email_display,
        old_code_hmac, flow, state, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'change', 'old', ?)
    `).run(id, userId, user.epoch, user.emailKey, user.email, email.key, email.display, secrets.codeDigest(id, code), expiresAt);
    enqueueMail(db, secrets, { purpose: 'email_code', subjectRef: id, recipient: user.email, content: code, transportVersion, now, expiresAt });
    securityEvent(db, { entity: 'user', action: 'email_change_started', id: userId, actorId: userId, now });
    return { challengeId: id, version: 1 };
  });
}

export function verifyOldCode(db: DatabaseSync, secrets: AccountSecrets | undefined, input: AccountAction<'verifyOldCode'>) {
  if (!secrets) throw externalError('external_account_key_unavailable');
  return inTransaction(db, () => {
    const { id, userId, epoch, version, code, now, origin, transportVersion } = input;
    const row = db.prepare(`
      SELECT c.old_code_hmac AS hmac, c.new_email_display AS recipient, c.attempts
      FROM email_changes c JOIN users u ON c.user_id = u.id AND u.email_key = c.old_email_key AND u.auth_epoch = c.auth_epoch
      WHERE c.id = ? AND c.user_id = ? AND c.auth_epoch = ? AND c.version = ? AND c.expires_at > ?
        AND c.state = 'old' AND u.state = 'active' AND u.recovery_required = 0
    `).get(id, userId, epoch, version, now);
    if (!row) return null;
    const parsed = z.object({ hmac: z.string().regex(/^[a-f0-9]{32}:[a-f0-9]{64}$/), recipient: z.string(), attempts: z.number() }).parse(row);
    if (!secrets.matchesCode(id, code, parsed.hmac)) {
      const remaining = maxAttempts - parsed.attempts - 1;
      db.prepare(`
        UPDATE email_changes SET attempts = attempts + 1, version = version + 1,
          state = CASE WHEN ? = 0 THEN 'cancelled' ELSE state END,
          old_code_hmac = CASE WHEN ? = 0 THEN NULL ELSE old_code_hmac END
        WHERE id = ? AND version = ?
      `).run(remaining, remaining, id, version);
      if (remaining === 0) cancelMail(db, id);
      return { status: 'incorrect', remaining, version: version + 1 };
    }
    const token = browserSecret();
    const expiresAt = now + newLinkLifetime;
    db.prepare(`
      UPDATE email_changes SET state = 'new', new_link_digest = ?, old_code_hmac = NULL, old_verified_at = ?,
        expires_at = ?, version = version + 1 WHERE id = ? AND version = ?
    `).run(secretDigest(token), now, expiresAt, id, version);
    cancelMail(db, id);
    enqueueMail(db, secrets, { purpose: 'email_link', subjectRef: id, recipient: parsed.recipient,
      content: verifyEmailUrl(origin, token), transportVersion, now, expiresAt });
    securityEvent(db, { entity: 'user', action: 'old_email_verified', id: userId, actorId: userId, now });
    return { status: 'verified' };
  });
}

const emailLinkRecord = z.object({
  id: z.uuid(), userId: z.uuid(), epoch: z.number(), version: z.number(),
  oldEmail: z.string(), email: z.string(), emailKey: z.string(), flow: z.enum(['change', 'recovery']),
});
function emailLink(db: DatabaseSync, digest: string, now: number) {
  const row = db.prepare(`
    SELECT c.id, c.user_id AS userId, c.auth_epoch AS epoch, c.version, c.old_email_display AS oldEmail,
      c.new_email_display AS email, c.new_email_key AS emailKey, c.flow
    FROM email_changes c JOIN users u ON c.user_id = u.id AND u.email_key = c.old_email_key AND u.auth_epoch = c.auth_epoch
    WHERE c.new_link_digest = ? AND c.state = 'new' AND c.expires_at > ? AND u.state = 'active'
      AND (c.flow = 'recovery' AND u.recovery_required = 1 OR c.flow = 'change' AND u.recovery_required = 0 AND c.old_verified_at IS NOT NULL)
  `).get(digest, now);
  return row && emailLinkRecord.parse(row);
}

export function inspectEmailLink(db: DatabaseSync, { digest, now }: AccountAction<'inspectEmailLink'>) {
  return emailLink(db, digest, now)?.flow ?? null;
}

export function confirmEmailLink(db: DatabaseSync, secrets: AccountSecrets | undefined, input: AccountAction<'confirmEmailLink'>) {
  return inTransaction(db, () => {
    const { digest, now, passwordRecord, browserUserId, session, transportVersion } = input;
    const link = emailLink(db, digest, now);
    if (!link || emailTaken(db, link.emailKey) || (link.flow === 'recovery') !== Boolean(passwordRecord)) return { status: 'invalid' };
    db.prepare(`
      UPDATE users SET email_display = ?, email_key = ?, auth_epoch = auth_epoch + 1, version = version + 1,
        recovery_required = 0, password_record = COALESCE(?, password_record) WHERE id = ? AND auth_epoch = ?
    `).run(link.email, link.emailKey, passwordRecord ?? null, link.userId, link.epoch);
    closeInvitationsForEmail(db, link.emailKey, link.userId, now);
    db.prepare("UPDATE email_changes SET state = 'completed', new_link_digest = NULL, version = version + 1 WHERE id = ? AND version = ?")
      .run(link.id, link.version);
    cancelMail(db, link.id);
    revokeAccountAccess(db, link.userId, now);
    securityEvent(db, { entity: 'user', action: link.flow === 'recovery' ? 'recovery_completed' : 'email_changed',
      id: link.userId, actorId: link.userId, now });
    if (transportVersion) enqueueMail(db, secrets, { purpose: 'email_changed', subjectRef: link.id,
      recipient: link.oldEmail, content: 'email_changed', transportVersion, now, expiresAt: now + noticeLifetimeMs });
    // A verification link alone never signs in an ordinary account in a different browser.
    const rotate = browserUserId === link.userId || link.flow === 'recovery';
    const state = rotate ? startBrowserSession(db, link.userId, link.epoch + 1, session, now) : null;
    if (rotate && !state) throw new Error('Email changed without a replacement session');
    return { status: 'complete', session: state };
  });
}

export function startRecovery(db: DatabaseSync, input: AccountAction<'startRecovery'>) {
  return inTransaction(db, () => {
    const { userId, actorId, version, email, token, now } = input;
    const user = activePerson(db, userId);
    if (!user || user.version !== version) return 'conflict';
    if (user.globalRole === 'Admin' && !hasOtherAdmin(db, userId)) return 'last_admin';
    if (emailTaken(db, email.key)) return 'email_unavailable';
    cancelEmailChanges(db, userId);
    db.prepare('UPDATE users SET recovery_required = 1, auth_epoch = auth_epoch + 1, version = version + 1 WHERE id = ? AND version = ?')
      .run(userId, version);
    revokeAccountAccess(db, userId, now);
    db.prepare(`
      INSERT INTO email_changes(id, user_id, auth_epoch, old_email_key, old_email_display, new_email_key, new_email_display,
        new_link_digest, flow, state, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'recovery', 'new', ?)
    `).run(randomUUID(), userId, user.epoch + 1, user.emailKey, user.email, email.key, email.display,
      secretDigest(token), now + newLinkLifetime);
    securityEvent(db, { entity: 'user', action: 'recovery_issued', id: userId, actorId, now });
    return 'saved';
  });
}

export function recoverAdminLocally(db: DatabaseSync, input: AccountAction<'recoverAdminLocally'>) {
  return inTransaction(db, () => {
    const row = db.prepare("SELECT id FROM users WHERE email_key = ? AND global_role = 'Admin' AND state = 'active'").get(input.oldEmailKey);
    if (typeof row?.id !== 'string') return 'conflict';
    if (input.oldEmailKey !== input.email.key && emailTaken(db, input.email.key)) return 'email_unavailable';
    db.prepare(`
      UPDATE users SET email_key = ?, email_display = ?, password_record = ?, recovery_required = 0,
        auth_epoch = auth_epoch + 1, version = version + 1 WHERE id = ?
    `).run(input.email.key, input.email.display, input.passwordRecord, row.id);
    closeInvitationsForEmail(db, input.email.key, row.id, input.now);
    cancelEmailChanges(db, row.id);
    revokeAccountAccess(db, row.id, input.now);
    securityEvent(db, { entity: 'user', action: 'admin_recovered_locally', channel: 'cli', id: row.id, actorId: row.id, now: input.now });
    return 'saved';
  });
}
