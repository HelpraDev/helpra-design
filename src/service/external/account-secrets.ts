import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import { externalError } from '../../contracts/external.js';
import type { ExternalKeyring } from './integrations/keyring.js';
import type { MailPurpose } from './account-protocol.js';

const encoded = /^[A-Za-z0-9_-]+$/;
const envelopeSchema = z.strictObject({
  version: z.literal(1), kid: z.string().length(32), nonce: z.string().length(16).regex(encoded),
  tag: z.string().length(22).regex(encoded), ciphertext: z.string().min(1).max(4096).regex(encoded),
});

export interface MailBinding {
  id: string;
  purpose: MailPurpose;
  subjectRef: string;
  recipient: string;
  transportVersion: number;
}

export class AccountSecrets {
  constructor(private readonly keys: ExternalKeyring) {}

  codeDigest(id: string, code: string, kid = this.keys.active): string {
    const key = this.keys.derive(kid, 'helpra external email code v1');
    const digest = createHmac('sha256', key).update(JSON.stringify([id, code])).digest('hex');
    return `${kid}:${digest}`;
  }

  matchesCode(id: string, code: string, saved: string): boolean {
    return timingSafeEqual(Buffer.from(saved), Buffer.from(this.codeDigest(id, code, saved.slice(0, 32))));
  }

  private aad(binding: MailBinding, kid: string): Buffer {
    return Buffer.from(JSON.stringify([1, kid, binding.id, binding.purpose, binding.subjectRef,
      binding.recipient, binding.transportVersion]));
  }

  protect(binding: MailBinding, content: string): string {
    const nonce = randomBytes(12);
    const kid = this.keys.active;
    const key = this.keys.derive(kid, 'helpra external mail v1');
    const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(this.aad(binding, kid));
    const ciphertext = Buffer.concat([cipher.update(content, 'utf8'), cipher.final()]);
    return JSON.stringify({ version: 1, kid, nonce: nonce.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') });
  }

  open(binding: MailBinding, envelope: string): string {
    try {
      const data = envelopeSchema.parse(JSON.parse(envelope) as unknown);
      const key = this.keys.derive(data.kid, 'helpra external mail v1');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(data.nonce, 'base64url'), { authTagLength: 16 });
      decipher.setAAD(this.aad(binding, data.kid)).setAuthTag(Buffer.from(data.tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(data.ciphertext, 'base64url')), decipher.final()]).toString('utf8');
    } catch (error) {
      if (error instanceof DesignError) throw error;
      throw externalError('external_secret_invalid');
    }
  }
}
