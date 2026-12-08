import { createServer } from 'node:net';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExternalHttp } from '../../src/service/external/control-http.js';
import { openExternalStore, type ExternalStore } from '../../src/service/external/store.js';
import { startExternalTransport } from '../../src/service/external/tls.js';
import { fakeAcmeAuthority } from '../fixtures/external-acme.js';
import { controlHost, freePort, makeTestAuthority, previewHost, request } from '../fixtures/external-network.js';

let directory: string;
let stateDir: string;
let store: ExternalStore;
let controller: AbortController;
const healthPath = '/api/health';

function origins(port?: number) {
  const suffix = port ? `:${port}` : '';
  return { controlOrigin: `https://${controlHost}${suffix}`, previewOrigin: `https://${previewHost}${suffix}`, derivedPreview: true };
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-external-tls-'));
  stateDir = path.join(directory, 'state');
  store = await openExternalStore({ mode: 'external', stateDir });
  controller = new AbortController();
});
afterEach(async () => {
  try { await store.close(); } finally { await rm(directory, { recursive: true, force: true }); }
});

async function start(options: Pick<Parameters<typeof startExternalTransport>[0], 'config' | 'origins' | 'challengePort' | 'acme' | 'probe'>) {
  let transport: Awaited<ReturnType<typeof startExternalTransport>> | undefined;
  const http = createExternalHttp({
    origins: options.origins, config: options.config, store, health: () => transport?.health(),
  });
  try {
    transport = await startExternalTransport({ ...options, ...http, stateDir, bindHost: '127.0.0.1', signal: controller.signal });
    return { ...transport, close: async () => { http.close(); await transport?.close(); } };
  } catch (error) {
    http.close();
    throw error;
  }
}

