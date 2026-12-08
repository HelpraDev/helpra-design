import type { OutgoingHttpHeaders } from 'node:http';
import { z } from 'zod';
import type { AccountRole } from '../../src/contracts/external-account.js';
import { invitationIssuedSchema } from '../../src/contracts/external-account.js';
import { externalAuthStateSchema } from '../../src/contracts/external-auth.js';
import type { ExternalEditorFixture } from './external-editor.js';
import { admin } from './external-network.js';

export const adminPath = '/api/external/admin';
export const sessionPath = '/api/auth/session';
export const profilePath = '/api/external/me';
export const invitePath = '/api/external/invitations';
export const verifyPath = '/api/external/me/email-change';
export const matchVersion = (version: number) => ({ 'If-Match': `"${version}"` });

type RawResponse = Awaited<ReturnType<ExternalEditorFixture['raw']>>;

export function result<T>(response: Pick<RawResponse, 'status' | 'body'>, schema: z.ZodType<T>): T {
  if (response.status >= 300) throw new Error(`Account fixture request failed with HTTP ${response.status}`);
  return z.strictObject({ ok: z.literal(true), data: schema }).parse(JSON.parse(response.body) as unknown).data;
}
export function errorCode(response: RawResponse): string {
  return z.object({ error: z.object({ code: z.string() }) }).parse(JSON.parse(response.body) as unknown).error.code;
}

export function sessionHeaders(fixture: ExternalEditorFixture, response: RawResponse, accountRoute = true) {
  const state = accountRoute ? result(response, externalAuthStateSchema)
    : externalAuthStateSchema.extend({ returnTo: z.string().optional() }).parse(JSON.parse(response.body) as unknown);
  const cookie = response.headers['set-cookie']?.find(value => /^__Host-hd_ext_(session|login)=/.test(value))?.split(';')[0];
  if (!cookie) throw new Error('The test did not receive a browser cookie.');
  return { Cookie: cookie, Origin: fixture.controlOrigin, 'X-CSRF-Token': state.csrfToken };
}

export async function anonymous(fixture: ExternalEditorFixture) {
  return sessionHeaders(fixture, await fixture.raw(sessionPath), false);
}

export async function login(fixture: ExternalEditorFixture, email: string, password = admin.password) {
  return fixture.raw(sessionPath, await anonymous(fixture), 'POST', { email, password });
}

export async function issue(fixture: ExternalEditorFixture, owner: OutgoingHttpHeaders, email: string | null,
  role: AccountRole = { globalRole: 'Member', defaultRole: 'designer' }) {
  const response = await fixture.raw(adminPath + '/invitations', owner, 'POST', { ...role, email });
  const data = result(response, invitationIssuedSchema);
  const link = new URL(data.url);
  return { ...data, link, token: link.hash.slice(1) };
}

export async function accept(fixture: ExternalEditorFixture, token: string, email: string, name = 'Саша Ёлкин') {
  return fixture.raw(invitePath + '/accept', await anonymous(fixture), 'POST', { secret: token, email, name, password: admin.password });
}
