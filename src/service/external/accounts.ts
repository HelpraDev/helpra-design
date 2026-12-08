import { domainToASCII } from 'node:url';
import { z } from 'zod';
import { accountNameSchema } from '../../contracts/external-account.js';
import { DesignError } from '../../contracts/design-error.js';

export function externalEmail(value: string): { display: string; key: string } | undefined {
  const display = value.trim().normalize('NFC');
  const parts = display.split('@');
  const [local, host] = parts;
  if (parts.length !== 2 || !local || !host || !/^[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]+$/u.test(local) ||
      local.startsWith('.') || local.endsWith('.') || local.includes('..') || /[\\/:%[\]?#\s]/u.test(host)) return;
  const domain = domainToASCII(host).toLowerCase();
  if (!domain.includes('.') || !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  const key = `${local.toLowerCase().normalize('NFC')}@${domain}`;
  if (Buffer.byteLength(local) <= 64 && Buffer.byteLength(key) <= 254) return { display, key };
}

export function isExternalPassword(value: string): boolean {
  return value.length > 0 && !/\p{Cs}/u.test(value) && Buffer.byteLength(value) <= 1024;
}

export function isNewExternalPassword(value: string): boolean {
  return isExternalPassword(value) && Array.from(value).length >= 12;
}

export function requireEmail(value: string): { display: string; key: string } {
  const email = externalEmail(value);
  if (!email) throw new DesignError('invalid_email', 'Enter a valid email.');
  return email;
}

export const externalAdminInputSchema = z.strictObject({
  name: accountNameSchema,
  email: z.string().max(512).transform((value, ctx) => {
    const email = externalEmail(value);
    if (email) return email;
    ctx.addIssue({ code: 'custom', message: 'Invalid email.' });
    return z.NEVER;
  }),
  password: z.string().refine(isNewExternalPassword),
});
