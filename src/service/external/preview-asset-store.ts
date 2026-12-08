import type { DatabaseSync } from 'node:sqlite';
import { previewLeaseLifetimeMs } from '../../contracts/preview-lease.js';
import { inTransaction } from './auth-store.js';
import { observePreviewClock } from './preview-lease-clock.js';
import { previewDocumentDeadline, prunePreviewGrants } from './preview-grant-store.js';
import type { AccessCommand } from './project-protocol.js';

type AssetCommand = Extract<AccessCommand, { action:
 'readPreviewAssetLease' | 'savePreviewAssetLease' | 'openPreviewAssetLease' | 'releasePreviewAssetLease' | 'activePreviewIds' }>;

const recoveryLifetime = 15 * 60_000;

function prune(db: DatabaseSync, now: number, uptime: number) {
 db.prepare('DELETE FROM preview_asset_leases WHERE expires_at <= ? AND recover_until <= ? AND document_expires_at <= ?').run(now, now, uptime);
}

function saveLease(db: DatabaseSync, command: Extract<AssetCommand, { action: 'savePreviewAssetLease' }>, now: number): boolean {
 const { grant, leaseId, displayDigest, clock } = command;
 if (grant.kind !== 'render' || !grant.workingCopyId) return false;
 prune(db, now, clock.uptime);
 const expiresAt = now + previewLeaseLifetimeMs;
 const recoverUntil = now + recoveryLifetime;
 const documentDeadline = previewDocumentDeadline(db, grant.digest, clock.uptime, now);
 const owner = [leaseId, displayDigest, grant.digest, grant.credentialId];
 if (command.navigationFailed && db.prepare(`
  UPDATE preview_asset_leases SET expires_at = 0, recover_until = 0
  WHERE lease_id = ? AND display_digest = ? AND grant_digest = ? AND credential_id = ? AND opened = 0
 `).run(...owner).changes) return false;
 if (db.prepare(`
  UPDATE preview_asset_leases SET expires_at = ?, recover_until = ?
    WHERE lease_id = ? AND display_digest = ? AND grant_digest = ? AND credential_id = ?
      AND (opened = 1 AND recover_until > ? OR opened = 0 AND expires_at > ? AND ? > ?)
 `).run(expiresAt, recoverUntil, ...owner, now, now, documentDeadline ?? 0, clock.uptime).changes) return true;
 if (command.navigationFailed || documentDeadline === undefined) return false;
 return db.prepare(`
  INSERT INTO preview_asset_leases
    (lease_id, display_digest, grant_digest, credential_id, working_copy_id, render_id, grant_json, document_expires_at, expires_at, recover_until)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
  WHERE (SELECT count(*) FROM preview_asset_leases) < 8192
  ON CONFLICT(lease_id) DO NOTHING
 `).run(leaseId, displayDigest, grant.digest, grant.credentialId, grant.workingCopyId, grant.resourceId,
  JSON.stringify(grant), documentDeadline, expiresAt, recoverUntil).changes === 1;
}

function releaseLease(db: DatabaseSync, command: Extract<AssetCommand, { action: 'releasePreviewAssetLease' }>): null {
 // Keep the document's spent marker through its original bearer deadline.
 db.prepare(`
  UPDATE preview_asset_leases SET expires_at = 0, recover_until = 0
  WHERE lease_id = ? AND credential_id = ? AND working_copy_id = ? AND render_id = ?
    AND (display_digest = ? OR grant_digest = ?)
 `).run(command.leaseId, command.credentialId, command.workingCopyId, command.renderId,
  command.displayDigest ?? null, command.grantDigest ?? null);
 return null;
}

export function previewAssetStore(db: DatabaseSync, command: AssetCommand): unknown {
 if (command.action === 'releasePreviewAssetLease') return releaseLease(db, command);
 if (command.action === 'readPreviewAssetLease' && command.lookup.kind === 'read' &&
    !db.prepare('SELECT 1 FROM preview_asset_leases WHERE lease_id = ? AND grant_digest = ? AND render_id = ?')
     .get(command.leaseId, command.lookup.grantDigest, command.lookup.renderId)) return null;
 return inTransaction(db, () => {
  const { uptime } = command.clock;
  const now = observePreviewClock(db, command.clock);
  switch (command.action) {
   case 'activePreviewIds':
    prune(db, now, uptime);
    prunePreviewGrants(db, uptime, now);
    return db.prepare(`
     SELECT resource_id AS id FROM resource_grants WHERE access_kind IN ('render', 'capture-preview') AND preview_deadline > ?
     UNION SELECT render_id FROM preview_asset_leases WHERE opened = 1 AND expires_at > ?
    `).all(uptime, now).map(row => row.id);
   case 'readPreviewAssetLease': {
    db.prepare('UPDATE preview_asset_leases SET expires_at = 0 WHERE lease_id = ? AND expires_at > 0 AND expires_at <= ?').run(command.leaseId, now);
    const row = db.prepare(`
     SELECT grant_json, display_digest, opened FROM preview_asset_leases
     WHERE lease_id = ? AND (expires_at > ? AND (opened = 1 OR document_expires_at > ?)
      OR ? = 1 AND opened = 1 AND recover_until > ?)
    `).get(command.leaseId, now, uptime, command.lookup.kind === 'recover' ? 1 : 0, now);
    return row ? { grant: JSON.parse(String(row.grant_json)) as unknown, displayDigest: row.display_digest, opened: row.opened === 1 } : null;
   }
   case 'savePreviewAssetLease': return saveLease(db, command, now);
   case 'openPreviewAssetLease': {
    if (previewDocumentDeadline(db, command.grantDigest, uptime, now) === undefined) return false;
    return db.prepare(`
     UPDATE preview_asset_leases SET opened = 1
     WHERE lease_id = ? AND grant_digest = ? AND opened = 0 AND expires_at > ? AND document_expires_at > ?
    `).run(command.leaseId, command.grantDigest, now, uptime).changes === 1;
   }
  }
 });
}
