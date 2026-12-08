import { createHash, createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalError } from '../../../contracts/external.js';
import { readPrivateFile, writePrivateFile } from '../private-storage.js';

const filename = 'account-master.key';
const maxKeyringBytes = 128 * 1024;
const kid = z.string().regex(/^[a-f0-9]{32}$/u);
const keyBytes = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const keyringSchema = z.strictObject({
  version: z.literal(1), active: kid, rotating: z.boolean(), keys: z.record(kid, keyBytes),
});
type KeyringRecord = z.infer<typeof keyringSchema>;

function keyId(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

function decodeKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== value) throw externalError('external_storage_unsafe');
  return key;
}

function parseKeyring(value: string): KeyringRecord {
  if (keyBytes.safeParse(value).success) {
    const active = keyId(decodeKey(value));
    return { version: 1, active, rotating: false, keys: { [active]: value } };
  }
  try {
    const saved = keyringSchema.parse(JSON.parse(value) as unknown);
    if (saved.keys[saved.active] && Object.entries(saved.keys).every(([id, key]) => keyId(decodeKey(key)) === id)) return saved;
  } catch { /* Never expose the key file contents in diagnostics. */ }
  throw externalError('external_storage_unsafe');
}

export class ExternalKeyring {
  constructor(private readonly file: string, private record: KeyringRecord) {}

  get active(): string { return this.record.active; }
  get rotating(): boolean { return this.record.rotating; }

  derive(id: string, context: string): Buffer {
    const key = this.record.keys[id];
    if (!key) throw externalError('external_account_key_unavailable');
    return createHmac('sha256', decodeKey(key)).update(context).digest();
  }

  private async save(record: KeyringRecord): Promise<void> {
    const encoded = JSON.stringify(record);
    if (Buffer.byteLength(encoded) > maxKeyringBytes) throw externalError('external_storage_unsafe');
    await writePrivateFile(this.file, encoded);
    this.record = record;
  }

  async startRotation(): Promise<void> {
    if (this.rotating) return;
    const key = randomBytes(32);
    const active = keyId(key);
    await this.save({ ...this.record, active, rotating: true, keys: { ...this.record.keys, [active]: key.toString('base64url') } });
  }

  async finishRotation(): Promise<void> {
    await this.save({ ...this.record, rotating: false });
  }
}

export function externalKeySource(db: DatabaseSync, stateDir: string) {
  let cached: ExternalKeyring | undefined;
  return async (create: boolean): Promise<ExternalKeyring | undefined> => {
    if (cached) return cached;
    const file = path.join(stateDir, filename);
    const saved = await readPrivateFile(file, maxKeyringBytes);
    if (saved !== undefined) return cached = new ExternalKeyring(file, parseKeyring(saved));
    if (!create || db.prepare(`
      SELECT 1 FROM secret_values
      UNION ALL SELECT 1 FROM mail_outbox WHERE envelope IS NOT NULL OR resend_envelope IS NOT NULL
      UNION ALL SELECT 1 FROM email_changes WHERE state = 'old' AND expires_at > ?
      LIMIT 1
    `).get(Date.now())) return;
    const key = randomBytes(32);
    const active = keyId(key);
    // Keep a fresh one-key file compatible with W4. Rotation upgrades it atomically.
    await writePrivateFile(file, key.toString('base64url'));
    return cached = new ExternalKeyring(file, { version: 1, active, rotating: false, keys: { [active]: key.toString('base64url') } });
  };
}
export type ExternalKeySource = ReturnType<typeof externalKeySource>;
