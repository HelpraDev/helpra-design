import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { invitationSchema, mailFailureCodeSchema, projectPageSize } from '../../contracts/external-account.js';
import type { AccountAction } from './account-protocol.js';
import type { AccountSecrets } from './account-secrets.js';
import { inTransaction, startBrowserSession } from './auth-store.js';
import { activeInvitation, pendingInvitation } from './invitation-eligibility.js';
import { closeInvitationsForEmail } from './invitation-retirement.js';
import { cancelMail } from './mail-cancellation.js';
import { enqueueMail, requeueInvitationMail } from './mail-outbox.js';
import { pageFrom } from './people.js';
import { availableRole, emailTaken } from './person-record.js';
import { securityEvent } from './security-events.js';
import { secretDigest } from './sessions.js';

const inviteLifetimeMs = 7 * 24 * 60 * 60_000;
const inviteRecord = invitationSchema.pick({ id: true, email: true, globalRole: true, defaultRole: true, version: true, linkVersion: true }).extend({
  expiresAt: z.number(), emailKey: z.string().nullable(), inviter: z.string(),
});
const projection = `
  SELECT i.id, i.bound_email_display AS email, i.bound_email_key AS emailKey, i.global_role AS globalRole,
    i.default_role AS defaultRole, i.expires_at AS expiresAt, i.version, i.link_version AS linkVersion, u.name AS inviter
  FROM invitations i JOIN users u ON i.creator_id = u.id
`;

function invitationView(db: DatabaseSync, row: unknown) {
  const { emailKey: _emailKey, inviter: _inviter, expiresAt, ...details } = inviteRecord.parse(row);
  const outbox = db.prepare(`
    SELECT state, last_error_code AS lastError FROM mail_outbox WHERE subject_ref = ? AND purpose = 'invitation' AND state <> 'cancelled'
    ORDER BY rowid DESC LIMIT 1
  `).get(details.id);
  const delivery = outbox?.state === 'sent' || outbox?.state === 'failed' ? outbox.state
    : outbox?.lastError ? 'retrying' : outbox ? 'queued' : details.email ? 'unavailable' : 'link';
  const failure = mailFailureCodeSchema.safeParse(outbox?.lastError);
  return { ...details, expiresAt: new Date(expiresAt).toISOString(), delivery, ...(failure.success ? { deliveryError: failure.data } : {}) };
}

export function listInvitations(db: DatabaseSync, { now, offset }: AccountAction<'listInvitations'>) {
  const total = Number(db.prepare(`SELECT count(*) AS total FROM invitations i WHERE ${activeInvitation}`).get(now)?.total);
  const rows = db.prepare(`${projection} WHERE ${activeInvitation} ORDER BY i.created_at DESC, i.id LIMIT ? OFFSET ?`)
    .all(now, projectPageSize + 1, offset);
  const { items, nextOffset } = pageFrom(rows, offset);
  return { total, nextOffset, items: items.map(row => invitationView(db, row)) };
}

type Issue = AccountAction<'createInvitation' | 'rotateInvitation'>;
export function invitationUrl(origin: string, token: string): string { return new URL('/invite#' + token, origin).href; }

