import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { recentItemSchema } from '../../contracts/recents.js';
import { previewDocumentLifetimeMs } from '../../contracts/preview-lease.js';
import { inTransaction } from './auth-store.js';
import { deleteRole, listRoles, saveRole } from './roles.js';
import { securityEvent } from './security-events.js';
import { availableRole } from './person-record.js';
import { countProjectMembers } from './project-member-count.js';
import type { AccessCommand } from './project-protocol.js';
import { previewAssetStore } from './preview-asset-store.js';
import { continuousPreviewClock, observePreviewClock } from './preview-lease-clock.js';
import { isPreviewGrant, prunePreviewGrants, readPreviewGrant, resourceGrantColumns } from './preview-grant-store.js';

type Command<Action extends AccessCommand['action']> = Extract<AccessCommand, { action: Action }>;

function defaultRole(roleId: unknown, permissions: unknown) {
  return typeof roleId === 'string' ? { roleId, permissions: JSON.parse(String(permissions)) as unknown } : null;
}

function browserPrincipal(db: DatabaseSync, digest: string, now: number) {
  const row = db.prepare(`
    SELECT u.id, u.name, u.global_role AS globalRole, u.auth_epoch AS epoch, s.csrf_secret AS csrfToken,
      r.role_id AS roleId, r.permissions_json AS permissions
    FROM browser_sessions s JOIN users u ON u.id = s.user_id
    LEFT JOIN roles r ON r.role_id = u.default_project_role
    WHERE s.digest = ? AND s.revoked_at IS NULL AND s.epoch = u.auth_epoch AND u.state = 'active' AND u.recovery_required = 0
      AND s.idle_expires_at > ? AND s.expires_at > ?
  `).get(digest, now, now);
  if (!row) return null;
  const { epoch, csrfToken, roleId, permissions, ...user } = row;
  return { user, epoch, csrfToken, defaultRole: defaultRole(roleId, permissions) };
}

const targetQuery = `
    SELECT p.project_key AS projectKey, c.wc_id AS workingCopyId, c.portable_project_id AS portableProjectId,
      c.managed_locator AS managedLocator, p.acl_version AS aclVersion, p.visibility_version AS visibilityVersion, p.version, p.lifecycle,
      r.role_id AS roleId, r.permissions_json AS permissions, p.trash_id AS trashId, p.archived_at AS archivedAt
    FROM project_copies c JOIN projects p ON c.project_key = p.project_key
    LEFT JOIN project_members m ON m.project_key = p.project_key AND m.user_id = ?
    LEFT JOIN roles r ON r.role_id = COALESCE(m.override_role, m.joined_role)
    WHERE c.retired_at IS NULL AND p.lifecycle <> 'purged'`;

function targetRow(row: Record<string, unknown>) {
  return { ...row, permissions: JSON.parse(String(row.permissions ?? '[]')) as unknown };
}

function readTarget(db: DatabaseSync, { userId, target }: Command<'readTarget'>) {
  const row = 'workingCopyId' in target
    ? db.prepare(targetQuery + ' AND c.wc_id = ?').get(userId, target.workingCopyId)
    : db.prepare(targetQuery + ' AND c.project_key = ? ORDER BY c.is_primary DESC, c.wc_id LIMIT 1').get(userId, target.projectKey);
  return row ? targetRow(row) : null;
}

function registerCopy(db: DatabaseSync, input: Command<'registerCopy'>): boolean {
  return inTransaction(db, () => {
    const before = db.prepare('SELECT portable_project_id, managed_locator FROM project_copies WHERE wc_id = ?').get(input.workingCopyId);
    if (before) return before.portable_project_id === input.portableProjectId && before.managed_locator === input.managedLocator;
    registerCopyRow(db, input);
    return true;
  });
}

