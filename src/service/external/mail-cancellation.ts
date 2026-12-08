import type { DatabaseSync } from 'node:sqlite';

export function cancelMail(db: DatabaseSync, subjectRef: string): void {
  db.prepare("UPDATE mail_outbox SET state = 'cancelled', envelope = NULL WHERE subject_ref = ? AND state IN ('queued', 'sending')")
    .run(subjectRef);
  db.prepare('UPDATE mail_outbox SET resend_envelope = NULL WHERE subject_ref = ? AND resend_envelope IS NOT NULL')
    .run(subjectRef);
}
