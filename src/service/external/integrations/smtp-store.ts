import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalError } from '../../../contracts/external.js';
import { smtpViewSchema, type SmtpView } from '../../../contracts/external-integrations.js';
import { inTransaction } from '../auth-store.js';
import type { IntegrationAction } from './protocol.js';
import type { IntegrationSecrets } from './secrets.js';

const secretId = 'smtp';
const rowSchema = z.strictObject({
  enabled: z.union([z.literal(0), z.literal(1)]),
  host: z.string().nullable(), port: z.number().nullable(), tlsPolicy: z.enum(['starttls', 'implicit']).nullable(),
  login: z.string().nullable(), sender: z.string().nullable(), secretId: z.literal(secretId).nullable(),
  version: smtpViewSchema.shape.version, verifiedAt: z.number().nullable(),
});

function config(db: DatabaseSync) {
  return rowSchema.parse(db.prepare(`
    SELECT enabled, host, port, tls_policy AS tlsPolicy, login, sender,
      secret_id AS secretId, verified_at AS verifiedAt, version FROM smtp_config WHERE singleton = 1
  `).get());
}

export function readSmtp(db: DatabaseSync): SmtpView {
  const row = config(db);
  const settings = row.host === null ? null : smtpViewSchema.shape.settings.parse({
    host: row.host, port: row.port, tlsPolicy: row.tlsPolicy, login: row.login, from: row.sender,
  });
  return { enabled: row.enabled === 1, version: row.version, hasSecret: row.secretId !== null,
    verification: row.verifiedAt === null ? 'unverified' : 'verified', settings };
}

export function smtpCredential(db: DatabaseSync, secrets: IntegrationSecrets | undefined, version: number): string | null {
  const row = config(db);
  if (row.version !== version || !row.secretId) return null;
  if (!secrets) throw externalError('external_account_key_unavailable');
  return secrets.read(row.secretId, 'smtp');
}

export function saveSmtp(db: DatabaseSync, secrets: IntegrationSecrets | undefined, { settings, version, now }: IntegrationAction<'saveSmtp'>): SmtpView | null {
  return inTransaction(db, () => {
    const row = config(db);
    if (row.version !== version) return null;
    if (!settings) {
      if (!row.enabled) return readSmtp(db);
      db.prepare('UPDATE smtp_config SET enabled = 0, version = version + 1 WHERE singleton = 1 AND version = ?').run(version);
    } else {
      const { host, port, tlsPolicy, login, from, secret } = settings;
      const sameLogin = row.host === host && row.port === port && row.login === login && row.tlsPolicy === tlsPolicy;
      if (login ? secret === undefined && (!sameLogin || !row.secretId) : secret !== undefined) return null;
      if (secret !== undefined) {
        if (!secrets) throw externalError('external_account_key_unavailable');
        secrets.write(secretId, 'smtp', secret);
      }
      db.prepare(`
        UPDATE smtp_config SET enabled = 1, host = ?, port = ?, tls_policy = ?, login = ?, sender = ?,
          secret_id = ?, verified_at = ?, version = version + 1 WHERE singleton = 1 AND version = ?
      `).run(host, port, tlsPolicy, login, from, login ? secretId : null, now, version);
      if (!login && row.secretId) db.prepare("DELETE FROM secret_values WHERE id = ? AND purpose = 'smtp'").run(secretId);
    }
    if (row.enabled) db.prepare(`
      UPDATE mail_outbox SET state = 'failed', envelope = NULL, last_error_code = 'transport_changed'
      WHERE transport_version = ? AND state IN ('queued', 'sending')
    `).run(version);
    return readSmtp(db);
  });
}
