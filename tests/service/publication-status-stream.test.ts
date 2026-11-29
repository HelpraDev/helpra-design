import { createHash } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { PublicationPublisher } from '../../src/publication/publish.js';
import { publicationStatusFixture } from './publication-status-harness.js';

const configuredFetch: typeof fetch = async (url, init) => new Promise<Response>((resolve, reject) => {
 const outgoing = httpRequest(String(url), { method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)) }, incoming => {
  const chunks: Buffer[] = [];
  incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
  incoming.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: Object.fromEntries(Object.entries(incoming.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value ?? ''])) })));
  incoming.on('error', reject);
 });
 outgoing.on('error', reject); outgoing.end(typeof init?.body === 'string' ? init.body : undefined);
});

async function childMessage(child: ChildProcess, kind: string): Promise<unknown> {
 return new Promise((resolve, reject) => {
  const finish = (): void => { clearTimeout(timer); child.off('message', message); child.off('exit', exited); };
  const message = (value: unknown): void => { if (value && typeof value === 'object' && 'kind' in value && value.kind === kind) { finish(); resolve(value); } };
  const exited = (): void => { finish(); reject(new Error('gateway fixture exited')); };
  const timer = setTimeout(() => { finish(); reject(new Error('gateway fixture timed out')); }, 10000);
  child.on('message', message); child.once('exit', exited);
 });
}

