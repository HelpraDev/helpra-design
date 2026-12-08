import type { DatabaseSync } from 'node:sqlite';
import { externalError } from '../../../contracts/external.js';
import { AccountSecrets } from '../account-secrets.js';
import { inTransaction } from '../auth-store.js';
import { rotateMailEnvelopes } from '../mail-outbox.js';
import type { ExternalKeySource } from './keyring.js';
import { IntegrationSecrets } from './secrets.js';

export async function rotateExternalKey(db: DatabaseSync, loadKeys: ExternalKeySource, instanceId: string): Promise<'pending' | 'complete'> {
  const keys = await loadKeys(true);
  if (!keys) throw externalError('external_account_key_unavailable');
  // Install both keys durably before writing any ciphertext with the new key.
  if (!keys.rotating) {
    await keys.startRotation();
    return 'pending';
  }
  const pending = inTransaction(db, () => new IntegrationSecrets(db, keys, instanceId).rotateBatch() ||
    rotateMailEnvelopes(db, new AccountSecrets(keys), keys.active));
  if (pending) return 'pending';
  await keys.finishRotation();
  return 'complete';
}