export function registerCopyRow(db: DatabaseSync, input: Command<'registerCopy'>, projectKey: string = randomUUID()): string {
  db.prepare('INSERT INTO projects(project_key, name) VALUES (?, ?)').run(projectKey, input.name);
  db.prepare('INSERT INTO project_copies(wc_id, project_key, portable_project_id, managed_locator) VALUES (?, ?, ?, ?)')
    .run(input.workingCopyId, projectKey, input.portableProjectId, input.managedLocator);
  if (input.member) {
    const member = setMembershipRow(db, { action: 'setMembership', projectKey, userId: input.member.userId,
      expectedVersion: null, overrideRole: input.member.roleId });
    if (member === null) throw new Error('Invalid project creator');
  }
  return projectKey;
}

function isActiveProject(db: DatabaseSync, projectKey: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM projects WHERE project_key = ? AND lifecycle = 'active'").get(projectKey));
}

function setMembershipRow(db: DatabaseSync, input: Command<'setMembership'>): number | null {
    const account = db.prepare("SELECT default_project_role AS role FROM users WHERE id = ? AND global_role = 'Member' AND state = 'active'")
      .get(input.userId);
    if (typeof account?.role !== 'string') return null;
    if (input.overrideRole && !availableRole(db, input.overrideRole)) return null;
    if (!isActiveProject(db, input.projectKey)) return null;
    const result = input.expectedVersion === null
      ? db.prepare(`INSERT INTO project_members(project_key, user_id, joined_role, override_role)
          VALUES (?, ?, ?, ?) ON CONFLICT(project_key, user_id) DO NOTHING`)
        .run(input.projectKey, input.userId, account.role, input.overrideRole)
      : db.prepare('UPDATE project_members SET override_role = ?, version = version + 1 WHERE project_key = ? AND user_id = ? AND version = ?')
        .run(input.overrideRole, input.projectKey, input.userId, input.expectedVersion);
    return result.changes === 1 ? (input.expectedVersion ?? 0) + 1 : null;
}

export function changeMembership(db: DatabaseSync, input: Command<'setMembership'>): number | null {
  const version = setMembershipRow(db, input);
  if (version && input.actorId) securityEvent(db, { entity: 'membership', id: `${input.projectKey}:${input.userId}`,
    action: input.expectedVersion === null ? 'membership_assigned' : 'membership_updated', actorId: input.actorId, now: Date.now() });
  return version;
}

function saveGrants(db: DatabaseSync, { grants, clock }: Command<'saveGrants'>): boolean {
  const now = clock.wall;
  return inTransaction(db, () => {
    db.prepare('DELETE FROM resource_grants WHERE preview_deadline IS NULL AND expires_at <= ?').run(now);
    if (grants.some(grant => isPreviewGrant(grant.kind))) prunePreviewGrants(db, clock.uptime, observePreviewClock(db, clock));
    const user = db.prepare("SELECT global_role FROM users WHERE id = ? AND auth_epoch = ? AND state = 'active' AND recovery_required = 0");
    const access = db.prepare(`
      SELECT m.user_id AS member FROM project_copies c JOIN projects p ON c.project_key = p.project_key
      LEFT JOIN project_members m ON m.project_key = p.project_key AND m.user_id = ?
      WHERE p.project_key = ? AND c.wc_id = ? AND c.retired_at IS NULL AND p.acl_version = ? AND p.visibility_version = ? AND p.lifecycle = ?
    `);
    if (grants.some(grant => {
      const owner = user.get(grant.userId, grant.authEpoch);
      if (!owner) return true;
      const issued = grant.previewIssued;
      if (isPreviewGrant(grant.kind)
        ? !issued || !continuousPreviewClock(issued, clock) || issued.uptime + previewDocumentLifetimeMs <= clock.uptime
        : grant.expiresAt <= now) return true;
      if (grant.credentialKind === 'browser' && browserPrincipal(db, grant.credentialId, now)?.user.id !== grant.userId) return true;
      if (grant.systemId && !db.prepare('SELECT 1 FROM design_systems WHERE system_id = ? AND archive_id IS NULL').get(grant.systemId)) return true;
      if (grant.projectKey === null) return !grant.systemId && owner.global_role !== 'Admin';
      const target = access.get(grant.userId, grant.projectKey, grant.workingCopyId, grant.aclVersion, grant.visibilityVersion,
        grant.kind === 'purge' ? 'archived' : 'active');
      return !target || (!target.member && owner.global_role !== 'Admin');
    })) return false;
    const put = db.prepare(`
      INSERT INTO resource_grants(digest, owner_id, credential_ref, credential_kind, audience, auth_epoch, project_key, wc_id,
        acl_version, visibility_version, access_kind, resource_id, operation, system_id, revision, expires_at, preview_deadline)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(digest) DO UPDATE SET expires_at = excluded.expires_at
        WHERE resource_grants.preview_deadline IS NULL AND excluded.preview_deadline IS NULL
    `);
    for (const g of grants) put.run(g.digest, g.userId, g.credentialId, g.credentialKind, g.audience, g.authEpoch,
      g.projectKey, g.workingCopyId, g.aclVersion, g.visibilityVersion, g.kind, g.resourceId, g.operation, g.systemId, g.revision, g.expiresAt,
      isPreviewGrant(g.kind) && g.previewIssued ? g.previewIssued.uptime + previewDocumentLifetimeMs : null);
    return true;
  });
}

