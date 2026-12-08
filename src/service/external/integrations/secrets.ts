import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalError } from '../../../contracts/external.js';
import type { ExternalKeyring } from './keyring.js';

const context = 'helpra external integration secret v1';
const secretRow = z.strictObject({
  id: z.string(), purpose: z.enum(['git_profile', 'smtp']), kid: z.string(),
  nonce: z.instanceof(Uint8Array), ciphertext: z.instanceof(Uint8Array), authTag: z.instanceof(Uint8Array),
  version: z.number().int().positive(),
});
type SecretRow = z.infer<typeof secretRow>;
type Purpose = SecretRow['purpose'];
const columns = 'id, purpose, kid, nonce, ciphertext, auth_tag AS authTag, version';
const batchSize = 32;

export class IntegrationSecrets {
  constructor(private readonly db: DatabaseSync, private readonly keys: ExternalKeyring, private readonly instanceId: string) {}

  private aad(id: string, purpose: Purpose, version: number, kid: string): Buffer {
    return Buffer.from(JSON.stringify([this.instanceId, purpose, id, version, kid]));
  }

  private encrypt(id: string, purpose: Purpose, version: number, secret: string) {
    const kid = this.keys.active;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.derive(kid, context), nonce)
      .setAAD(this.aad(id, purpose, version, kid));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return { kid, nonce, ciphertext, tag: cipher.getAuthTag() };
  }

  private decrypt(row: SecretRow): string {
    const key = this.keys.derive(row.kid, context);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, row.nonce, { authTagLength: 16 });
      decipher.setAAD(this.aad(row.id, row.purpose, row.version, row.kid)).setAuthTag(row.authTag);
      return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat([decipher.update(row.ciphertext), decipher.final()]));
    } catch {
      throw externalError('external_secret_invalid');
    }
  }

  read(id: string, purpose: Purpose): string {
    const row = this.db.prepare(`SELECT ${columns} FROM secret_values WHERE id = ? AND purpose = ?`).get(id, purpose);
    if (!row) throw externalError('external_secret_invalid');
    return this.decrypt(secretRow.parse(row));
  }

  write(id: string, purpose: Purpose, secret: string): void {
    const row = this.db.prepare('SELECT version FROM secret_values WHERE id = ? AND purpose = ?').get(id, purpose);
    if (typeof row?.version === 'number') return this.replace(id, purpose, row.version, secret);
    const { kid, nonce, ciphertext, tag } = this.encrypt(id, purpose, 1, secret);
    this.db.prepare('INSERT INTO secret_values(id, purpose, version, kid, nonce, ciphertext, auth_tag) VALUES (?, ?, 1, ?, ?, ?, ?)')
      .run(id, purpose, kid, nonce, ciphertext, tag);
  }

  private replace(id: string, purpose: Purpose, version: number, secret: string): void {
    const { kid, nonce, ciphertext, tag } = this.encrypt(id, purpose, version + 1, secret);
    const result = this.db.prepare(`
      UPDATE secret_values SET version = version + 1, kid = ?, nonce = ?, ciphertext = ?, auth_tag = ?
      WHERE id = ? AND purpose = ? AND version = ?
    `).run(kid, nonce, ciphertext, tag, id, purpose, version);
    if (result.changes !== 1) throw externalError('external_store_busy');
  }

  rotateBatch(): boolean {
    const rows = this.db.prepare(`SELECT ${columns} FROM secret_values WHERE kid <> ? ORDER BY id LIMIT ?`)
      .all(this.keys.active, batchSize).map(row => secretRow.parse(row));
    for (const row of rows) this.replace(row.id, row.purpose, row.version, this.decrypt(row));
    return rows.length > 0;
  }
}