export function issueInvitation(db: DatabaseSync, secrets: AccountSecrets | undefined, input: Issue) {
  return inTransaction(db, () => {
    const { now, mailVersion, origin, actorId, token } = input;
    const expiresAt = now + inviteLifetimeMs;
    const digest = secretDigest(token);
    const id = input.action === 'createInvitation' ? randomUUID() : input.id;
    if (input.action === 'createInvitation') {
      if (input.email && (emailTaken(db, input.email.key) || db.prepare(`
        SELECT 1 FROM invitations i WHERE i.bound_email_key = ? AND ${pendingInvitation}
      `).get(input.email.key, now))) return null;
      if (input.role.defaultRole && !availableRole(db, input.role.defaultRole)) return null;
      db.prepare(`
        INSERT INTO invitations(id, token_digest, creator_id, bound_email_key, bound_email_display, global_role, default_role, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, digest, actorId, input.email?.key ?? null, input.email?.display ?? null, input.role.globalRole,
        input.role.defaultRole, now, expiresAt);
    } else {
      const result = db.prepare(`
        UPDATE invitations AS i SET token_digest = ?, expires_at = ?, creator_id = ?,
          version = version + 1, link_version = link_version + 1
        WHERE id = ? AND version = ? AND ${activeInvitation}
      `).run(digest, expiresAt, actorId, id, input.version, now);
      if (result.changes !== 1) return null;
      cancelMail(db, id);
      // Previous terminal attempts describe the retired link.
      db.prepare("DELETE FROM mail_outbox WHERE subject_ref = ? AND state IN ('sent', 'failed')").run(id);
    }
    const saved = inviteRecord.parse(db.prepare(`${projection} WHERE i.id = ?`).get(id));
    if (mailVersion && saved.email) enqueueMail(db, secrets, { purpose: 'invitation', recipient: saved.email,
      subjectRef: id, content: invitationUrl(origin, token), transportVersion: mailVersion, now, expiresAt });
    securityEvent(db, { entity: 'invitation', id, actorId, now,
      action: input.action === 'createInvitation' ? 'invitation_created' : 'invitation_rotated' });
    return invitationView(db, saved);
  });
}

export function revokeInvitation(db: DatabaseSync, { id, version, now, actorId }: AccountAction<'revokeInvitation'>): boolean {
  return inTransaction(db, () => {
    const result = db.prepare(`
      UPDATE invitations AS i SET revoked_at = ?, version = version + 1 WHERE id = ? AND version = ? AND ${pendingInvitation}
    `).run(now, id, version, now);
    if (result.changes !== 1) return false;
    cancelMail(db, id);
    securityEvent(db, { entity: 'invitation', id, actorId, now, action: 'invitation_revoked' });
    return true;
  });
}

function usableInvitation(db: DatabaseSync, row: unknown) {
  if (!row) return;
  const invitation = inviteRecord.parse(row);
  if (invitation.defaultRole && !availableRole(db, invitation.defaultRole)) return;
  return invitation;
}

function findInvitation(db: DatabaseSync, { digest, now }: { digest: string; now: number }) {
  return usableInvitation(db, db.prepare(`${projection} WHERE token_digest = ? AND ${activeInvitation}`).get(digest, now));
}

export function retryInvitation(db: DatabaseSync, secrets: AccountSecrets | undefined, input: AccountAction<'retryInvitation'>) {
  return inTransaction(db, () => {
    const { id, version, token, now } = input;
    const invite = usableInvitation(db, db.prepare(`${projection} WHERE i.id = ? AND i.version = ? AND ${activeInvitation}`)
      .get(id, version, now));
    if (!invite?.email || token && findInvitation(db, { digest: secretDigest(token), now })?.id !== id) return 'conflict';
    const queued = requeueInvitationMail(db, secrets, { subjectRef: id, recipient: invite.email,
      transportVersion: input.mailVersion, now, expiresAt: invite.expiresAt, content: token && invitationUrl(input.origin, token) });
    if (queued === 'queued') {
      db.prepare('UPDATE invitations SET version = version + 1 WHERE id = ?').run(id);
      securityEvent(db, { entity: 'invitation', id, actorId: input.actorId, now, action: 'invitation_delivery_retried' });
    }
    return queued;
  });
}

export function inspectInvitation(db: DatabaseSync, input: AccountAction<'inspectInvitation'>) {
  const row = findInvitation(db, input);
  return row ? { email: row.email, inviter: row.inviter } : null;
}

export function acceptInvitation(db: DatabaseSync, input: AccountAction<'acceptInvitation'>) {
  return inTransaction(db, () => {
    const invite = findInvitation(db, input);
    if (!invite || invite.emailKey && invite.emailKey !== input.email.key) return null;
    if (emailTaken(db, input.email.key)) return 'email_conflict';
    const now = input.now;
    const userId = randomUUID();
    db.prepare(`
      INSERT INTO users (id, name, email_display, email_key, password_record, global_role, default_project_role, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, input.name, invite.email ?? input.email.display, input.email.key, input.passwordRecord,
      invite.globalRole, invite.defaultRole, now);
    const used = db.prepare(`
      UPDATE invitations AS i SET used_at = ?, used_by = ?, version = version + 1 WHERE id = ? AND version = ? AND ${pendingInvitation}
    `).run(now, userId, invite.id, invite.version, now);
    if (used.changes !== 1) throw new Error('Invitation changed inside transaction');
    cancelMail(db, invite.id);
    closeInvitationsForEmail(db, input.email.key, userId, now);
    securityEvent(db, { entity: 'invitation', id: invite.id, actorId: userId, now, action: 'invitation_accepted' });
    const session = startBrowserSession(db, userId, 1, input.session, now);
    if (!session) throw new Error('Invitation session could not be created');
    return session;
  });
}
