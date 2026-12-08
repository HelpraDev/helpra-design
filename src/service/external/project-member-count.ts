import type { DatabaseSync } from 'node:sqlite';

export const activeMemberships = `
  FROM project_members m JOIN users u ON u.id = m.user_id AND u.state = 'active'
`;

export const projectMemberCount = `(SELECT count(*) ${activeMemberships} WHERE m.project_key = p.project_key) AS memberCount`;

export function countProjectMembers(db: DatabaseSync, projectKey: string): number {
  const count = db.prepare(`SELECT count(*) AS memberCount ${activeMemberships} WHERE m.project_key = ?`).get(projectKey)?.memberCount;
  if (typeof count !== 'number') throw new Error('Invalid project member count.');
  return count;
}
