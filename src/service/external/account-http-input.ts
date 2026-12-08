import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import { listSearchSchema } from '../../contracts/external-account.js';
import { sendJson } from '../http-json.js';
import { header, readAuthJson } from './request.js';

export async function accountInput<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const input = schema.safeParse(await readAuthJson(request));
  if (!input.success) throw new DesignError('invalid_input', 'Invalid account input.');
  return input.data;
}

export const emptyAccountBody = z.strictObject({});
export const unavailableAccount = () => new DesignError('missing_reference', 'Account resource unavailable.');
export const accountConflict = () => new DesignError('account_conflict', 'The account or link has changed.');
export const wrongInvitation = () => new DesignError('invalid_invitation', 'This invitation is unavailable.');
export const wrongVerification = () => new DesignError('invalid_email_link', 'This email verification link is unavailable.');
export function versionHeader(request: IncomingMessage): number {
  const value = header(request, 'if-match');
  if (value === undefined) throw new DesignError('precondition_required', 'If-Match is required.');
  const version = Number(/^"([1-9][0-9]*)"$/.exec(value)?.[1]);
  if (!Number.isSafeInteger(version)) throw new DesignError('invalid_input', 'Invalid version.');
  return version;
}

export function pageQuery(url: URL, searchable = false) {
  const offsets = url.searchParams.getAll('offset');
  const queries = url.searchParams.getAll('q');
  const count = offsets.length + (searchable ? queries.length : 0);
  const offset = offsets[0] ?? '0';
  const result = listSearchSchema.safeParse({ offset: Number(offset), query: queries[0] ?? '' });
  if (!/^\d+$/u.test(offset) || offsets.length > 1 || queries.length > 1 || count !== url.searchParams.size || !result.success) {
    throw new DesignError('invalid_input', 'Invalid pagination.');
  }
  return result.data;
}

export function expectNoQuery(url: URL): void {
  if (url.search) throw unavailableAccount();
}

export function sendAccount(response: ServerResponse, data: unknown, status = 200): void {
  sendJson(response, status, { ok: true, data });
}