// The publication host uses POSIX ownership and filesystem primitives.
test.runIf(process.platform !== 'win32')('real HTTP streams a 64 MiB resource unchanged while status is responsive', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'status-stream-'));
 const control = 'https://control.example.invalid', reader = 'r'.repeat(43), publisher = 'p'.repeat(43);
 let forwards = 0, produced = 0, beginStream = (): void => {}, releaseStream = (): void => {};
 const streaming = new Promise<void>(resolve => { beginStream = resolve; });
 const pause = new Promise<void>(resolve => { releaseStream = resolve; });
 const sent = createHash('sha256');
 const upstream = createServer((req, res) => {
  if (req.url === '/api/identity') { res.writeHead(503); res.end(); return; }
  forwards++;
  void (async () => {
   res.writeHead(200, { 'Content-Type': 'application/json' });
   const send = async (bytes: Buffer): Promise<void> => { produced += bytes.length; sent.update(bytes); if (!res.write(bytes)) await once(res, 'drain'); };
   await send(Buffer.from('{"jsonrpc":"2.0","id":7,"result":{"contents":[{"blob":"'));
   const raw = Buffer.alloc(49152, 0x5a), encoded = Buffer.from(raw.toString('base64'));
   await send(encoded); beginStream();
   let remaining = 64 * 1024 * 1024 - raw.length;
   let batches = 0;
   while (remaining > 0) {
    const count = Math.min(raw.length, remaining);
    await send(count === raw.length ? encoded : Buffer.from(raw.subarray(0, count).toString('base64')));
    remaining -= count;
    if (++batches % 4 === 0) await new Promise(resolve => setTimeout(resolve, 1));
   }
   await pause;
   await send(Buffer.from('"}]}}')); res.end();
  })().catch(() => res.destroy());
 });
 await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
 const address = upstream.address();
 if (!address || typeof address === 'string') throw new Error('fixture did not bind');
 const status = await publicationStatusFixture(root, () => `http://127.0.0.1:${address.port}`, control, reader, publisher);
 await status.close();
 const child = fork('tests/service/publication-gateway-child.ts', [], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, STATUS_FIXTURE_OPTIONS: JSON.stringify({ controlOrigin: control, mainOrigin: `http://127.0.0.1:${address.port}`, agentToken: reader, publisherToken: publisher, directories: status.directories }) } });
 const ready = z.object({ port: z.number() }).parse(await childMessage(child, 'ready'));
 const gatewayOrigin = `http://127.0.0.1:${ready.port}`;
 const client = new Client({ name: 'status-stream-test', version: '1' });
 try {
  const producer = new PublicationPublisher({ ...status.publish, gateway: { origin: gatewayOrigin, controlOrigin: control, publisherToken: publisher } });
  await producer.initialize();
  await producer.request({ operationId: 'stream', repository: 'example-org/design-assets', branch: 'dev', sourceCommit: 'a'.repeat(40), expected: { sourceCommit: 'b'.repeat(40), storeTreeDigest: `sha256:${'c'.repeat(64)}` } });
  await client.connect(new StreamableHTTPClientTransport(new URL(gatewayOrigin + '/mcp'), { fetch: configuredFetch, requestInit: { headers: { Host: new URL(control).host, Authorization: `Bearer ${publisher}` } } }));
  const started = performance.now();
  const began = childMessage(child, 'started'); child.send('start'); await began;
  const received = createHash('sha256'); let length = 0;
  const transfer = new Promise<void>((resolve, reject) => {
   const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'helpra-design://resources/test' } });
   const outgoing = httpRequest(gatewayOrigin + '/mcp', { method: 'POST', headers: { Host: new URL(control).host, Authorization: `Bearer ${publisher}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } }, response => {
    response.on('data', (bytes: Buffer) => { length += bytes.length; received.update(bytes); });
    response.once('end', resolve); response.once('error', reject);
   });
   outgoing.once('error', reject); outgoing.end(body);
  });
  await streaming;
  const statusStart = performance.now(), producedBeforeStatus = produced;
  const reply = await client.callTool({ name: 'design_get_publication_status', arguments: { operationId: 'stream' } });
  const latencyMs = performance.now() - statusStart;
  expect(reply.isError).toBe(false); expect(latencyMs).toBeLessThan(15000);
  expect(produced).toBeGreaterThan(producedBeforeStatus);
  releaseStream(); await transfer;
  const reported = childMessage(child, 'report'); child.send('report');
  const memory = z.object({ baseline: z.number(), peak: z.number(), cpuMicros: z.number() }).parse(await reported);
  expect(forwards).toBe(1); expect(length).toBeGreaterThan(85 * 1024 * 1024);
  expect(received.digest('hex')).toEqual(sent.digest('hex'));
  console.log(JSON.stringify({ fixture: 'local-real-http', responseBytes: length, statusMs: Math.round(latencyMs), gatewayPeakRssBytes: memory.peak, gatewayRssDeltaBytes: memory.peak - memory.baseline, gatewayCpuMicros: memory.cpuMicros, totalMs: Math.round(performance.now() - started) }));
 } finally {
  releaseStream(); await client.close();
  child.send('stop');
  const killer = setTimeout(() => child.kill('SIGKILL'), 5000);
  if (child.exitCode === null) await once(child, 'exit');
  clearTimeout(killer);
  await new Promise<void>(resolve => upstream.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
 }
}, 60000);

test.runIf(process.platform !== 'win32')('a mixed batch is forwarded unchanged exactly once', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'status-batch-'));
 let forwards = 0, received = '';
 const upstream = createServer((req, res) => {
  forwards++;
  req.setEncoding('utf8'); req.on('data', chunk => { received += chunk; });
  req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); });
 });
 await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
 const address = upstream.address();
 if (!address || typeof address === 'string') throw new Error('fixture did not bind');
 const control = 'https://control.example.invalid', token = 'p'.repeat(43);
 const fixture = await publicationStatusFixture(root, () => `http://127.0.0.1:${address.port}`, control, 'r'.repeat(43), token);
 try {
  const body = JSON.stringify([
   { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'design_get_publication_status', arguments: { operationId: 'batch' } } },
   { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'design_publish_changes', arguments: {} } },
  ]);
  const response = await configuredFetch(fixture.statusOrigin + '/mcp', { method: 'POST', headers: { Host: new URL(control).host, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body });
  expect(response.status).toBe(200); expect(await response.text()).toBe('[]');
  expect(forwards).toBe(1); expect(received).toBe(body);
 } finally {
  await fixture.close(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
 }
}, 10000);

test.runIf(process.platform !== 'win32')('absolute and network-path targets never reach an attacker upstream', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'status-target-'));
 let received = 0;
 const attacker = createServer((_req, res) => { received++; res.end(); });
 await new Promise<void>(resolve => attacker.listen(0, '127.0.0.1', resolve));
 const address = attacker.address();
 if (!address || typeof address === 'string') throw new Error('fixture did not bind');
 const control = 'https://control.example.invalid', token = 'p'.repeat(43);
 const fixture = await publicationStatusFixture(root, () => 'http://127.0.0.1:1', control, 'r'.repeat(43), token);
 try {
  for (const target of [`http://127.0.0.1:${address.port}/mcp`, `//127.0.0.1:${address.port}/mcp`, `/\\127.0.0.1:${address.port}/mcp`]) {
   const status = await new Promise<number>((resolve, reject) => {
    const outgoing = httpRequest(fixture.statusOrigin, { method: 'POST', path: target, headers: { Host: new URL(control).host, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }, response => { response.resume(); response.once('end', () => resolve(response.statusCode ?? 0)); });
    outgoing.once('error', reject); outgoing.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
   });
   expect(status).toBe(400);
  }
  expect(received).toBe(0);
 } finally {
  await fixture.close(); await new Promise<void>(resolve => attacker.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
 }
}, 10000);

