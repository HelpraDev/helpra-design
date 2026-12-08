import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../auth-store.js';
import { decide, prepareBrowser, redeemCode } from './authorize.js';
import { deviceCodeKey, pollDevice, prepareDevice, startDevice } from './device.js';
import { authenticateCredential, revokeNative, rotateRefresh } from './grants.js';
import { createPat, listCredentials, revokePersonalCredential } from './pat.js';
import type { OAuthCommand } from './protocol.js';

function prune(db: DatabaseSync, now: number): void {
  db.prepare('DELETE FROM oauth_requests WHERE expires_at <= ?').run(now);
  db.prepare('DELETE FROM device_codes WHERE expires_at <= ?').run(now);
  db.prepare("DELETE FROM oauth_tokens WHERE kind = 'access' AND expires_at <= ?").run(now);
  // The history of consumed refresh tokens is needed until the entire device grant expires.
  db.prepare('DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM device_grants WHERE expires_at <= ?)').run(now);
  db.prepare('DELETE FROM auth_limits WHERE expires_at <= ?').run(now);
}

export function createOAuthStore(db: DatabaseSync, stateDir: string) {
  const deviceKey = deviceCodeKey(stateDir);
  let pruneAfter = 0;
  return async (input: OAuthCommand) => {
    if (input.now >= pruneAfter) {
      inTransaction(db, () => prune(db, input.now));
      pruneAfter = input.now + 60_000;
    }
    switch (input.action) {
      case 'authenticate': return authenticateCredential(db, input);
      case 'listPat': case 'listDevices': return listCredentials(db, input);
      case 'startDevice': {
        const key = await deviceKey();
        return inTransaction(db, () => startDevice(db, input, key));
      }
      case 'prepareDevice': {
        const key = await deviceKey();
        return inTransaction(db, () => prepareDevice(db, input, key));
      }
      case 'prepareBrowser': return inTransaction(db, () => prepareBrowser(db, input));
      case 'decide': return inTransaction(db, () => decide(db, input));
      case 'redeemCode': return inTransaction(db, () => redeemCode(db, input));
      case 'pollDevice': return inTransaction(db, () => pollDevice(db, input));
      case 'refresh': return inTransaction(db, () => rotateRefresh(db, input));
      case 'revoke': return inTransaction(db, () => revokeNative(db, input));
      case 'createPat': return inTransaction(db, () => createPat(db, input));
      case 'revokePat': case 'revokeDevice': return inTransaction(db, () => revokePersonalCredential(db, input));
    }
  };
}
