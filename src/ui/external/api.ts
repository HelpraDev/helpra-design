import { z } from "zod";
import { externalAuthStateSchema, externalReturnPath } from "../../contracts/external-auth.js";
import { protectedExternalFetch } from './session-transport.js';

const path = "/api/auth/session";
const errorResponse = z.object({ error: z.object({ code: z.string() }) });
const loginResponse = externalAuthStateSchema.extend({ returnTo: z.string().refine(externalReturnPath) });

export class ExternalAuthError extends Error {
  constructor(readonly code: string, readonly retryAfter: number | undefined = undefined, readonly status?: number) {
    super(code);
  }
}

export async function requestExternal<T>(path: string, schema: z.ZodType<T>, options?: RequestInit, protectedRoute = false): Promise<T> {
  const init = { ...options, credentials: 'same-origin', cache: 'no-store', redirect: 'error' } satisfies RequestInit;
  const response = await (protectedRoute ? protectedExternalFetch(path, init, new Headers(init.headers).get('X-CSRF-Token')) : fetch(path, init));
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok) return schema.parse(body);
  const result = errorResponse.safeParse(body);
  const seconds = Number(response.headers.get("Retry-After"));
  const fallback = response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : response.status === 404 ? 'missing_reference' : 'service_unavailable';
  throw new ExternalAuthError(result.data?.error.code ?? fallback, seconds > 0 ? seconds : undefined, response.status);
}

export function getExternalSession(signal?: AbortSignal) {
  return requestExternal(path, externalAuthStateSchema, { signal });
}

export function signInExternal(input: { email: string; password: string; returnTo?: string }, csrfToken: string) {
  return requestExternal(path, loginResponse, {
    method: "POST", body: JSON.stringify(input),
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
  });
}

export function signOutExternal(csrfToken: string) {
  return requestExternal(path, z.strictObject({ ok: z.literal(true) }), {
    method: "DELETE", body: "{}",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
  }, true);
}

export function recordExternalActivity(csrfToken: string): Promise<unknown> {
  return requestExternal('/api/auth/activity', z.strictObject({ ok: z.literal(true) }), {
    method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
  }, true);
}
