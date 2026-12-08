import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './auth-store.js';
import { observePreviewClock, type PreviewClockSample } from './preview-lease-clock.js';
import type { ResourceGrant } from './project-protocol.js';

export function isPreviewGrant(kind: ResourceGrant['kind']): boolean {
 return kind === 'render' || kind === 'capture-preview' || kind === 'system';
}

export const resourceGrantColumns = `digest, owner_id AS userId, credential_ref AS credentialId, credential_kind AS credentialKind, audience,
 auth_epoch AS authEpoch, project_key AS projectKey, wc_id AS workingCopyId, acl_version AS aclVersion, visibility_version AS visibilityVersion,
 access_kind AS kind, resource_id AS resourceId, operation, system_id AS systemId, revision, expires_at AS expiresAt`;

export function previewDocumentDeadline(db: DatabaseSync, digest: string, uptime: number, now: number): number | undefined {
 const deadline = db.prepare('SELECT preview_deadline AS deadline FROM resource_grants WHERE digest = ?').get(digest)?.deadline;
 if (typeof deadline !== 'number') return;
 if (deadline > uptime) return deadline;
 db.prepare('UPDATE resource_grants SET preview_deadline = 0, preview_retired_at = ? WHERE digest = ? AND preview_retired_at IS NULL')
  .run(now, digest);
}

export function readPreviewGrant(db: DatabaseSync, digest: string, clock: PreviewClockSample): unknown {
 const grant = db.prepare(`SELECT ${resourceGrantColumns} FROM resource_grants WHERE digest = ? AND preview_deadline IS NOT NULL`).get(digest);
 if (!grant) return null;
 return inTransaction(db, () => {
  const now = observePreviewClock(db, clock);
  return previewDocumentDeadline(db, digest, clock.uptime, now) === undefined ? 'expired' : grant;
 });
}

export function prunePreviewGrants(db: DatabaseSync, uptime: number, now: number): void {
 db.prepare('UPDATE resource_grants SET preview_deadline = 0, preview_retired_at = ? WHERE preview_deadline <= ? AND preview_retired_at IS NULL')
  .run(now, uptime);
 db.prepare('DELETE FROM resource_grants WHERE preview_retired_at <= ?').run(now - 10 * 60_000);
}
