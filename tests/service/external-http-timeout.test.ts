import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { controlHost, freePort, previewHost, request } from '../fixtures/external-network.js';
import { startExternalTransport } from '../../src/service/external/tls.js';
import { externalHttpTransport, type ExternalHttpTimeouts } from '../../src/service/external/http-transport.js';

const receiveIdleMs = 100;
const contextPath = '/api/operations/design_get_context';

test.each([false, true])('canvas deletion can outlast incoming socket inactivity (TLS = %s)', async tls => {
  const fx = await externalEditorFixture({ tls, timeouts: { receivingIdleTimeout: receiveIdleMs, responseIdleTimeout: 3000 } });
  try {
    const workspace = fx.editor.workspace;
    const save = workspace.ensureSnapshot.bind(workspace);
    const saveSpy = vi.spyOn(workspace, 'ensureSnapshot').mockImplementationOnce(async (...args) => {
      await delay(receiveIdleMs * 2);
      return save(...args);
    });
    const { headers } = await fx.session('admin');
    const summary = await fx.success('design_get_context', { workingCopyId: fx.a.workingCopyId, detail: 'summary' }, headers);
    const response = await fx.op('design_mutate_topology', { workingCopyId: fx.a.workingCopyId,
      expectedRevision: summary.contentRevision, operationId: 'delete-canvas', kind: 'delete', entity: 'canvas', id: 'canvas-admin' }, headers);
    expect(saveSpy).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect((await fx.success('design_list_trash', { workingCopyId: fx.a.workingCopyId }, headers)).items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ entityId: 'canvas-admin' })]));
  } finally { await fx.close(); }
});

test('a stalled operation disconnects at the active idle limit and logs once', async () => {
  const activeIdle = 400;
  const fx = await externalEditorFixture({ timeouts: { receivingIdleTimeout: receiveIdleMs, responseIdleTimeout: activeIdle } });
  const worker = new AbortController();
  const output = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { headers } = await fx.session('admin');
    vi.spyOn(fx.editor.workspace, 'getProjectRevision').mockImplementationOnce(async () => {
      await once(worker.signal, 'abort');
      throw new Error('private-worker-error');
    });
    const started = performance.now();
    await expect(fx.op('design_get_context', { workingCopyId: fx.a.workingCopyId, detail: 'summary' }, headers))
      .rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(activeIdle - 10);
    // Prove that a later unexpected exception cannot log the same request a second time.
    worker.abort();
    await fx.success('design_list_projects', {}, headers);
    expect(output).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual({
      event: 'external_http_timeout', method: 'POST', path: contextPath, status: null,
      code: 'response_idle_timeout', durationMs: expect.any(Number),
    });
  } finally { worker.abort(); output.mockRestore(); await fx.close(); }
});

async function partialRequest(port: number, input: string): Promise<string> {
  const socket = createConnection(port, '127.0.0.1');
  let data = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => { data += chunk; });
  socket.setTimeout(2500, () => socket.destroy(new Error('Server did not close the incomplete request')));
  const closed = once(socket, 'close');
  socket.write(input);
  await closed;
  return data;
}

test('native receipt deadlines still close incomplete headers and bodies with a sanitized signal', async () => {
  const [controlPort, previewPort] = await Promise.all([freePort(), freePort()]);
  const fx = await startExternalTransport({
    stateDir: '.', origins: { controlOrigin: 'https://' + controlHost, previewOrigin: 'https://' + previewHost, derivedPreview: true },
    config: { mode: 'proxy', controlPort, previewPort, trustProxyClientIp: false },
    signal: new AbortController().signal, probe: async () => null,
    // The parser deadlines run even though the socket still has idle time left.
    timeouts: { headersTimeout: 150, requestTimeout: 350, connectionsCheckingInterval: 25,
      receivingIdleTimeout: 1500, responseIdleTimeout: 2000, keepAliveTimeout: 50 },
    control: (incoming, response) => { incoming.on('end', () => response.end('complete')); incoming.resume(); },
    preview: (_incoming, response) => { response.writeHead(503).end(); },
  });
  const output = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const headers = await partialRequest(controlPort, 'POST ' + contextPath + '?private-query HTTP/1.1\r\nHost: ' + controlHost + '\r\n');
    expect(headers).toMatch(/^HTTP\/1\.1 408\b/u);
    const body = await partialRequest(controlPort, 'POST ' + contextPath + '?private-query HTTP/1.1\r\nHost: ' + controlHost +
      '\r\nContent-Length: 100\r\nCookie: private-cookie\r\nX-CSRF-Token: private-csrf\r\n\r\nprivate-body');
    expect(body).toMatch(/^HTTP\/1\.1 408\b/u);
    const preview = await request(previewPort, { path: '/p/private-preview-grant/design.html?private-query' });
    expect(preview.status).toBe(503);
    const started = performance.now();
    const keepAlive = await partialRequest(controlPort, 'GET /api/health HTTP/1.1\r\nHost: ' + controlHost + '\r\n\r\n');
    expect(keepAlive).toMatch(/^HTTP\/1\.1 200\b/u);
    expect(performance.now() - started).toBeLessThan(1800);
    expect(output.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'external_http_timeout', method: null, path: null, status: 408, code: 'request_receive_timeout', durationMs: expect.any(Number) },
      { event: 'external_http_timeout', method: 'POST', path: contextPath, status: 408, code: 'request_receive_timeout', durationMs: expect.any(Number) },
      { event: 'external_http_error', method: 'GET', path: '/p/*', status: 503, code: 'service_unavailable', durationMs: expect.any(Number) },
    ]);
  } finally { output.mockRestore(); await fx.close(); }
});