test.runIf(process.platform !== 'win32')('status remains responsive with 64 unfinished authorized request bodies', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'status-ingress-'));
 const control = 'https://control.example.invalid', token = 'p'.repeat(43);
 const fixture = await publicationStatusFixture(root, () => 'http://127.0.0.1:1', control, 'r'.repeat(43), token);
 const held: ReturnType<typeof httpRequest>[] = [];
 try {
  const producer = new PublicationPublisher({ ...fixture.publish, gateway: { origin: fixture.statusOrigin, controlOrigin: control, publisherToken: token } });
  await producer.initialize();
  await producer.request({ operationId: 'ingress', repository: 'example-org/design-assets', branch: 'dev', sourceCommit: 'a'.repeat(40), expected: { sourceCommit: 'b'.repeat(40), storeTreeDigest: `sha256:${'c'.repeat(64)}` } });
  await Promise.all(Array.from({ length: 64 }, () => new Promise<void>((resolve, reject) => {
   const outgoing = httpRequest(fixture.statusOrigin + '/mcp', { method: 'POST', headers: { Host: new URL(control).host, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': '1024' } });
   held.push(outgoing); outgoing.once('error', reject);
   outgoing.once('socket', socket => { if (socket.connecting) socket.once('connect', resolve); else resolve(); });
   outgoing.write('{');
  })));
  const started = performance.now(), value = await producer.status('ingress');
  expect(value.job.state).toBe('queued'); expect(performance.now() - started).toBeLessThan(15000);
 } finally {
  for (const outgoing of held) { outgoing.removeAllListeners('error'); outgoing.on('error', () => {}); outgoing.destroy(); }
  await fixture.close(); await rm(root, { recursive: true, force: true });
 }
}, 20000);

test.runIf(process.platform !== 'win32')('an allowed 10 MiB request reaches the configured upstream unchanged', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'status-request-'));
 const received = createHash('sha256'); let length = 0;
 const upstream = createServer((req, res) => {
  req.on('data', (chunk: Buffer) => { length += chunk.length; received.update(chunk); });
  req.on('end', () => { res.writeHead(200); res.end('ok'); });
 });
 await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
 const address = upstream.address();
 if (!address || typeof address === 'string') throw new Error('fixture did not bind');
 const control = 'https://control.example.invalid', token = 'p'.repeat(43);
 const fixture = await publicationStatusFixture(root, () => `http://127.0.0.1:${address.port}`, control, 'r'.repeat(43), token);
 try {
  const prefix = '{"jsonrpc":"2.0","id":1,"method":"example","params":{"text":"', suffix = '"}}';
  const body = prefix + 'x'.repeat(10 * 1024 * 1024 - prefix.length - suffix.length) + suffix;
  const response = await configuredFetch(fixture.statusOrigin + '/mcp', { method: 'POST', headers: { Host: new URL(control).host, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body });
  expect(await response.text()).toBe('ok');
  expect(length).toBe(10 * 1024 * 1024);
  expect(received.digest('hex')).toBe(createHash('sha256').update(body).digest('hex'));
 } finally {
  await fixture.close(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
 }
}, 20000);
