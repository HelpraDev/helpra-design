import { rm } from 'node:fs/promises';
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { expect, test } from 'vitest';
import { createService } from '../../src/service/index.js';
import { publicationStatusFixture } from './publication-status-harness.js';
import { serverFixture } from './server-harness.js';

interface Reply { status: number; headers: IncomingHttpHeaders; bytes: Buffer }

async function post(origin: string, control: string, endpoint: string, body: unknown, headers: OutgoingHttpHeaders): Promise<Reply> {
 return new Promise((resolve, reject) => {
  const outgoing = request(origin + endpoint, {
   method: 'POST', signal: AbortSignal.timeout(4000),
   headers: { Host: new URL(control).host, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', Connection: 'close', ...headers },
  }, incoming => {
   const chunks: Buffer[] = [];
   incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
   incoming.once('end', () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, bytes: Buffer.concat(chunks) }));
   incoming.once('error', reject);
  });
  outgoing.once('error', reject); outgoing.end(JSON.stringify(body));
 });
}

function stableHeaders(reply: Reply): IncomingHttpHeaders {
 // Date belongs to the individual HTTP exchange, not the protocol response.
 const { date, ...headers } = reply.headers;
 expect(Number.isNaN(Date.parse(date ?? ''))).toBe(false);
 return headers;
}

function sameMainResponse(actual: Reply, main: Reply): void {
 expect(actual.status).toBe(main.status);
 expect(actual.bytes).toEqual(main.bytes);
 // This existing gateway cache policy also applies to forwarded main responses.
 expect(stableHeaders(actual)).toEqual({ ...stableHeaders(main), 'cache-control': 'no-store' });
 expect(actual.headers['mcp-session-id']).toBeUndefined();
}

// The publication host uses POSIX ownership and filesystem primitives.
test.runIf(process.platform !== 'win32')('unsupported discovery preserves main SDK status, headers and bytes without main, including ids, sessions and auth', async () => {
 const fixture = await serverFixture(), publisherToken = 'p'.repeat(43);
 let service: Awaited<ReturnType<typeof createService>> | undefined, mainAccesses = 0;
 const gateway = await publicationStatusFixture(fixture.directory, () => { mainAccesses++; return service?.controlListenerOrigin ?? 'http://127.0.0.1:1'; }, fixture.server.controlOrigin, fixture.agentToken, publisherToken);
 const discovery = { jsonrpc: '2.0', id: 'discovery-fixture', method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } };
 const bindings = [
  { endpoint: `/mcp/a/${publisherToken}`, headers: {} },
  { endpoint: '/mcp', headers: { Authorization: `Bearer ${publisherToken}` } },
  { endpoint: `/mcp/a/${fixture.agentToken}`, headers: {} },
  { endpoint: '/mcp', headers: { Authorization: `Bearer ${fixture.agentToken}` } },
 ] satisfies Array<{ endpoint: string; headers: OutgoingHttpHeaders }>;
 const denied: OutgoingHttpHeaders[] = [
  { Authorization: '' },
  { Authorization: `Bearer ${fixture.agentToken}` },
  { Authorization: ['', `Bearer ${fixture.agentToken}`] },
  { Authorization: [`Bearer ${fixture.agentToken}`, ''] },
 ];
 try {
  fixture.server.publish = gateway.publish;
  service = await createService({ ...fixture, publisherToken });
  const reference = new Map<string, Reply>();
  for (const [index, binding] of bindings.entries()) {
   for (const id of ['discovery-fixture', 17]) {
    const body = { ...discovery, id }, headers = { ...binding.headers, 'MCP-Protocol-Version': '2026-07-28', 'MCP-Session-Id': 'owned-previous-session' };
    const main = await post(service.controlListenerOrigin, fixture.server.controlOrigin, binding.endpoint, body, headers);
    expect(main.status).toBe(400);
    expect(JSON.parse(main.bytes.toString('utf8'))).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32000 } });
    reference.set(`${index}:${id}`, main);
    sameMainResponse(await post(gateway.statusOrigin, fixture.server.controlOrigin, binding.endpoint, body, headers), main);
   }
  }
  // The unsupported-version SDK rejection must not consult the replaceable main.
  expect(mainAccesses).toBe(0);
  await service.close();
  for (const [index, binding] of bindings.entries()) {
   for (const id of ['discovery-fixture', 17]) {
    const main = reference.get(`${index}:${id}`);
    if (!main) throw new Error('Missing owned reference response');
    sameMainResponse(await post(gateway.statusOrigin, fixture.server.controlOrigin, binding.endpoint, { ...discovery, id }, { ...binding.headers, 'MCP-Protocol-Version': '2026-07-28', 'MCP-Session-Id': 'owned-previous-session' }), main);
   }
  }
  // No-header/session state is invented; stateless requests need no session ID.
  const withoutSession = await post(gateway.statusOrigin, fixture.server.controlOrigin, `/mcp/a/${publisherToken}`, discovery, { 'MCP-Protocol-Version': '2026-07-28' });
  expect(withoutSession.status).toBe(400); expect(withoutSession.headers['mcp-session-id']).toBeUndefined();
  for (const headers of denied) {
   expect((await post(gateway.statusOrigin, fixture.server.controlOrigin, `/mcp/a/${publisherToken}`, discovery, { ...headers, 'MCP-Protocol-Version': '2026-07-28' })).status).toBe(401);
  }
  expect((await post(gateway.statusOrigin, fixture.server.controlOrigin, '/mcp', discovery, { 'MCP-Protocol-Version': '2026-07-28' })).status).toBe(401);
  expect(mainAccesses).toBe(0);
 } finally { await service?.close(); await gateway.close(); await rm(fixture.directory, { recursive: true, force: true }); }
}, 20000);

test.runIf(process.platform !== 'win32')('supported or absent discovery versions, large bodies, other methods and batches retain main forwarding', async () => {
 const fixture = await serverFixture(), publisherToken = 'p'.repeat(43);
 let service: Awaited<ReturnType<typeof createService>> | undefined, mainAccesses = 0;
 const gateway = await publicationStatusFixture(fixture.directory, () => { mainAccesses++; return service?.controlListenerOrigin ?? 'http://127.0.0.1:1'; }, fixture.server.controlOrigin, fixture.agentToken, publisherToken);
 const discovery = { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} };
 try {
  fixture.server.publish = gateway.publish;
  service = await createService({ ...fixture, publisherToken });
  const cases = [
   ...SUPPORTED_PROTOCOL_VERSIONS.map(version => ({ body: discovery, version })),
   { body: discovery, version: undefined },
   { body: [discovery], version: '2026-07-28' },
   { body: { ...discovery, params: { _meta: { fixture: 'x'.repeat(64 * 1024) } } }, version: '2026-07-28' },
   { body: { ...discovery, method: 'fixture/other' }, version: '2026-07-28' },
   { body: { ...discovery, method: 'tools/call', params: { name: 'design_get_guide', arguments: {} } }, version: '2026-07-28' },
  ];
  for (const { body, version } of cases) {
   const headers = { Authorization: `Bearer ${publisherToken}`, ...(version ? { 'MCP-Protocol-Version': version } : {}) };
   const direct = await post(service.controlListenerOrigin, fixture.server.controlOrigin, '/mcp', body, headers), before = mainAccesses;
   sameMainResponse(await post(gateway.statusOrigin, fixture.server.controlOrigin, '/mcp', body, headers), direct);
   expect(mainAccesses).toBe(before + 1);
  }
 } finally { await service?.close(); await gateway.close(); await rm(fixture.directory, { recursive: true, force: true }); }
}, 20000);