export function projectStore(db: DatabaseSync, input: AccessCommand): unknown {
  switch (input.action) {
    case 'readBrowserPrincipal': return browserPrincipal(db, input.digest, input.now);
    case 'readUser': {
      const row = db.prepare(`SELECT u.id, u.name, u.global_role AS globalRole, u.auth_epoch AS epoch,
        r.role_id AS roleId, r.permissions_json AS permissions FROM users u LEFT JOIN roles r ON r.role_id = u.default_project_role
        WHERE u.id = ? AND u.state = 'active' AND u.recovery_required = 0`)
        .get(input.userId);
      if (!row) return null;
      const { epoch, roleId, permissions, ...user } = row;
      return { user, epoch, defaultRole: defaultRole(roleId, permissions) };
    }
    case 'readPasswordRecord': return db.prepare("SELECT password_record FROM users WHERE id = ? AND auth_epoch = ? AND state = 'active' AND recovery_required = 0")
      .get(input.userId, input.epoch)?.password_record ?? null;
    case 'listTargets': return db.prepare(targetQuery + ' ORDER BY c.wc_id').all(input.userId).map(targetRow);
    case 'readTarget': return readTarget(db, input);
    case 'registerCopy': return registerCopy(db, input);
    case 'setLifecycle': return db.prepare(`
      UPDATE projects SET lifecycle = ?, version = version + 1, acl_version = acl_version + 1,
        visibility_version = visibility_version + 1,
        trash_id = CASE WHEN ? = 'purged' THEN trash_id ELSE ? END, archived_at = ?
      WHERE project_key = ? AND version = ?
    `).run(input.lifecycle, input.lifecycle, input.lifecycle === 'archived' ? randomUUID() : null,
      input.lifecycle === 'archived' ? input.now : null, input.projectKey, input.version).changes === 1;
    case 'listPurgeCleanup': return db.prepare(`SELECT p.project_key AS projectKey, p.trash_id AS trashId, c.wc_id AS workingCopyId
      FROM projects p JOIN project_copies c ON c.project_key = p.project_key
      WHERE p.lifecycle = 'purged' AND p.trash_id IS NOT NULL AND c.retired_at IS NULL`).all();
    case 'completePurgeCleanup': return db.prepare("UPDATE projects SET trash_id = NULL WHERE project_key = ? AND trash_id = ? AND lifecycle = 'purged'")
      .run(input.projectKey, input.trashId).changes === 1;
    case 'renameProject': return db.prepare('UPDATE projects SET name = ?, version = version + 1 WHERE project_key = ? AND version = ?')
      .run(input.name, input.projectKey, input.version).changes === 1;
    case 'setMembership': return inTransaction(db, () => {
      const version = changeMembership(db, input);
      return version === null ? null : { version, memberCount: countProjectMembers(db, input.projectKey) };
    });
    case 'removeMembership': return inTransaction(db, () => {
      if (!isActiveProject(db, input.projectKey)) return 'missing_reference';
      const removed = db.prepare('DELETE FROM project_members WHERE project_key = ? AND user_id = ? AND version = ?')
        .run(input.projectKey, input.userId, input.expectedVersion).changes === 1;
      if (removed && input.actorId) securityEvent(db, { entity: 'membership', id: `${input.projectKey}:${input.userId}`,
        action: 'membership_removed', actorId: input.actorId, now: Date.now() });
      return removed ? { version: null, memberCount: countProjectMembers(db, input.projectKey) } : null;
    });
    case 'saveGrants': return saveGrants(db, input);
    case 'readGrant': return db.prepare(`
      SELECT ${resourceGrantColumns} FROM resource_grants WHERE digest = ? AND preview_deadline IS NULL AND expires_at > ?
    `).get(input.digest, input.now) ?? null;
    case 'readPreviewGrant': return readPreviewGrant(db, input.digest, input.clock);
    case 'readPreviewAssetLease':
    case 'savePreviewAssetLease':
    case 'openPreviewAssetLease':
    case 'releasePreviewAssetLease':
    case 'activePreviewIds': return previewAssetStore(db, input);
    case 'consumeGrant': return db.prepare('DELETE FROM resource_grants WHERE digest = ?').run(input.digest).changes === 1;
    case 'readUiState': {
      const select = 'SELECT wc_id AS workingCopyId, value FROM ui_state WHERE user_id = ? AND tab_key = ?';
      const rows = input.workingCopyId
        ? db.prepare(select + ' AND wc_id = ?').all(input.userId, input.tabKey, input.workingCopyId)
        : db.prepare(select).all(input.userId, input.tabKey);
      return rows.map(row => ({ workingCopyId: row.workingCopyId, value: JSON.parse(String(row.value)) as unknown }));
    }
    case 'saveUiState':
      db.prepare(`INSERT INTO ui_state(user_id, tab_key, wc_id, value) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id, tab_key, wc_id) DO UPDATE SET value = excluded.value`)
        .run(input.userId, input.tabKey, input.workingCopyId, JSON.stringify(input.value));
      return null;
    case 'readRecents': return db.prepare('SELECT value FROM user_recents WHERE user_id = ? AND json_valid(value) ORDER BY opened_at DESC, rowid DESC')
      .all(input.userId).flatMap(row => {
        const item = recentItemSchema.safeParse(JSON.parse(String(row.value)) as unknown);
        return item.success ? [item.data] : [];
      });
    case 'touchRecent': {
      const item = input.value;
      const scope = item.kind === 'canvas' ? item.workingCopyId : 'design-system';
      const target = item.kind === 'canvas' ? item.canvasId : item.systemId;
      db.prepare(`INSERT INTO user_recents(user_id, scope, target, value, opened_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id, scope, target) DO UPDATE SET value = excluded.value, opened_at = excluded.opened_at,
          rowid = (SELECT max(rowid) + 1 FROM user_recents)
        WHERE excluded.opened_at >= user_recents.opened_at`)
        .run(input.userId, scope, target, JSON.stringify(item), Date.parse(item.openedAt));
      return null;
    }
    case 'listRoles': return listRoles(db);
    case 'saveRole': return saveRole(db, input);
    case 'deleteRole': return deleteRole(db, input);
    case 'registerSystem': return db.prepare(`INSERT INTO design_systems (system_id, created_by_user_id)
      SELECT ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM design_system_reservations WHERE system_id = ? AND owner IS NOT ?
      ) ON CONFLICT(system_id) DO NOTHING`).run(input.systemId, input.userId, input.systemId, input.reservationOwner ?? null).changes === 1;
    case 'listSystemLifecycle': return db.prepare('SELECT system_id, archive_id, version FROM design_systems ORDER BY system_id').all()
      .map(row => [row.system_id, row.archive_id, row.version]);
    case 'readSystem': return db.prepare(`SELECT created_by_user_id AS createdByUserId, archive_id AS archiveId, version
      FROM design_systems WHERE system_id = ?`).get(input.systemId) ?? null;
    case 'archiveSystem': return db.prepare('UPDATE design_systems SET archive_id = ?, version = version + 1 WHERE system_id = ? AND version = ? AND archive_id IS NULL')
      .run(input.archiveId, input.systemId, input.version).changes === 1;
  }
}
