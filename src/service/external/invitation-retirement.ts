import type { DatabaseSync } from 'node:sqlite';
import { pendingInvitation } from './invitation-eligibility.js';
import { cancelMail } from './mail-cancellation.js';
import { securityEvent } from './security-events.js';

/** Called inside the transaction that assigns an email to a user. */
export function closeInvitationsForEmail(db: DatabaseSync, emailKey: string, actorId: string, now: number): void {
  const pending = db.prepare(`
    UPDATE invitations AS i SET revoked_at = ?, version = version + 1
    WHERE bound_email_key = ? AND ${pendingInvitation} RETURNING id
  `).all(now, emailKey, now);
  for (const row of pending) {
    const id = String(row.id);
    cancelMail(db, id);
    securityEvent(db, { entity: 'invitation', action: 'invitation_revoked', id, actorId, now });
  }
}
