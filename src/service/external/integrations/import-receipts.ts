import type { DatabaseSync } from 'node:sqlite';
import type { GitImport, GitSourceKind } from '../../../contracts/external-integrations.js';
import { hashBytes } from '../../../project/paths.js';
import { orderedJson } from '../git/fingerprint.js';
import type { ImportActor } from './import-journal.js';
import type { IntegrationAction } from './protocol.js';

type Receipt = NonNullable<IntegrationAction<'registerGitProject'>['receipt']>;

export function importReceipt({ requestId, ...input }: GitImport, actor?: ImportActor): Receipt | undefined {
  if (requestId) return { actor: actor?.userId ?? 'local', requestId, fingerprint: hashBytes(orderedJson(input)) };
}

export function readImportReceipt(db: DatabaseSync, { actor, requestId }: IntegrationAction<'readGitImportReceipt'>) {
  return db.prepare('SELECT fingerprint, kind, target_id AS targetId FROM git_import_receipts WHERE actor = ? AND request_id = ?')
    .get(actor, requestId) ?? null;
}

export function saveImportReceipt(db: DatabaseSync, receipt: Receipt | undefined, kind: GitSourceKind, targetId: string) {
  if (receipt) db.prepare('INSERT INTO git_import_receipts(actor, request_id, fingerprint, kind, target_id) VALUES (?, ?, ?, ?, ?)')
    .run(receipt.actor, receipt.requestId, receipt.fingerprint, kind, targetId);
}
