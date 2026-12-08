import type { DatabaseSync } from 'node:sqlite';
import { caseFold } from 'unicode-case-folding';
import { projectPageSize } from '../../contracts/external-account.js';
import type { AccountAction } from './account-protocol.js';
import { pageFrom } from './people.js';
import { activeMemberships, projectMemberCount } from './project-member-count.js';

const projectProjection = `
  SELECT p.project_key AS projectKey, c.wc_id AS workingCopyId, p.name
`;
const activeProjects = `
  FROM projects p JOIN project_copies c ON c.project_key = p.project_key AND c.is_primary = 1 AND c.retired_at IS NULL
`;

export function personProjects(db: DatabaseSync, { userId, offset }: AccountAction<'personProjects'>) {
  const account = db.prepare("SELECT global_role AS role FROM users WHERE id = ? AND state = 'active'").get(userId);
  if (!account) return null;
  const rows = account.role === 'Admin'
    ? db.prepare(`${projectProjection}, NULL AS roleId ${activeProjects}
        WHERE p.lifecycle = 'active' ORDER BY p.name, p.project_key LIMIT ? OFFSET ?`).all(projectPageSize + 1, offset)
    : db.prepare(`${projectProjection}, COALESCE(m.override_role, m.joined_role) AS roleId ${activeProjects}
        JOIN project_members m ON m.project_key = p.project_key AND m.user_id = ?
        WHERE p.lifecycle = 'active' ORDER BY p.name, p.project_key LIMIT ? OFFSET ?`).all(userId, projectPageSize + 1, offset);
  return pageFrom(rows, offset);
}

export function listAccessProjects(db: DatabaseSync, { offset, selectedProject }: AccountAction<'listAccessProjects'>) {
  return pageFrom(db.prepare(`${projectProjection}, ${projectMemberCount}
    ${activeProjects} WHERE p.lifecycle = 'active' ORDER BY (p.project_key = ?) DESC, p.name, p.project_key LIMIT ? OFFSET ?
  `).all(selectedProject ?? null, projectPageSize + 1, offset), offset);
}

export function projectMemberCounts(db: DatabaseSync, { userId, projectKeys }: AccountAction<'projectMemberCounts'>) {
  return db.prepare(`SELECT p.project_key AS projectKey, ${projectMemberCount}
    FROM projects p WHERE p.lifecycle = 'active' AND p.project_key IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM users WHERE id = ? AND state = 'active' AND global_role = 'Admin')
  `).all(JSON.stringify(projectKeys), userId);
}

export function listProjectMembers(db: DatabaseSync, { projectKey, offset }: AccountAction<'listProjectMembers'>) {
  if (!activeProject(db, projectKey)) return null;
  return pageFrom(db.prepare(`
    SELECT u.id, u.name, u.email_display AS email, m.joined_role AS joinedRole, m.override_role AS overrideRole, m.version
    ${activeMemberships} WHERE m.project_key = ? ORDER BY u.name, u.id LIMIT ? OFFSET ?
  `).all(projectKey, projectPageSize + 1, offset), offset);
}

function activeProject(db: DatabaseSync, projectKey: string) {
  return db.prepare("SELECT 1 FROM projects WHERE project_key = ? AND lifecycle = 'active'").get(projectKey);
}

export function installAccountSearch(db: DatabaseSync): void {
  db.function('helpra_fold', { deterministic: true, directOnly: true }, text => caseFold(String(text).normalize('NFC')));
}

export function findCandidates(db: DatabaseSync, { projectKey, offset, query }: AccountAction<'findCandidates'>) {
  if (!activeProject(db, projectKey)) return null;
  const search = caseFold(query.normalize('NFC'));
  return pageFrom(db.prepare(`
    SELECT u.id, u.name, u.email_display AS email, u.default_project_role AS defaultRole
    FROM users u WHERE u.state = 'active' AND u.global_role = 'Member'
      AND NOT EXISTS (SELECT 1 FROM project_members m WHERE m.project_key = ? AND m.user_id = u.id)
      AND (instr(helpra_fold(u.name), ?) > 0 OR instr(helpra_fold(u.email_display), ?) > 0 OR instr(u.email_key, ?) > 0)
    ORDER BY u.name, u.id LIMIT ? OFFSET ?
  `).all(projectKey, search, search, search, projectPageSize + 1, offset), offset);
}
