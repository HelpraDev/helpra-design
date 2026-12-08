import { mkdtemp, rm } from 'node:fs/promises';
import type { OutgoingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { externalAuthStateSchema, externalReturnPath } from '../../src/contracts/external-auth.js';
import { externalEmail, isExternalPassword } from '../../src/service/external/accounts.js';
import { sessionIdleMs, sessionLifetimeMs } from '../../src/service/external/auth-store.js';
import { initializeExternalAdmin } from '../../src/service/external/bootstrap.js';
import { createExternalHttp } from '../../src/service/external/control-http.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { openExternalStore, type ExternalStore } from '../../src/service/external/store.js';
import { startExternalTransport } from '../../src/service/external/tls.js';
import { admin, controlHost, freePort, previewHost, request, writeAdminFixture } from '../fixtures/external-network.js';

const origin = `https://${controlHost}`;
const previewOrigin = `https://${previewHost}`;
const origins = { controlOrigin: origin, previewOrigin, derivedPreview: true };
const authPath = '/api/auth/session';
let directory: string;
let stateDir: string;
let store: ExternalStore;
let port: number;
let previewPort: number;
let transport: Awaited<ReturnType<typeof startExternalTransport>>;
let http: ReturnType<typeof createExternalHttp>;

async function start(trustProxyClientIp = false): Promise<void> {
  store = await openExternalStore({ mode: 'external', stateDir, origins });
  const config = { mode: 'proxy' as const, controlPort: port, previewPort, trustProxyClientIp };
  http = createExternalHttp({ origins, store, config, health: () => transport?.health() });
  transport = await startExternalTransport({
    ...http, origins, config, stateDir, signal: new AbortController().signal, probe: async () => null,
  });
}

async function restart(trustProxyClientIp = false): Promise<void> {
  await transport.close();
  http.close();
  await store.close();
  await start(trustProxyClientIp);
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-external-auth-'));
  stateDir = path.join(directory, 'state');
  [port, previewPort] = await Promise.all([freePort(), freePort()]);
  const initialize = await openExternalStore({ mode: 'external', stateDir, origins });
  try {
    await initializeExternalAdmin(initialize, { required: true, adminFile: await writeAdminFixture(directory), signal: new AbortController().signal });
  } finally { await initialize.close(); }
  await start();
});
afterEach(async () => {
  try { await transport?.close(); await store?.close(); }
  finally { http?.close(); await rm(directory, { recursive: true, force: true }); }
});

function get(cookie?: string, headers?: OutgoingHttpHeaders) {
  return request(port, { path: authPath, headers: { Host: controlHost, Cookie: cookie, ...headers } });
}

function cookieValue(response: Awaited<ReturnType<typeof request>>, name: string): string {
  const value = response.headers['set-cookie']?.find(cookie => cookie.startsWith(name + '='));
  if (!value) throw new Error('Expected a fixture cookie.');
  expect(value).toContain('; Path=/; HttpOnly; Secure; SameSite=Lax');
  expect(value).not.toMatch(/; Domain=/i);
  return value.split(';')[0] ?? '';
}

async function challenge(cookie?: string) {
  const response = await get(cookie);
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  const state = externalAuthStateSchema.parse(JSON.parse(response.body));
  expect(state.user).toBeNull();
  return { token: state.csrfToken, cookie: cookieValue(response, '__Host-hd_ext_login') };
}

function mutate(method: 'POST' | 'DELETE', body: unknown, csrf: { token: string; cookie: string }, headers?: OutgoingHttpHeaders) {
  return request(port, { path: authPath, method, body: JSON.stringify(body), headers: {
    Host: controlHost, Origin: origin, Cookie: csrf.cookie, 'X-CSRF-Token': csrf.token, 'Content-Type': 'application/json', ...headers,
  } });
}

const validInput = { email: admin.email, password: admin.password };

