import type { DatabaseSync } from 'node:sqlite';
import { projectPageSize } from '../../contracts/external-account.js';
import type { AccountAction } from './account-protocol.js';
import { inTransaction } from './auth-store.js';
import { activePerson, availableRole, cancelEmailChanges, hasOtherAdmin, revokeAccountAccess } from './person-record.js';
import { cancelMail } from './mail-cancellation.js';
import { changeMembership } from './project-store.js';
import { securityEvent } from './security-events.js';

export function pageFrom<T>(rows: T[], offset: number) {
  return { items: rows.slice(0, projectPageSize), nextOffset: rows.length > projectPageSize ? offset + projectPageSize : null };
}

export function listPeople(db: DatabaseSync, { offset }: AccountAction<'listPeople'>) {
  return pageFrom(db.prepare(`
    SELECT u.id, u.name, u.email_display AS email, u.global_role AS globalRole, u.default_project_role AS defaultRole,
      u.version, count(p.project_key) AS projectCount
    FROM users u LEFT JOIN project_members m ON u.id = m.user_id
    LEFT JOIN projects p ON p.project_key = m.project_key AND p.lifecycle = 'active'
    WHERE u.state = 'active' GROUP BY u.id
    ORDER BY u.global_role, u.created_at, u.id LIMIT ? OFFSET ?
  `).all(projectPageSize + 1, offset), offset);
}

export function changePerson(db: DatabaseSync, input: AccountAction<'changePersonRole' | 'disablePerson'>) {
  return inTransaction(db, () => {
    const person = activePerson(db, input.userId);
    if (!person || person.version !== input.version) return 'conflict';
    const role = input.action === 'changePersonRole' ? input.role : undefined;
    if (person.globalRole === 'Admin' && role?.globalRole !== 'Admin' && !hasOtherAdmin(db, person.id)) return 'last_admin';
    if (role?.defaultRole && !availableRole(db, role.defaultRole)) return 'role_unavailable';
    const projectKeys = role?.globalRole === 'Member' ? role.projectKeys ?? [] : [];
    if (projectKeys.length) {
      const active = db.prepare("SELECT 1 FROM projects WHERE project_key = ? AND lifecycle = 'active'");
      if (person.globalRole !== 'Admin' || projectKeys.some(projectKey => !active.get(projectKey))) return 'conflict';
    }
    if (role && role.globalRole === person.globalRole && role.defaultRole === person.defaultRole) return 'saved';
    const invalidate = !role || person.globalRole !== role.globalRole;
    if (role) {
      db.prepare(`
        UPDATE users SET global_role = ?, default_project_role = ?, auth_epoch = auth_epoch + ?, version = version + 1
        WHERE id = ? AND version = ?
      `).run(role.globalRole, role.defaultRole, Number(invalidate), person.id, person.version);
      for (const projectKey of projectKeys) {
        const assigned = changeMembership(db, { action: 'setMembership', projectKey, userId: person.id,
          expectedVersion: null, overrideRole: null, actorId: input.actorId });
        if (!assigned) throw new Error('Could not assign project after demotion');
      }
    } else {
      db.prepare("UPDATE users SET state = 'disabled', auth_epoch = auth_epoch + 1, version = version + 1 WHERE id = ? AND version = ?")
        .run(person.id, person.version);
      db.prepare('DELETE FROM project_members WHERE user_id = ?').run(person.id);
    }
    if (person.globalRole === 'Admin' && role?.globalRole !== 'Admin') revokeIssuedInvitations(db, person.id, input.now);
    if (invalidate) {
      revokeAccountAccess(db, person.id, input.now);
      cancelEmailChanges(db, person.id);
    }
    securityEvent(db, { entity: 'user', id: person.id, actorId: input.actorId, now: input.now,
      action: role ? 'role_changed' : 'user_disabled' });
    return 'saved';
  });
}

function revokeIssuedInvitations(db: DatabaseSync, userId: string, now: number): void {
  const selector = 'creator_id = ? AND used_at IS NULL AND revoked_at IS NULL';
  const pending = db.prepare(`SELECT id FROM invitations WHERE ${selector}`).all(userId);
  db.prepare(`UPDATE invitations SET revoked_at = ?, version = version + 1 WHERE ${selector}`).run(now, userId);
  for (const row of pending) cancelMail(db, String(row.id));
}
