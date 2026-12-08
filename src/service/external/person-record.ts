import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalUserSchema } from '../../contracts/external-auth.js';
import { externalPasswordRecord } from './passwords.js';
import { cancelMail } from './mail-cancellation.js';

const personRecord = externalUserSchema.extend({
  defaultRole: z.string().nullable(), version: z.number(), epoch: z.number(), createdAt: z.number(),
  email: z.string(), emailKey: z.string(), passwordRecord: z.string().regex(externalPasswordRecord), recoveryRequired: z.boolean(),
});
export type PersonRecord = z.infer<typeof personRecord>;

export function activePerson(db: DatabaseSync, userId: string): PersonRecord | undefined {
  const row = db.prepare(`
    SELECT id, name, global_role AS globalRole, default_project_role AS defaultRole, version,
      auth_epoch AS epoch, email_display AS email, email_key AS emailKey, password_record AS passwordRecord,
      created_at AS createdAt, recovery_required AS recoveryRequired
    FROM users WHERE id = ? AND state = 'active'
  `).get(userId);
  return row && personRecord.parse({ ...row, recoveryRequired: row.recoveryRequired === 1 });
}

export function emailTaken(db: DatabaseSync, emailKey: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM users WHERE email_key = ?').get(emailKey));
}

export function availableRole(db: DatabaseSync, roleId: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM roles WHERE role_id = ? AND retired_at IS NULL').get(roleId));
}

export function hasOtherAdmin(db: DatabaseSync, userId: string): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM users WHERE global_role = 'Admin' AND state = 'active' AND recovery_required = 0 AND id <> ? LIMIT 1
  `).get(userId));
}

export function revokeAccountAccess(db: DatabaseSync, userId: string, now: number): void {
  db.prepare('UPDATE browser_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId);
  db.prepare('DELETE FROM resource_grants WHERE owner_id = ?').run(userId);
}

export function cancelEmailChanges(db: DatabaseSync, userId: string): void {
  const rows = db.prepare("SELECT id FROM email_changes WHERE user_id = ? AND state IN ('old', 'new')").all(userId);
  for (const row of rows) cancelMail(db, String(row.id));
  db.prepare(`
    UPDATE email_changes SET state = 'cancelled', version = version + 1, old_code_hmac = NULL, new_link_digest = NULL
    WHERE user_id = ? AND state IN ('old', 'new')
  `).run(userId);
}