describe('external browser authentication', () => {
  it('isolates the browser session and issues no session for legacy credentials or invalid request boundaries', async () => {
    const csrf = await challenge();
    for (const headers of [
      { Host: previewHost }, { Origin: previewOrigin }, { Origin: undefined },
      { 'X-CSRF-Token': 'x'.repeat(43) }, { 'X-CSRF-Token': [csrf.token, csrf.token] },
      { 'Sec-Fetch-Site': 'same-site' }, { Cookie: csrf.cookie + '; ' + csrf.cookie },
    ]) {
      const response = await mutate('POST', validInput, csrf, headers);
      expect(response.status).toBe(403);
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    expect((await mutate('POST', validInput, csrf, { 'Content-Type': 'text/plain' })).status).toBe(400);
    expect((await mutate('POST', { ...validInput, password: 'x'.repeat(9000) }, csrf)).status).toBe(400);
    expect((await mutate('POST', { ...validInput, returnTo: 'https://elsewhere.example.test/' }, csrf)).status).toBe(400);
    expect((await get(undefined, { Authorization: 'Bearer fixture-owner-token' })).status).toBe(401);
    expect((await mutate('POST', validInput, csrf, { Authorization: 'Bearer fixture-owner-token' })).status).toBe(401);
    expect((await request(previewPort, { path: authPath, headers: { Host: previewHost } })).status).toBe(404);
    expect((await request(previewPort, { path: authPath, headers: { Host: controlHost, 'X-Forwarded-Host': previewHost } })).status).toBe(403);
    for (const path of ['/api/auth/bootstrap', '/api/operations/design_list_projects', '/mcp', '/api/auth/session?token=fixture', '/unknown', '/logins', '/login/extra']) {
      expect((await request(port, { path, headers: { Host: controlHost } })).status).toBe(404);
    }
    const redirect = await request(port, { path: '/settings/profile?view=profile', headers: { Host: controlHost } });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe('/login?returnTo=%2Fsettings%2Fprofile%3Fview%3Dprofile');
  });

  it('rotates the anonymous challenge, persists only the session digest and revokes on logout across restarts', async () => {
    const csrf = await challenge();
    const result = await mutate('POST', { ...validInput, email: admin.email.toUpperCase(), returnTo: '/settings/profile' }, csrf);
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ user: { name: admin.name, globalRole: 'Admin' }, returnTo: '/settings/profile' });
    const token = JSON.parse(result.body).csrfToken;
    expect(token).not.toBe(csrf.token);
    const sessionCookie = cookieValue(result, '__Host-hd_ext_session');
    const secret = sessionCookie.slice(sessionCookie.indexOf('=') + 1);
    const db = new DatabaseSync(path.join(stateDir, 'design.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT digest, csrf_secret, idle_expires_at - created_at AS idle, expires_at - created_at AS absolute FROM browser_sessions').all())
        .toEqual([{ digest: secretDigest(secret), csrf_secret: token, idle: sessionIdleMs, absolute: sessionLifetimeMs }]);
    } finally { db.close(); }
    expect((await mutate('POST', validInput, csrf)).status).toBe(403);
    await restart();
    const current = await get(sessionCookie);
    expect(JSON.parse(current.body)).toMatchObject({ user: { name: admin.name }, csrfToken: token });
    expect((await mutate('DELETE', {}, { cookie: sessionCookie, token: csrf.token })).status).toBe(403);
    const logout = await mutate('DELETE', {}, { cookie: sessionCookie, token });
    expect(logout.status).toBe(200);
    expect(logout.headers['set-cookie']?.[0]).toContain('__Host-hd_ext_session=; Max-Age=0');
    expect((await get(sessionCookie)).body).toContain('"user":null');
  });

  it('uses the same login failure for unknown and known email and persists the rate limit', async () => {
    const unknown = await mutate('POST', { email: 'unknown@example.test', password: 'wrong' }, await challenge());
    expect(unknown.status).toBe(401);
    for (let index = 0; index < 5; index++) {
      const result = await mutate('POST', { ...validInput, password: 'wrong' }, await challenge());
      expect(result.status).toBe(401);
      expect(result.body).toBe(unknown.body);
      expect(result.headers['set-cookie']).toBeUndefined();
    }
    await restart();
    const blocked = await mutate('POST', { ...validInput, email: ` ${admin.email.toUpperCase()} ` }, await challenge());
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.headers['set-cookie']).toBeUndefined();
    const db = new DatabaseSync(path.join(stateDir, 'design.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT attempts FROM auth_limits ORDER BY attempts').all()).toEqual([{ attempts: 1 }, { attempts: 5 }, { attempts: 6 }]);
    } finally { db.close(); }
  });

  it('sanitizes the return destination from a direct login POST before echoing it', async () => {
    const returnTo = '/settings/profile?_helpraOrcaTab=copied&?foo=1&view=a%20b#section';
    const response = await mutate('POST', { ...validInput, returnTo }, await challenge());
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ returnTo: '/settings/profile??foo=1&view=a%20b#section' });
    expect(response.body).not.toContain('_helpraOrcaTab');
  });

  it.each([false, true])('accepts 35 successive proxy logins (trusted client IP: %s)', async (trustProxyClientIp) => {
    if (trustProxyClientIp) await restart(true);
    for (let index = 0; index < 35; index++) {
      const headers = trustProxyClientIp ? { 'X-Real-IP': '192.0.2.20' } : undefined;
      const result = await mutate('POST', validInput, await challenge(), headers);
      expect(result.status, `login ${index + 1}`).toBe(200);
    }
    const db = new DatabaseSync(path.join(stateDir, 'design.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM browser_sessions').get()).toEqual({ count: 35 });
      expect(db.prepare('SELECT COUNT(*) AS count FROM auth_limits').get()).toEqual({ count: 0 });
    } finally { db.close(); }
  });

  it('shares a durable failure budget when a reverse proxy supplies no usable client IP', async () => {
    await restart(true);
    for (let index = 0; index < 30; index++) {
      const headers = index % 3 === 0 ? undefined : index % 3 === 1
        ? { 'X-Forwarded-For': `192.0.2.${index + 1}` }
        : { 'X-Real-IP': ['192.0.2.20', '192.0.2.21'] };
      const result = await mutate('POST', { email: `unknown${index}@example.test`, password: 'wrong' }, await challenge(), headers);
      expect(result.status).toBe(401);
    }
    await restart(true);
    for (const email of ['another-unknown@example.test', admin.email]) {
      const blocked = await mutate('POST', { ...validInput, email }, await challenge());
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(blocked.headers['set-cookie']).toBeUndefined();
    }
    expect((await mutate('POST', validInput, await challenge(), { 'X-Real-IP': '192.0.2.20' })).status).toBe(200);
  });

  it('isolates network login failures between clients of a trusted loopback proxy', async () => {
    await restart(true);
    const first = { 'X-Real-IP': '192.0.2.20' };
    const second = { 'X-Real-IP': '192.0.2.21' };
    for (let index = 0; index < 30; index++) {
      const failure = await mutate('POST', { email: `unknown${index}@example.test`, password: 'wrong' }, await challenge(), first);
      expect(failure.status).toBe(401);
    }
    const blocked = await mutate('POST', validInput, await challenge(), first);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await mutate('POST', validInput, await challenge(), second)).status).toBe(200);

    const subject = { emailKey: admin.email, networkKey: secretDigest(first['X-Real-IP']) };
    expect(await store.beginLogin({ ...subject, now: Date.now() + 900_000 })).toMatchObject({ limited: false });
  });

  it('ignores network limits recorded before only failed logins were counted', async () => {
    const clientAddress = '192.0.2.20';
    const db = new DatabaseSync(path.join(stateDir, 'design.sqlite'));
    try {
      db.prepare('INSERT INTO auth_limits (key, attempts, expires_at) VALUES (?, 30, ?)').run(
        'login:network:' + secretDigest(clientAddress), Date.now() + 900_000,
      );
    } finally { db.close(); }
    await restart(true);
    expect((await mutate('POST', validInput, await challenge(), { 'X-Real-IP': clientAddress })).status).toBe(200);
  });

  it('expires idle and absolute sessions', async () => {
    const grant = await mutate('POST', validInput, await challenge());
    const first = cookieValue(grant, '__Host-hd_ext_session');
    const firstDigest = secretDigest(first.split('=')[1] ?? '');
    const now = Date.now();
    expect(await store.readSession({ digest: firstDigest, now: now + sessionIdleMs / 2 })).not.toBeNull();
    expect(await store.readSession({ digest: firstDigest, now: now + sessionIdleMs })).toBeNull();
    const renewed = await mutate('POST', validInput, await challenge());
    const digest = secretDigest(cookieValue(renewed, '__Host-hd_ext_session').split('=')[1] ?? '');
    const born = Date.now();
    for (let time = born; time < born + sessionLifetimeMs - 10_000; time += sessionIdleMs / 2) {
      expect(await store.readSession({ digest, now: time })).toMatchObject({ user: { name: admin.name } });
      expect(await store.touchSession({ digest, now: time })).toBe(true);
    }
    expect(await store.readSession({ digest, now: born + sessionLifetimeMs })).toBeNull();
  });
});

it('normalizes account names consistently and accepts Unicode passwords within the byte bound', () => {
  expect(externalEmail('  АДМИН+e\u0301@пример.рф ')).toEqual({ display: 'АДМИН+é@пример.рф', key: 'админ+é@xn--e1afmkfd.xn--p1ai' });
  expect(externalEmail('admin@localhost')).toBeUndefined();
  expect(isExternalPassword('🔒'.repeat(256))).toBe(true);
  expect(isExternalPassword('🔒'.repeat(257))).toBe(false);
  expect(isExternalPassword('\ud800')).toBe(false);
  for (const path of ['//elsewhere.test/', '/\\elsewhere.test/', 'https://elsewhere.test/', '/settings/../login', '/%2fsettings', '/login?returnTo=/device']) {
    expect(externalReturnPath(path)).toBeUndefined();
  }
  expect(externalReturnPath('/settings/profile?tab=team#current')).toBe('/settings/profile?tab=team#current');
});