describe('external HTTPS', () => {
  it('uses two exact loopback upstreams and reports the proxy certificate expirations', async () => {
    const [controlPort, previewPort] = await Promise.all([freePort(), freePort()]);
    const probe = vi.fn(async (origin: URL) => origin.hostname === controlHost ? '2027-01-01T00:00:00.000Z' : '2027-02-01T00:00:00.000Z');
    const service = await start({
      origins: origins(), config: { mode: 'proxy', controlPort, previewPort, trustProxyClientIp: true }, probe,
    });
    try {
      const health = await request(controlPort, { path: healthPath, headers: { Host: controlHost } });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({ mode: 'external', tls: {
        mode: 'proxy', certificateExpiresAt: '2027-01-01T00:00:00.000Z', previewCertificateExpiresAt: '2027-02-01T00:00:00.000Z',
      } });
      expect(probe.mock.calls.map(([url]) => url.hostname).sort()).toEqual([controlHost, previewHost]);
      expect((await request(controlPort, { path: healthPath })).status).toBe(200);
      const head = await request(controlPort, { path: healthPath, method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.body).toBe('');
      expect((await request(controlPort, { path: healthPath, method: 'POST' })).status).toBe(403);
      expect((await request(controlPort, { path: healthPath + '?probe=1' })).status).toBe(403);
      expect((await request(controlPort, { path: '/login', method: 'HEAD' })).status).toBe(403);
      expect((await request(previewPort, { path: healthPath })).status).toBe(403);
      expect((await request(previewPort, { path: healthPath, headers: { Host: previewHost } })).status).toBe(404);
      expect((await request(controlPort, { path: healthPath, headers: { Host: previewHost, 'X-Forwarded-Host': controlHost } })).status).toBe(403);
      expect((await request(previewPort, { path: healthPath, headers: { Host: controlHost } })).status).toBe(403);
    } finally { await service.close(); }
  });

  it('closes the first upstream if the second port cannot bind', async () => {
    const [controlPort, previewPort] = await Promise.all([freePort(), freePort()]);
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => occupied.once('error', reject).listen(previewPort, '127.0.0.1', resolve));
    try {
      await expect(start({ origins: origins(), config: { mode: 'proxy', controlPort, previewPort, trustProxyClientIp: false } }))
        .rejects.toMatchObject({ code: 'external_listener_unavailable', message: `Could not bind the preview proxy upstream listener on port ${previewPort}.` });
      await expect(request(controlPort, { headers: { Host: controlHost } })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    } finally { await new Promise<void>(resolve => occupied.close(() => resolve())); }
  });

  it('requires a valid key and certificate for both names, then enforces SNI and Host together', async () => {
    const port = await freePort();
    const authority = await makeTestAuthority(directory);
    const oneHost = await authority.issue([controlHost]);
    const bothHosts = await authority.issue();
    for (const [certFile, keyFile] of [[oneHost.cert, oneHost.key], [bothHosts.cert, oneHost.key]] as const) {
      await expect(start({ origins: origins(port), config: { mode: 'pem', certFile, keyFile } }))
        .rejects.toMatchObject({ code: 'external_tls_invalid' });
      await expect(request(port, { headers: { Host: controlHost } })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    }
    const service = await start({ origins: origins(port), config: { mode: 'pem', certFile: bothHosts.cert, keyFile: bothHosts.key } });
    try {
      const probe = (sni: string, host: string) => request(port, {
        ca: authority.ca, servername: sni, path: healthPath, headers: { Host: `${host}:${port}` },
      });
      const control = await probe(controlHost, controlHost);
      expect(control.status).toBe(200);
      const expiry = service.health().certificateExpiresAt;
      expect(JSON.parse(control.body)).toMatchObject({ tls: { mode: 'pem', certificateExpiresAt: expiry, previewCertificateExpiresAt: expiry } });
      expect(Date.parse(expiry ?? '')).toBeGreaterThan(Date.now());
      expect((await probe(previewHost, previewHost)).status).toBe(404);
      expect((await probe(previewHost, controlHost)).status).toBe(421);
      expect((await probe(controlHost, previewHost)).status).toBe(421);
      await expect(probe('unknown.example.test', controlHost)).rejects.toThrow();
      await expect(probe('', controlHost)).rejects.toThrow();
    } finally { await service.close(); }
  });

  it('obtains and renews a SAN certificate over HTTP-01, preserving the installed certificate on failure', async () => {
    const [port, challengePort] = await Promise.all([freePort(), freePort()]);
    const authority = await makeTestAuthority(directory);
    const fixture = await fakeAcmeAuthority(authority, challengePort);
    let offset = 0;
    const config = { mode: 'acme' as const, email: 'operator@example.test' };
    const options = { origins: origins(port), challengePort, config,
      acme: { directoryUrl: fixture.directoryUrl, now: () => Date.now() + offset, checkIntervalMs: 100 },
    };
    const pending = start(options);
    void pending.catch(() => {});
    const tlsDir = path.join(stateDir, 'tls');
    const probe = () => request(port, {
      ca: authority.ca, servername: controlHost, path: healthPath, headers: { Host: `${controlHost}:${port}` },
    });
    let service: Awaited<typeof pending> | undefined;
    try {
      await vi.waitFor(() => expect(fixture.attempts()).toBe(1));
      expect((await request(challengePort, { path: healthPath, headers: { Host: controlHost } })).status).toBe(404);
      await expect(probe()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
      fixture.releaseOrder();
      service = await pending;
      expect(fixture.failure()).toBeUndefined();
      expect([...fixture.checks].sort()).toEqual([controlHost, previewHost]);
      const first = await probe();
      const firstExpiry = service.health().certificateExpiresAt;
      const certificateFile = path.join(tlsDir, 'certificate.json');
      const installed = await readFile(certificateFile);
      const accountFile = path.join(tlsDir, 'account.pem');
      const originalAccount = await readFile(accountFile);
      if (process.platform !== 'win32') {
        expect((await stat(tlsDir)).mode & 0o777).toBe(0o700);
        for (const file of [accountFile, certificateFile]) expect((await stat(file)).mode & 0o777).toBe(0o600);
      }
      fixture.rejectOrders(true);
      offset = 36 * 60 * 60_000;
      await vi.waitFor(() => expect(fixture.attempts()).toBeGreaterThan(1), { timeout: 8000 });
      expect(service.health().certificateExpiresAt).toBe(firstExpiry);
      expect((await probe()).certificate).toBe(first.certificate);
      expect(await readFile(certificateFile)).toEqual(installed);

      fixture.setValidityDays(6);
      fixture.rejectOrders(false);
      await vi.waitFor(() => expect(service?.health().certificateExpiresAt).not.toBe(firstExpiry), { timeout: 10_000 });
      const renewedExpiry = service.health().certificateExpiresAt;
      const renewed = await probe();
      expect(renewed.certificate).not.toBe(first.certificate);
      expect(JSON.parse(renewed.body)).toMatchObject({ tls: { mode: 'acme', certificateExpiresAt: renewedExpiry } });
      expect(await readFile(accountFile)).toEqual(originalAccount);
      expect(fixture.failure()).toBeUndefined();
      await service.close();
      service = await start(options);
      expect((await probe()).certificate).toBe(renewed.certificate);
      expect(service.health().certificateExpiresAt).toBe(renewedExpiry);
    } finally {
      controller.abort();
      fixture.releaseOrder();
      await (service ?? await pending.catch(() => undefined))?.close();
      await fixture.close();
    }
  });
});
