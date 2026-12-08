import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import type { MailFailureCode } from '../../contracts/external-account.js';
import { externalError } from '../../contracts/external.js';
import type { AccountAction, MailDelivery, MailPurpose } from './account-protocol.js';
import type { AccountSecrets } from './account-secrets.js';
import { inTransaction } from './auth-store.js';
import { activeInvitation } from './invitation-eligibility.js';
import type { ExternalStore } from './store.js';

const leaseMs = 60_000;
export const noticeLifetimeMs = 24 * 60 * 60_000;
const mailRow = z.strictObject({
  id: z.string(), purpose: z.enum(['invitation', 'email_code', 'email_link', 'email_changed']), subjectRef: z.string(),
  recipient: z.string(), envelope: z.string(), transportVersion: z.number(), messageKey: z.string(), attempts: z.number(),
});
const claimedMailRow = mailRow.extend({ expiresAt: z.number(), messageId: z.string().nullable() });
export function rotateMailEnvelopes(db: DatabaseSync, secrets: AccountSecrets, kid: string): boolean {
  const rows = db.prepare(`
    SELECT id, purpose, subject_ref AS subjectRef, recipient, coalesce(envelope, resend_envelope) AS envelope,
      transport_version AS transportVersion, message_key AS messageKey, attempts
    FROM mail_outbox
    WHERE coalesce(envelope, resend_envelope) IS NOT NULL AND json_extract(coalesce(envelope, resend_envelope), '$.kid') IS NOT ?
    ORDER BY id LIMIT 32
  `).all(kid).map(row => mailRow.parse(row));
  const update = db.prepare(`
    UPDATE mail_outbox SET envelope = CASE WHEN envelope IS NOT NULL THEN ? END,
      resend_envelope = CASE WHEN resend_envelope IS NOT NULL THEN ? END
    WHERE id = ?
  `);
  for (const mail of rows) {
    const envelope = secrets.protect(mail, secrets.open(mail, mail.envelope));
    update.run(envelope, envelope, mail.id);
  }
  return rows.length > 0;
}

type MailContent = { purpose: MailPurpose; subjectRef: string; recipient: string; content: string; transportVersion: number; now: number; expiresAt: number };

