import { constants } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer, type RequestListener, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import { connect, TLSSocket } from 'node:tls';
import { DesignError } from '../../contracts/design-error.js';
import { externalError, type ExternalOrigins, type ExternalTransportConfiguration } from '../../contracts/external.js';
import type { AcmeLifecycleOptions } from './acme.js';
import { certificateIsCurrent, inspectCertificate, type ExternalCertificate } from './certificate.js';
import { externalHttpTransport, type ExternalHttpTimeouts } from './http-transport.js';

const proxyCheckMs = 5 * 60_000;

export interface ExternalTlsHealth {
  mode: ExternalTransportConfiguration['mode'];
  certificateExpiresAt: string | null;
  previewCertificateExpiresAt: string | null;
}

interface TlsOptions {
  config: ExternalTransportConfiguration;
  origins: ExternalOrigins;
  stateDir: string;
  control: RequestListener;
  preview: RequestListener;
  signal: AbortSignal;
  bindHost?: string;
  challengePort?: number;
  acme?: AcmeLifecycleOptions;
  probe?: typeof probeProxyCertificate;
  timeouts?: ExternalHttpTimeouts;
}

function probeProxyCertificate(origin: URL, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const socket = connect({
      host: origin.hostname, port: Number(origin.port || 443), servername: origin.hostname, rejectUnauthorized: true,
    });
    const abort = () => socket.destroy();
    signal.addEventListener('abort', abort, { once: true });
    socket.setTimeout(3000, abort);
    socket.once('error', abort);
    let expiresAt: string | null = null;
    socket.once('secureConnect', () => {
      expiresAt = socket.getPeerX509Certificate()?.validToDate.toISOString() ?? null;
      socket.destroy();
    });
    socket.once('close', () => {
      signal.removeEventListener('abort', abort);
      resolve(expiresAt);
    });
  });
}

function monitorProxyCertificates(control: URL, preview: URL, signal: AbortSignal, probe: typeof probeProxyCertificate) {
  let dates: [string | null, string | null] = [null, null];
  let timer: NodeJS.Timeout | undefined;
  async function check(): Promise<void> {
    const [primary, frames] = await Promise.allSettled([probe(control, signal), probe(preview, signal)]);
    if (signal.aborted) return;
    dates = [primary.status === 'fulfilled' ? primary.value : null, frames.status === 'fulfilled' ? frames.value : null];
    timer = setTimeout(() => void check(), proxyCheckMs);
    timer.unref();
  }
  void check();
  return { dates: () => dates, close: () => clearTimeout(timer) };
}

function deny(response: Parameters<RequestListener>[1], status: number): void {
  response.writeHead(status, { 'Cache-Control': 'no-store' });
  response.end();
}

export async function startExternalTransport(options: TlsOptions): Promise<{ close(): Promise<void>; health(): ExternalTlsHealth }> {
  const { origins, config } = options;
  const control = new URL(origins.controlOrigin);
  const preview = new URL(origins.previewOrigin);
  const hosts = [control.hostname, preview.hostname] as const;
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const http = externalHttpTransport(options.timeouts);
  const { serverOptions } = http;
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  let active = false;
  let stopAcme: (() => Promise<void>) | undefined;
  let stopMonitor: (() => void) | undefined;
  let closing: Promise<void> | undefined;

  function close(): Promise<void> {
    closing ??= (async () => {
      active = false;
      controller.abort();
      stopMonitor?.();
      for (const socket of sockets) socket.destroy();
      await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
      await stopAcme?.();
    })();
    return closing;
  }

  async function listen(server: Server, host: string | undefined, port: number, purpose: string): Promise<void> {
    servers.push(server);
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    http.observe(server);
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          server.removeListener('error', failed);
          signal.removeEventListener('abort', aborted);
        };
        const failed = (error: Error) => { cleanup(); reject(error); };
        const aborted = () => failed(externalError('external_setup_interrupted'));
        if (signal.aborted) return aborted();
        server.once('error', failed);
        signal.addEventListener('abort', aborted, { once: true });
        server.listen({ host, port }, () => { cleanup(); resolve(); });
      });
    } catch {
      if (signal.aborted) throw externalError('external_setup_interrupted');
      throw new DesignError('external_listener_unavailable', `Could not bind the ${purpose} listener on port ${port}.`);
    }
  }

  const gate = (handler: RequestListener): RequestListener => http.listener((request, response) => {
    if (!active) return deny(response, 503);
    handler(request, response);
  });

  try {
    if (config.mode === 'proxy') {
      await listen(createHttpServer(serverOptions, gate(options.control)), '127.0.0.1', config.controlPort, 'control proxy upstream');
      await listen(createHttpServer(serverOptions, gate(options.preview)), '127.0.0.1', config.previewPort, 'preview proxy upstream');
      const monitor = monitorProxyCertificates(control, preview, signal, options.probe ?? probeProxyCertificate);
      stopMonitor = monitor.close;
      active = true;
      return { close, health: () => {
        const [certificateExpiresAt, previewCertificateExpiresAt] = monitor.dates();
        return { mode: 'proxy', certificateExpiresAt, previewCertificateExpiresAt };
      } };
    }
    const now = options.acme?.now ?? Date.now;
    const host = options.bindHost;
    let current: () => ExternalCertificate | undefined;
    let scheduleRenewal: (() => void) | undefined;
    if (config.mode === 'pem') {
      let certificate: ExternalCertificate;
      try {
        const [cert, key] = await Promise.all([readFile(config.certFile, 'utf8'), readFile(config.keyFile, 'utf8')]);
        certificate = inspectCertificate({ cert, key }, hosts);
        if (!certificateIsCurrent(certificate, now())) throw externalError('external_tls_invalid');
      } catch { throw externalError('external_tls_invalid'); }
      current = () => certificate;
    } else {
      const { createAcmeLifecycle } = await import('./acme.js');
      const acme = createAcmeLifecycle({ ...options.acme, stateDir: options.stateDir, hosts, signal, email: config.email });
      stopAcme = acme.close;
      await listen(createHttpServer(serverOptions, http.listener(acme.handleChallenge)), host, options.challengePort ?? 80, 'ACME HTTP-01');
      await acme.initialize();
      current = acme.current;
      scheduleRenewal = acme.schedule;
    }
    const server = createHttpsServer({ ...serverOptions, minVersion: 'TLSv1.2',
      secureOptions: constants.SSL_OP_NO_TICKET, handshakeTimeout: 10_000,
      SNICallback(name, callback) {
        const certificate = current();
        if (hosts.some(allowed => allowed === name) && certificate && certificateIsCurrent(certificate, now())) {
          callback(null, certificate.context);
        } else callback(externalError('external_tls_invalid'));
      },
    }, gate((request, response) => {
      const sni = request.socket instanceof TLSSocket ? request.socket.servername : undefined;
      if (sni === control.hostname && request.headers.host === control.host) return options.control(request, response);
      if (sni === preview.hostname && request.headers.host === preview.host) return options.preview(request, response);
      deny(response, 421);
    }));
    await listen(server, host, Number(control.port || 443), 'public HTTPS');
    active = true;
    scheduleRenewal?.();
    return { close, health: () => {
      const expiresAt = current()?.expiresAt;
      const iso = expiresAt === undefined ? null : new Date(expiresAt).toISOString();
      return { mode: config.mode, certificateExpiresAt: iso, previewCertificateExpiresAt: iso };
    } };
  } catch (error) {
    await close();
    throw error;
  }
}
