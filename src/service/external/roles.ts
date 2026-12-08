import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './auth-store.js';
import type { AccessCommand } from './project-protocol.js';
import { securityEvent } from './security-events.js';

type RoleCommand<Action extends 'saveRole' | 'deleteRole'> = Extract<AccessCommand, { action: Action }>;

export function listRoles(db: DatabaseSync) {
  const roles = db.prepare(`
    WITH role_users AS (
      SELECT default_project_role AS role_id, id AS user_id FROM users WHERE state = 'active' AND default_project_role IS NOT NULL
      UNION
      SELECT COALESCE(m.override_role, m.joined_role), m.user_id FROM project_members m
        JOIN users u ON u.id = m.user_id AND u.state = 'active'
        JOIN projects p ON p.project_key = m.project_key AND p.lifecycle = 'active'
    ), counts AS (SELECT role_id, count(*) AS members FROM role_users GROUP BY role_id)
    SELECT r.role_id AS roleId, r.name, r.description, r.is_system AS isSystem, r.permissions_json AS permissions, r.version,
      r.created_at AS createdAt, r.updated_at AS updatedAt, COALESCE(counts.members, 0) AS memberCount
    FROM roles r LEFT JOIN counts ON counts.role_id = r.role_id WHERE r.retired_at IS NULL
    ORDER BY r.is_system DESC, CASE r.role_id WHEN 'designer' THEN 0 WHEN 'client' THEN 1 WHEN 'developer' THEN 2 ELSE 3 END, r.role_id
  `).all().map(row => ({ ...row, isSystem: row.isSystem === 1, permissions: JSON.parse(String(row.permissions)) as unknown }));
  const adminCount = db.prepare("SELECT count(*) AS count FROM users WHERE state = 'active' AND global_role = 'Admin'").get()?.count;
  return { roles, adminCount };
}

export function saveRole(db: DatabaseSync, { roleId, name, description, permissions, version, actorId, now }: RoleCommand<'saveRole'>): boolean {
  if (roleId === 'admin') return false;
  const json = JSON.stringify([...permissions].sort());
  return inTransaction(db, () => {
    const result = version === null
      ? db.prepare(`INSERT INTO roles(role_id, name, description, permissions_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(role_id) DO NOTHING`).run(roleId, name, description ?? '', json, now, now)
      : db.prepare(`
          UPDATE roles SET name = CASE WHEN is_system = 1 THEN name ELSE ? END, permissions_json = ?,
            description = CASE WHEN is_system = 1 THEN description ELSE COALESCE(?, description) END,
            updated_at = ?, version = version + 1 WHERE role_id = ? AND version = ? AND retired_at IS NULL
        `).run(name, json, description ?? null, now, roleId, version);
    if (result.changes !== 1) return false;
    if (actorId) securityEvent(db, { entity: 'role', id: roleId, actorId, now, action: version === null ? 'role_created' : 'role_updated' });
    return true;
  });
}

export function deleteRole(db: DatabaseSync, { roleId, version, actorId }: RoleCommand<'deleteRole'>): boolean {
  const now = Date.now();
  return inTransaction(db, () => {
    const result = db.prepare(`
      UPDATE roles SET retired_at = ?, version = version + 1
      WHERE role_id = ? AND version = ? AND is_system = 0 AND retired_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM users WHERE default_project_role = role_id AND state = 'active')
        AND NOT EXISTS (SELECT 1 FROM project_members WHERE joined_role = role_id OR override_role = role_id)
        AND NOT EXISTS (SELECT 1 FROM invitations WHERE default_role = role_id AND revoked_at IS NULL AND used_at IS NULL AND expires_at > ?)
    `).run(now, roleId, version, now);
    if (result.changes !== 1) return false;
    if (actorId) securityEvent(db, { entity: 'role', id: roleId, actorId, now, action: 'role_retired' });
    return true;
  });
}
