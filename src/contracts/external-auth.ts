import { z } from 'zod';
import { stripOrcaTabMarker, stripOrcaTabQueryMarker } from './orca-browser-context.js';

const publicDocumentPaths = new Set(['/login', '/invite', '/verify-email']);
const documentPaths = new Set(['/', '/oauth/authorize', '/device', ...publicDocumentPaths]);
const settingsPath = /^\/settings(?:\/[a-z0-9][a-z0-9_-]{0,63}){0,4}$/;

export function isExternalSettings(pathname: string): boolean {
  return settingsPath.test(pathname);
}

export function isExternalDocument(pathname: string): boolean {
  return documentPaths.has(pathname) || isExternalSettings(pathname);
}

export function isExternalPublicDocument(pathname: string): boolean {
  return publicDocumentPaths.has(pathname);
}

export function externalReturnPath(value: string): string | undefined {
  if (value.length > 4096 || /[\\\s\p{Cc}]/u.test(value)) return;
  const pathname = value.split(/[?#]/, 1)[0] ?? '';
  if (pathname === '/login' || !isExternalDocument(pathname)) return;
  return cleanReturnQuery(value);
}

function cleanReturnQuery(value: string): string {
  const hash = value.indexOf('#');
  const query = value.indexOf('?');
  if (query < 0 || hash >= 0 && query > hash) return value;
  const end = hash < 0 ? value.length : hash;
  return value.slice(0, query) + stripOrcaTabQueryMarker(value.slice(query, end)) + value.slice(end);
}

export function cleanExternalRoute(url: URL): URL {
  stripOrcaTabMarker(url);
  if (url.pathname !== '/login' || !url.searchParams.has('returnTo')) return url;
  const query = url.search.slice(1).split('&').map(segment => {
    const destination = new URLSearchParams('?' + segment).get('returnTo');
    if (destination === null) return segment;
    const clean = cleanReturnQuery(destination);
    return clean === destination ? segment : new URLSearchParams({ returnTo: clean }).toString();
  }).join('&');
  const search = '?' + query;
  if (search !== url.search) url.search = search;
  return url;
}

export function externalLoginPath(target: string): string {
  const path = externalReturnPath(target);
  if (!path) return '/login';
  const hash = path.indexOf('#');
  const destination = hash < 0 ? path : path.slice(0, hash);
  return `/login?returnTo=${encodeURIComponent(destination)}${hash < 0 ? '' : path.slice(hash)}`;
}

export const externalUserSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  globalRole: z.enum(['Admin', 'Member']),
});
export type ExternalUser = z.infer<typeof externalUserSchema>;

export const externalCsrfSchema = z.string().regex(/^[\w-]{43}$/);
export const externalAuthStateSchema = z.strictObject({
  user: externalUserSchema.nullable(),
  csrfToken: externalCsrfSchema,
});
export type ExternalAuthState = z.infer<typeof externalAuthStateSchema>;
export const externalSignedInStateSchema = externalAuthStateSchema.extend({ user: externalUserSchema });

export const externalLoginSchema = z.strictObject({
  email: z.string().max(512),
  password: z.string().max(1024),
  returnTo: z.string().max(4096).optional(),
});