export function enqueueMail(db: DatabaseSync, secrets: AccountSecrets | undefined, mail: MailContent): void {
  if (!secrets) throw externalError('external_account_key_unavailable');
  const id = randomUUID();
  const envelope = secrets.protect({ id, ...mail }, mail.content);
  // The same message retains its ID across delivery retries.
  const messageKey = id;
  db.prepare(`
    INSERT INTO mail_outbox (id, purpose, subject_ref, recipient, envelope, message_key, transport_version, next_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, mail.purpose, mail.subjectRef, mail.recipient, envelope, messageKey, mail.transportVersion, mail.now, mail.expiresAt);
}

function retainedInvitationLink(db: DatabaseSync, secrets: AccountSecrets, subjectRef: string): string | undefined {
  const row = db.prepare(`
    SELECT id, purpose, subject_ref AS subjectRef, recipient, resend_envelope AS envelope,
      transport_version AS transportVersion, message_key AS messageKey, attempts
    FROM mail_outbox WHERE subject_ref = ? AND resend_envelope IS NOT NULL
  `).get(subjectRef);
  if (!row) return;
  const mail = mailRow.parse(row);
  try { return secrets.open(mail, mail.envelope); }
  catch (error) {
    if (!(error instanceof DesignError) || error.code !== 'external_secret_invalid') throw error;
  }
}

type InvitationMail = Omit<MailContent, 'purpose' | 'content'> & { content?: string };
export function requeueInvitationMail(db: DatabaseSync, secrets: AccountSecrets | undefined, mail: InvitationMail) {
  const latest = db.prepare(`
    SELECT id, state, transport_version AS transportVersion
    FROM mail_outbox WHERE subject_ref = ? AND purpose = 'invitation' AND state <> 'cancelled'
    ORDER BY rowid DESC LIMIT 1
  `).get(mail.subjectRef);
  if (latest?.state === 'queued' || latest?.state === 'sending') return 'conflict';
  if (!secrets) throw externalError('external_account_key_unavailable');
  const content = mail.content ?? retainedInvitationLink(db, secrets, mail.subjectRef);
  if (!content) return 'rotation_required';
  const message = { ...mail, purpose: 'invitation' as const, content };
  if (typeof latest?.id === 'string' && latest.state === 'failed' && latest.transportVersion === mail.transportVersion) {
    const envelope = secrets.protect({ id: latest.id, ...message }, content);
    db.prepare(`
      UPDATE mail_outbox SET state = 'queued', envelope = ?, transport_version = ?, next_at = ?, last_error_code = NULL
      WHERE id = ?
    `).run(envelope, mail.transportVersion, mail.now, latest.id);
  } else enqueueMail(db, secrets, message);
  return 'queued';
}

const eligibleMail = `(purpose <> 'invitation' OR EXISTS (
  SELECT 1 FROM invitations i WHERE i.id = mail_outbox.subject_ref AND ${activeInvitation}
))`;

export function expireMail(db: DatabaseSync, now: number): void {
  db.prepare(`
    UPDATE mail_outbox SET state = 'failed', envelope = NULL, last_error_code = 'expired'
    WHERE state IN ('queued', 'sending') AND expires_at <= ?
  `).run(now);
  db.prepare(`
    UPDATE mail_outbox SET state = 'cancelled', envelope = NULL
    WHERE purpose = 'invitation' AND state IN ('queued', 'sending') AND NOT ${eligibleMail}
  `).run(now);
  db.prepare(`
    UPDATE mail_outbox SET resend_envelope = NULL
    WHERE resend_envelope IS NOT NULL AND NOT ${eligibleMail}
  `).run(now);
}

export function pruneAccountSecrets(db: DatabaseSync, now: number): null {
  expireMail(db, now);
  db.prepare(`
    UPDATE email_changes SET state = 'cancelled', version = version + 1, old_code_hmac = NULL, new_link_digest = NULL
    WHERE state IN ('old', 'new') AND expires_at <= ?
  `).run(now);
  return null;
}

export function claimMail(db: DatabaseSync, secrets: AccountSecrets | undefined, input: AccountAction<'claimMail'>): MailDelivery | null {
  return inTransaction(db, () => {
    const { now, transportVersion } = input;
    expireMail(db, now);
    if (!secrets) return null;
    const row = db.prepare(`
      SELECT id, purpose, subject_ref AS subjectRef, recipient, envelope, transport_version AS transportVersion,
        message_key AS messageKey, message_id AS messageId, attempts, expires_at AS expiresAt
      FROM mail_outbox WHERE state IN ('queued', 'sending') AND next_at <= ? AND transport_version = ?
      ORDER BY next_at, id LIMIT 1
    `).get(now, transportVersion);
    if (!row) return null;
    const mail = claimedMailRow.parse(row);
    let content: string;
    try { content = secrets.open(mail, mail.envelope); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'external_account_key_unavailable') return null;
      db.prepare("UPDATE mail_outbox SET state = 'failed', envelope = NULL, last_error_code = 'invalid_payload' WHERE id = ?").run(mail.id);
      return null;
    }
    db.prepare("UPDATE mail_outbox SET state = 'sending', attempts = attempts + 1, next_at = ? WHERE id = ?")
      .run(now + leaseMs, mail.id);
    const { id, purpose, recipient, messageKey, messageId, attempts, expiresAt } = mail;
    return { id, purpose, recipient, messageKey, messageId: messageId ?? undefined, attempt: attempts + 1, content, expiresAt };
  });
}

export function finishMail(db: DatabaseSync, { id, attempt, now, result, failure }: AccountAction<'finishMail'>): null {
  const nextAt = now + Math.min(5 * 60_000, 2 ** Math.min(attempt, 8) * 1000);
  if (result === 'retry') {
    db.prepare(`
      UPDATE mail_outbox SET
        state = CASE WHEN expires_at > ? THEN 'queued' ELSE 'failed' END,
        envelope = CASE WHEN expires_at > ? THEN envelope ELSE NULL END,
        next_at = ?, last_error_code = CASE WHEN expires_at > ? THEN ? ELSE 'expired' END
      WHERE id = ? AND state = 'sending' AND attempts = ?
    `).run(nextAt, nextAt, nextAt, nextAt, failure ?? 'delivery_retry', id, attempt);
  } else if (result === 'failed') {
    db.prepare(`
      UPDATE mail_outbox SET state = 'failed', envelope = NULL, last_error_code = ?
      WHERE id = ? AND state = 'sending' AND attempts = ?
    `).run(failure ?? 'delivery_failed', id, attempt);
  } else {
    inTransaction(db, () => {
      if (!checkMailClaim(db, { id, attempt, now })) return;
      db.prepare(`
        UPDATE mail_outbox SET resend_envelope = NULL WHERE resend_envelope IS NOT NULL
        AND subject_ref = (SELECT subject_ref FROM mail_outbox WHERE id = ? AND purpose = 'invitation')
      `).run(id);
      db.prepare(`
        UPDATE mail_outbox SET state = 'sent', last_error_code = NULL,
          resend_envelope = CASE WHEN purpose = 'invitation' THEN envelope END, envelope = NULL
        WHERE id = ?
      `).run(id);
    });
  }
  return null;
}

export function checkMailClaim(db: DatabaseSync, { id, attempt, now, messageId }: Omit<AccountAction<'checkMailClaim'>, 'action'>): boolean {
  const currentClaim = `id = ? AND attempts = ? AND state = 'sending' AND expires_at > ? AND ${eligibleMail}`;
  if (messageId === undefined) return Boolean(db.prepare(
    `SELECT 1 FROM mail_outbox WHERE ${currentClaim}`).get(id, attempt, now, now));
  return db.prepare(`
    UPDATE mail_outbox SET message_id = coalesce(message_id, ?)
    WHERE ${currentClaim} AND (message_id IS NULL OR message_id = ?)
  `).run(messageId, id, attempt, now, now, messageId).changes === 1;
}

export type MailSendResult = 'sent' | 'retry' | 'failed' | { result: 'retry' | 'failed'; failure: MailFailureCode };
export type CheckMailClaim = (messageId?: string) => Promise<boolean>;
export interface MailSender {
  transportVersion: number;
  send(message: MailDelivery, signal: AbortSignal, checkClaim: CheckMailClaim): Promise<MailSendResult>;
}
export function runMailOutbox(store: ExternalStore, getSender: () => Promise<MailSender | undefined>) {
  let active: Promise<void> | undefined;
  let nextPrune = 0;
  let timer: NodeJS.Timeout | undefined;
  let wakePending = false;
  const controller = new AbortController();
  async function deliver() {
    const now = Date.now();
    if (now >= nextPrune) {
      await store.account({ action: 'pruneAccountSecrets', now });
      nextPrune = now + 60_000;
    }
    const sender = await getSender();
    if (!sender || controller.signal.aborted) return 60_000;
    const message = await store.account({ action: 'claimMail', now: Date.now(), transportVersion: sender.transportVersion });
    if (!message || controller.signal.aborted) return 500;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    const checkClaim: CheckMailClaim = messageId =>
      store.account({ action: 'checkMailClaim', id: message.id, attempt: message.attempt, now: Date.now(), messageId });
    const outcome = await sender.send(message, signal, checkClaim).catch(() => 'retry' as const);
    const delivery = typeof outcome === 'string' ? { result: outcome } : outcome;
    await store.account({ action: 'finishMail', id: message.id, attempt: message.attempt, now: Date.now(), ...delivery });
    return 500;
  }
  const wake = () => {
    if (controller.signal.aborted) return;
    if (active) { wakePending = true; return; }
    clearTimeout(timer);
    wakePending = false;
    active = deliver().catch(() => 1000).then(delay => {
      active = undefined;
      if (!controller.signal.aborted) {
        timer = setTimeout(wake, wakePending ? 0 : delay);
        timer.unref();
      }
    });
  };
  wake();
  return { wake, async close() { clearTimeout(timer); controller.abort(); await active; } };
}
