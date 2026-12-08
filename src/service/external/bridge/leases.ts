import type { DatabaseSync } from 'node:sqlite';
import { bridgeLeaseMs, bridgeScopes } from '../../../contracts/bridge.js';
import { activeCredentialScopes, authenticateCredential } from '../oauth/grants.js';
import { inTransaction } from '../auth-store.js';
import { advertisementSchema, leaseSchema, type BridgeAction, type BridgeIdentity, type BridgePeer, type DeliveryReport } from './protocol.js';

type InstallationKey = Pick<BridgePeer, 'ownerId' | 'installId'>;

const retiredCredentialReport = JSON.stringify({
  outcome: { status: 'failed', code: 'target_unavailable', retry: 'none' },
} satisfies DeliveryReport);

function credentialIsActive(db: DatabaseSync, identity: BridgeIdentity, now: number) {
  const grant = authenticateCredential(db, { action: 'authenticate', issuer: identity.origin, resource: 'bridge',
    digest: identity.credentialDigest, now, touch: false });
  return grant?.ownerId === identity.ownerId && grant.credentialRef === identity.credentialRef && bridgeScopes.every(scope => grant.scopes.includes(scope));
}

function settleRetiredReceipts(db: DatabaseSync, { ownerId, installId }: InstallationKey, now: number, activeRef: string | null): void {
  db.prepare(`
    UPDATE dispatch_receipts SET state = 'settled', updated_at = ?, external_receipt = ?
    WHERE owner_id = ? AND install_id = ? AND state = 'prepared' AND credential_ref IS NOT ?
  `).run(now, retiredCredentialReport, ownerId, installId, activeRef);
}

// The caller holds the write transaction for the lease or queue change.
export function settleStalePrepared(db: DatabaseSync, installation: InstallationKey, now: number): string | null {
  const { ownerId, installId } = installation;
  const row = db.prepare(`
    SELECT i.issuer AS origin, i.credential_ref AS credentialRef, s.credential_digest AS credentialDigest
    FROM bridge_installations i LEFT JOIN bridge_sessions s
      ON s.owner_id = i.owner_id AND s.install_id = i.install_id AND s.lease_expires > ?
    WHERE i.owner_id = ? AND i.install_id = ?
  `).get(now, ownerId, installId);
  if (!row) return null;
  const origin = String(row.origin), credentialRef = String(row.credentialRef);
  const live = typeof row.credentialDigest === 'string' &&
    credentialIsActive(db, { ownerId, origin, credentialRef, credentialDigest: row.credentialDigest }, now);
  // Prepared work can outlive its lease and the OAuth access token used by that lease.
  const scopes = live ? null : activeCredentialScopes(db, { ownerId, issuer: origin, credentialRef, resource: 'bridge', now });
  const active = live || (scopes !== null && bridgeScopes.every(scope => scopes.includes(scope)));
  settleRetiredReceipts(db, installation, now, active ? credentialRef : null);
  return live ? credentialRef : null;
}

export function checkLease(db: DatabaseSync, peer: BridgePeer, now: number) {
  if (!credentialIsActive(db, peer, now)) return null;
  const row = db.prepare(`
    SELECT s.session_id AS sessionId, s.generation, s.lease_expires AS leaseExpires
    FROM bridge_sessions s JOIN bridge_installations i USING (owner_id, install_id)
    WHERE s.owner_id = ? AND s.install_id = ? AND s.session_id = ? AND s.generation = ?
      AND s.lease_expires > ? AND s.credential_digest = ? AND i.credential_ref = ? AND i.issuer = ?
  `).get(peer.ownerId, peer.installId, peer.sessionId, peer.generation, now, peer.credentialDigest, peer.credentialRef, peer.origin);
  return row ? leaseSchema.parse(row) : null;
}

export function registerLease(db: DatabaseSync, input: BridgeAction<'register'>) {
  return inTransaction(db, () => {
    const { ownerId, installId, credentialRef, credentialDigest, origin, publicKey, deviceLabel, sessionId, now } = input;
    if (!credentialIsActive(db, input, now)) return null;
    const existing = db.prepare('SELECT * FROM bridge_installations WHERE owner_id = ? AND install_id = ?').get(ownerId, installId);
    if (existing && (existing.public_proof_key !== publicKey || existing.issuer !== origin)) return null;
    if (!existing && Number(db.prepare('SELECT count(*) AS total FROM bridge_installations WHERE owner_id = ?').get(ownerId)?.total) >= 64) return 'limit';
    if (Number(db.prepare('SELECT count(*) AS total FROM bridge_sessions WHERE owner_id = ? AND install_id <> ? AND lease_expires > ?')
      .get(ownerId, installId, now)?.total) >= 8) return 'limit';
    if (existing) settleRetiredReceipts(db, input, now, credentialRef);
    db.prepare(`
      INSERT INTO bridge_installations (owner_id, install_id, issuer, public_proof_key, credential_ref, device_label)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner_id, install_id) DO UPDATE SET credential_ref = excluded.credential_ref, device_label = excluded.device_label
    `).run(ownerId, installId, origin, publicKey, credentialRef, deviceLabel);
    const leaseExpires = now + bridgeLeaseMs;
    const result = db.prepare(`
      INSERT INTO bridge_sessions (owner_id, install_id, session_id, generation, credential_digest, lease_expires, last_seen)
      VALUES (?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT (owner_id, install_id) DO UPDATE SET session_id = excluded.session_id, generation = generation + 1,
        credential_digest = excluded.credential_digest, lease_expires = excluded.lease_expires, last_seen = excluded.last_seen
      RETURNING session_id AS sessionId, generation, lease_expires AS leaseExpires
    `).get(ownerId, installId, sessionId, credentialDigest, leaseExpires, now);
    db.prepare(`UPDATE dispatch_receipts SET state = 'unknown', updated_at = ?
      WHERE owner_id = ? AND install_id = ? AND state = 'started'`).run(now, ownerId, installId);
    return result;
  });
}

