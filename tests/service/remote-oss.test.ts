import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, test } from 'vitest';
import { createService } from '../../src/service/index.js';
import { requestLoopback } from '../../src/service/loopback-http.js';

const remote = { controlOrigin: 'https://design.example.org', previewOrigin: 'https://preview.example.org', bindHost: '127.0.0.1' };
const controlHost = new URL(remote.controlOrigin).host;

test('remote sessions require explicit login, remain isolated and can be revoked', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-remote-session-'));
  const stateDir = path.join(root, 'state');
  await mkdir(stateDir);
  const token = randomBytes(32).toString('base64url'), agentToken = randomBytes(32).toString('base64url');
  const webhook = { url: 'https://webhook.example.org/comments', secret: randomBytes(32).toString('base64url') };
  const start = () => createService({ stateDir, registryDir: root, token, agentToken, remote: { ...remote, webhook } });
  let service = await start();
  try {
    const request = (route: string, options: Parameters<typeof requestLoopback>[1] = {}) => requestLoopback(service.controlListenerOrigin + route, {
      ...options, headers: { Host: controlHost, 'Content-Type': 'application/json', ...options.headers },
    });
    expect((await request('/api/identity')).status).toBe(401);
    expect((await request('/api/agent-targets')).status).toBe(401);
    const login = { method: 'POST', body: JSON.stringify({ token }) };
    expect((await request('/api/auth/session', login)).status).toBe(403);
    const browser = { Origin: remote.controlOrigin, 'Sec-Fetch-Site': 'same-origin' };
    expect((await request('/api/auth/session', { ...login, headers: { ...browser, Origin: 'https://other.example.org' } })).status).toBe(403);
    const signedIn = await request('/api/auth/session', { ...login, headers: browser });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/^__Host-hd_session=[a-zA-Z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000$/);
    const Cookie = cookie.split(';')[0] ?? '';
    const first = { Cookie, 'x-helpra-ui-session': randomUUID() };
    const second = { Cookie, 'x-helpra-ui-session': randomUUID() };
    expect(await (await request('/api/agent-targets', { headers: first })).json()).toMatchObject({
      data: { status: 'none', selectedIdeId: null, activeIdeTargets: [], webhook: { targetRef: expect.stringMatching(/^wh_/) } },
    });
    expect(await (await request('/api/identity', { headers: first })).json()).toMatchObject({ data: { actor: 'human', mode: 'remote', authMode: 'remote_session' } });
    expect((await request('/api/identity', { headers: { ...first, Authorization: 'Bearer invalid' } })).status).toBe(401);
    const denied = await request('/api/auth/agent-tokens', { method: 'POST', headers: { Authorization: 'Bearer ' + agentToken }, body: '{}' });
    expect(denied.status).toBe(403);
    const issued = await request('/api/auth/agent-tokens', { method: 'POST', headers: { ...browser, ...first }, body: '{}' });
    expect(issued.status).toBe(200);
    const minted: string = (await issued.json()).data.token;
    expect(minted).toMatch(/^hd_agt_[a-zA-Z0-9_-]{43}$/);
    expect(await readFile(path.join(stateDir, 'tokens.json'), 'utf8')).not.toContain(minted);
    expect(await (await request('/api/identity', { headers: { Authorization: 'Bearer ' + minted } })).json()).toMatchObject({ data: { actor: 'agent' } });
    const operation = async (name: string, body: unknown, headers = first) => (await request('/api/operations/' + name, {
      method: 'POST', body: JSON.stringify(body), headers,
    })).json();
    const created = await operation('design_create_project', { name: 'Remote sample', operationId: randomUUID() });
    expect(created).toMatchObject({ ok: true, data: { projectId: expect.any(String), workingCopyId: expect.any(String) } });
    const workingCopyId: string = created.data.workingCopyId;
    expect(created.data).not.toHaveProperty('rootPath');
    const camera = { x: 43, y: 18, zoom: 1.75 };
    expect(await operation('design_save_ui_state', { workingCopyId, camera, selectedIds: [] })).toMatchObject({ ok: true });
    expect(await operation('design_list_projects', {})).toMatchObject({ data: { projects: [{ workingCopyId, uiState: { camera } }] } });
    const projects = await operation('design_list_projects', {}, second);
    expect(projects.data.projects[0]).not.toHaveProperty('uiState');
    await service.close();
    service = await start();
    expect((await request('/api/identity', { headers: first })).status).toBe(200);
    const logout = await request('/api/auth/session', { method: 'DELETE', headers: { ...browser, ...first } });
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await request('/api/identity', { headers: first })).status).toBe(401);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});

test('remote MCP authenticates Streamable HTTP and supports managed-project tools', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-remote-mcp-'));
  const stateDir = path.join(root, 'state');
  await mkdir(stateDir);
  const token = randomBytes(32).toString('base64url'), agentToken = randomBytes(32).toString('base64url');
  const service = await createService({ stateDir, registryDir: root, token, agentToken, remote });
  const client = new Client({ name: 'remote-test', version: '1.0.0' });
  const request: typeof fetch = async (resource, options) => new Promise((resolve, reject) => {
    const url = new URL(String(resource));
    const headers = new Headers(options?.headers);
    headers.set('Host', controlHost);
    const outgoing = httpRequest(service.controlListenerOrigin + url.pathname, {
      method: options?.method, headers: Object.fromEntries(headers), signal: options?.signal ?? undefined,
    }, incoming => resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, {
      status: incoming.statusCode, headers: Object.fromEntries(Object.entries(incoming.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value ?? ''])),
    })));
    outgoing.on('error', reject);
    outgoing.end(typeof options?.body === 'string' ? options.body : undefined);
  });
  try {
    const mcp = new URL('/mcp', remote.controlOrigin);
    expect((await request(mcp, { method: 'POST' })).status).toBe(401);
    expect((await request(new URL('/mcp/a/' + agentToken, remote.controlOrigin), { method: 'POST' })).status).toBe(400);
    const transport = new StreamableHTTPClientTransport(mcp, { fetch: request, requestInit: { headers: { Authorization: 'Bearer ' + agentToken } } });
    await client.connect(transport);
    expect(transport.sessionId).toBeTruthy();
    const issued = await request(new URL('/api/auth/agent-tokens', remote.controlOrigin), {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}',
    });
    const minted: string = (await issued.json()).data.token;
    const wrongSession = await request(mcp, {
      method: 'GET', headers: { Authorization: 'Bearer ' + minted, 'Mcp-Session-Id': transport.sessionId ?? '', Accept: 'text/event-stream' },
    });
    expect(wrongSession.status).toBe(404);
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toContain('design_create_project');
    expect(tools.map(tool => tool.name)).not.toContain('design_open_project');
    expect((await client.callTool({ name: 'design_list_projects', arguments: {} })).isError).toBeFalsy();
    await transport.terminateSession();
  } finally { await client.close(); await service.close(); await rm(root, { recursive: true, force: true }); }
});
