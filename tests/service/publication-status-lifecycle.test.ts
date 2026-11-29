import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { expect, test } from 'vitest';
import { createService } from '../../src/service/index.js';
import { publicationStatusFixture } from './publication-status-harness.js';
import { serverFixture } from './server-harness.js';

// Keep the public Host while connecting only to disposable local listeners.
const configuredFetch: typeof fetch = async (url, init) => new Promise<Response>((resolve, reject) => {
 const outgoing = request(String(url), { method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)), signal: init?.signal ?? undefined }, incoming => {
  const chunks: Buffer[] = [];
  incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
  incoming.once('end', () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: Object.fromEntries(Object.entries(incoming.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value ?? ''])) })));
  incoming.once('error', reject);
 });
 outgoing.once('error', reject); outgoing.end(typeof init?.body === 'string' ? init.body : undefined);
});
const envelope = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });
async function status(client: Client): Promise<unknown> {
 const response = await client.callTool({ name: 'design_get_publication_status', arguments: { operationId: 'lifecycle' } });
 const reply = envelope.parse(response);
 const parsed: unknown = JSON.parse(reply.content.find(block => block.type === 'text')?.text ?? '{}');
 if (response.isError) expect(response.structuredContent).toBeUndefined();
 else expect(response.structuredContent).toEqual(parsed);
 return parsed;
}

// The publication host uses POSIX ownership and filesystem primitives.
test.runIf(process.platform !== 'win32')('discovery rejection, SDK legacy handshake, ping and status survive main stop and reconnect', async () => {
 const fixture = await serverFixture(), publisherToken = 'p'.repeat(43);
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 const gateway = await publicationStatusFixture(fixture.directory, () => service?.controlListenerOrigin ?? 'http://127.0.0.1:1', fixture.server.controlOrigin, fixture.agentToken, publisherToken);
 const clients: Client[] = [];
 const connect = async (token: string, capability: boolean): Promise<Client> => {
  const client = new Client({ name: 'publication-lifecycle-test', version: '1' });
  clients.push(client);
  const endpoint = new URL(gateway.statusOrigin + (capability ? `/mcp/a/${token}` : '/mcp'));
  const headers = { Host: new URL(fixture.server.controlOrigin).host, ...(!capability ? { Authorization: `Bearer ${token}` } : {}) };
  // Reproduce the observed modern probe followed by a legacy handshake. The
  // fixture controls this fallback; it does not impersonate the native bridge.
  const probe = await configuredFetch(endpoint, { method: 'POST', headers: { ...headers, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2026-07-28' },
   body: JSON.stringify({ jsonrpc: '2.0', id: 'discovery-probe', method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }),
  });
  expect(probe.status).toBe(400);
  expect(await probe.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32000 } });
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
   fetch: configuredFetch, requestInit: { headers },
  }));
  return client;
 };
 const check = async (client: Client, publisher: boolean, current: 'known' | 'unknown'): Promise<void> => {
  // A connection probe must not depend on the service being replaced. The SDK,
  // rather than gateway-generated JSON-RPC, must answer this standard request.
  expect(await client.ping({ timeout: 2000 })).toEqual({});
  expect((await client.listTools()).tools).toHaveLength(publisher ? 27 : 25);
  const started = performance.now();
  for (let poll = 0; poll < 2; poll++) {
   expect(await status(client)).toMatchObject(publisher
    ? { ok: true, data: { job: { state: 'running' }, source: 'record', currentPublication: { state: current } } }
    : { ok: false, error: { code: 'forbidden' } });
  }
  expect(performance.now() - started).toBeLessThan(5000);
 };
 try {
  fixture.server.publish = gateway.publish;
  service = await createService({ ...fixture, publisherToken });
  const existing = await Promise.all([connect(publisherToken, true), connect(publisherToken, false), connect(fixture.agentToken, true), connect(fixture.agentToken, false)]);
  const publisher = existing[0];
  if (!publisher) throw new Error('missing fixture publisher');
  expect((await publisher.callTool({ name: 'design_publish_changes', arguments: {
   operationId: 'lifecycle', repository: 'example-org/design-assets', branch: 'dev', sourceCommit: fixture.gitCommit,
   expected: { sourceCommit: fixture.gitCommit, storeTreeDigest: fixture.status.storeTreeDigest },
  } })).isError).toBe(false);
  await promisify(execFile)('python3', ['-B', '-c', 'import sys; from publication_jobs import PublicationJobs; jobs=PublicationJobs(sys.argv[1],sys.argv[2]); jobs.admit(); jobs.finish("lifecycle","running")', fixture.directory, gateway.state], { env: { ...process.env, PYTHONPATH: path.join(process.cwd(), 'deploy') } });
  const record = path.join(gateway.directories.recordDirectory, 'lifecycle.json'), before = await readFile(record);
  for (const [index, client] of existing.entries()) await check(client, index < 2, 'known');
  await service.close();
  for (const [index, client] of existing.entries()) await check(client, index < 2, 'unknown');
  for (const capability of [true, false]) {
   await check(await connect(publisherToken, capability), true, 'unknown');
   await check(await connect(fixture.agentToken, capability), false, 'unknown');
  }
  service = await createService({ ...fixture, publisherToken });
  for (const [index, client] of existing.entries()) await check(client, index < 2, 'known');
  expect(await readFile(record)).toEqual(before);
 } finally {
  await Promise.all(clients.map(client => client.close()));
  await service?.close(); await gateway.close(); await rm(fixture.directory, { recursive: true, force: true });
 }
}, 30000);