export function disconnectLease(db: DatabaseSync, { peer, now }: BridgeAction<'disconnect'>) {
  return inTransaction(db, () => {
    const { ownerId, installId, sessionId, generation } = peer;
    const result = db.prepare(`UPDATE bridge_sessions SET lease_expires = 0
      WHERE owner_id = ? AND install_id = ? AND session_id = ? AND generation = ?`).run(ownerId, installId, sessionId, generation);
    if (result.changes) {
      settleStalePrepared(db, peer, now);
      db.prepare(`UPDATE dispatch_receipts SET state = 'unknown', updated_at = ?
        WHERE owner_id = ? AND install_id = ? AND generation = ? AND state = 'started'`).run(now, ownerId, installId, generation);
    }
    return null;
  });
}

export function recoverLeases(db: DatabaseSync, { now }: BridgeAction<'recover'>) {
  return inTransaction(db, () => {
    db.exec('UPDATE bridge_sessions SET lease_expires = 0 WHERE lease_expires > 0');
    const queued = db.prepare("SELECT DISTINCT owner_id, install_id FROM dispatch_receipts WHERE state = 'prepared'").all();
    for (const row of queued) settleStalePrepared(db, { ownerId: String(row.owner_id), installId: String(row.install_id) }, now);
    db.prepare("UPDATE dispatch_receipts SET state = 'unknown', updated_at = ? WHERE state = 'started'").run(now);
    return null;
  });
}

export function heartbeat(db: DatabaseSync, { peer, targets, now }: BridgeAction<'heartbeat'>) {
  return inTransaction(db, () => {
    if (!checkLease(db, peer, now)) return null;
    const { ownerId, installId, sessionId, generation } = peer;
    const leaseExpires = now + bridgeLeaseMs;
    db.prepare('UPDATE bridge_sessions SET last_seen = ?, lease_expires = ? WHERE owner_id = ? AND install_id = ?')
      .run(now, leaseExpires, ownerId, installId);
    db.prepare('DELETE FROM bridge_targets WHERE owner_id = ? AND install_id = ?').run(ownerId, installId);
    const insert = db.prepare(`
      INSERT INTO bridge_targets (owner_id, install_id, provider, instance, target_ref, project_scope, project_key, wc_id,
        identity_digest, generation, target_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of targets) {
      const { target, project, identity } = row;
      insert.run(ownerId, installId, target.providerId, target.instanceId, target.targetRef, project?.projectKey ?? '',
        project?.projectKey ?? null, project?.workingCopyId ?? null, identity, generation, JSON.stringify(row));
    }
    return { sessionId, generation, leaseExpires };
  });
}

export function readPresence(db: DatabaseSync, { ownerId, origin, now }: BridgeAction<'presence'>) {
  const rows = db.prepare(`
    SELECT s.install_id AS installId, s.session_id AS sessionId, s.generation, s.lease_expires AS leaseExpires,
      s.last_seen AS lastSeen, s.credential_digest AS credentialDigest, i.credential_ref AS credentialRef, i.device_label AS deviceLabel
    FROM bridge_sessions s JOIN bridge_installations i USING (owner_id, install_id)
    WHERE s.owner_id = ? AND i.issuer = ? AND s.lease_expires > ? ORDER BY s.install_id
  `).all(ownerId, origin, now);
  const targets = db.prepare(`SELECT target_json AS target FROM bridge_targets
    WHERE owner_id = ? AND install_id = ? AND generation = ? ORDER BY provider, instance, target_ref, project_scope`);
  return rows.flatMap(row => {
    const peer = { ...row, ownerId, origin };
    const grant = authenticateCredential(db, { action: 'authenticate', issuer: origin, resource: 'bridge',
      digest: String(row.credentialDigest), now, touch: false });
    if (grant?.ownerId !== ownerId || grant.credentialRef !== row.credentialRef || !bridgeScopes.every(scope => grant.scopes.includes(scope))) return [];
    return [{ ...peer, targets: targets.all(ownerId, String(row.installId), Number(row.generation))
      .map(({ target }) => advertisementSchema.parse(JSON.parse(String(target)))) }];
  });
}