async function observedServer(handle: RequestListener, timeouts: ExternalHttpTimeouts) {
  const transport = externalHttpTransport(timeouts);
  const server = createServer(transport.serverOptions, transport.listener(handle));
  transport.observe(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture requires a TCP port.');
  return { server, port: address.port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test.each([true, false])('a stalled stream records status only when headers have reached the socket (flushed = %s)', async flushed => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fixture = await observedServer((_incoming, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (flushed) response.write(': heartbeat\n\n');
  }, { responseIdleTimeout: 150 });
  try {
    const wire = await partialRequest(fixture.port, 'GET /api/events?private-query HTTP/1.1\r\nHost: ' + controlHost + '\r\n\r\n');
    if (flushed) expect(wire).toMatch(/^HTTP\/1\.1 200\b/u);
    else expect(wire).toBe('');
    expect(output.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'external_http_timeout', method: 'GET', path: '/api/events', status: flushed ? 200 : null,
        code: 'response_idle_timeout', durationMs: expect.any(Number) },
    ]);
  } finally { output.mockRestore(); await fixture.close(); }
});

test('a reused socket reports idle receipt of the next partial request with a constant listener count', async () => {
  const listeners: number[][] = [];
  const output = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fixture = await observedServer((incoming, response) => {
    listeners.push([incoming.socket.listenerCount('timeout'), incoming.socket.listenerCount('data')]);
    response.end('healthy');
  }, { receivingIdleTimeout: 120, keepAliveTimeout: 1500, headersTimeout: 2000, requestTimeout: 2200 });
  const socket = createConnection(fixture.port, '127.0.0.1');
  socket.setTimeout(2500, () => socket.destroy(new Error('Server did not close the reused socket')));
  try {
    for (let count = 0; count < 5; count++) {
      const reply = once(socket, 'data');
      socket.write('GET /api/health HTTP/1.1\r\nHost: ' + controlHost + '\r\n\r\n');
      expect(String((await reply)[0])).toMatch(/^HTTP\/1\.1 200\b/u);
    }
    expect(listeners).toEqual(Array.from({ length: 5 }, () => [1, 1]));
    const closed = once(socket, 'close');
    socket.write('POST ' + contextPath + '?private-query HTTP/1.1\r\n');
    await closed;
    expect(await partialRequest(fixture.port, 'POST ' + contextPath + '?private-query HTTP/1.1\r\n')).toBe('');
    const received = { event: 'external_http_timeout', method: null, path: null, status: null,
      code: 'request_receive_timeout', durationMs: expect.any(Number) };
    expect(output.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      received, received,
    ]);
  } finally { socket.destroy(); output.mockRestore(); await fixture.close(); }
});

test('a parser timeout after an early 503 does not log or transmit a second response', async () => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fixture = await observedServer((_incoming, response) => response.writeHead(503).end(),
    { receivingIdleTimeout: 2000, requestTimeout: 2000, headersTimeout: 1000 });
  const connected = once(fixture.server, 'connection');
  const socket = createConnection(fixture.port, '127.0.0.1');
  try {
    const [upstream] = await connected;
    const reply = once(socket, 'data');
    socket.write('POST ' + contextPath + '?private-query HTTP/1.1\r\nHost: ' + controlHost + '\r\nContent-Length: 100\r\n\r\npartial');
    expect(String((await reply)[0])).toMatch(/^HTTP\/1\.1 503\b/u);
    const closed = once(socket, 'close');
    let trailing = '';
    socket.on('data', chunk => { trailing += String(chunk); });
    fixture.server.emit('clientError', Object.assign(new Error('private-parser-error'), { code: 'ERR_HTTP_REQUEST_TIMEOUT' }), upstream);
    await closed;
    expect(trailing).toBe('');
    expect(output.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'external_http_error', method: 'POST', path: contextPath, status: 503, code: 'service_unavailable', durationMs: expect.any(Number) },
    ]);
  } finally { socket.destroy(); output.mockRestore(); await fixture.close(); }
});
