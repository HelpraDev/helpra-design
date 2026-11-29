import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request, type IncomingMessage } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import {
  authenticate,
  isLoopbackAddress,
  isLoopbackHostname,
  isLoopbackOrigin,
} from '../../src/service/security.js';
import { createControlHandler } from '../../src/service/http.js';
import { createLocalGuide } from '../../src/guide/bundle.js';
import { createWorkspaceService } from '../../src/project/workspace.js';

function fakeRequest(
  headers: Record<string, string>,
  remoteAddress?: string,
  url = '/api/identity',
): IncomingMessage {
  const rawHeaders: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    rawHeaders.push(k, v);
  }
  return {
    method: 'GET',
    url,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    rawHeaders,
    socket: { remoteAddress },
  } as unknown as IncomingMessage;
}

describe('local loopback auto-authentication and LAN/server security boundaries', () => {
  let directory: string;
  let service: Awaited<ReturnType<typeof createService>>;
  let workingCopyId: string;
  let mcpClient: Client;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra-loopback-auth-'));
    const root = path.join(directory, 'project');
    const uiDir = path.join(directory, 'ui');
    await mkdir(uiDir);
    await writeFile(path.join(uiDir, 'index.html'), '<!doctype html><title>Helpra Design</title><div id="root"></div>');
    await createDemoProject(root);
    // Default local createService enables loopback auto-auth out of the box.
    service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0, uiDir });
    const project = await service.workspace.openProject({ rootPath: root });
    workingCopyId = project.workingCopyId;

    mcpClient = new Client({ name: 'loopback-auth-mcp-test', version: '1.0.0' });
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    await mcpClient.connect(new StdioClientTransport({
      command: 'npm',
      args: ['--silent', 'run', 'mcp'],
      cwd: process.cwd(),
      env: { ...env, DESIGN_CONTROL_ORIGIN: service.controlOrigin, DESIGN_AGENT_TOKEN: service.agentToken },
      stderr: 'pipe',
    }));
  });

  afterAll(async () => {
    await mcpClient?.close();
    await service?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const probe = (
    target: string,
    { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(service.controlOrigin, { path: target, method, headers, timeout: 5000 }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        response.on('error', reject);
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('HTTP probe timed out')));
      if (body !== undefined) req.write(body);
      req.end();
    });

  test('recognizes loopback hostnames, origins, and IPv4/IPv6 addresses strictly', () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('LOCALHOST')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);
    expect(isLoopbackHostname('192.168.1.10')).toBe(false);
    expect(isLoopbackHostname('10.0.0.5')).toBe(false);
    expect(isLoopbackHostname('example.com')).toBe(false);

    expect(isLoopbackOrigin('http://127.0.0.1:4310')).toBe(true);
    expect(isLoopbackOrigin('http://localhost:4310')).toBe(true);
    expect(isLoopbackOrigin('http://[::1]:4310')).toBe(true);
    expect(isLoopbackOrigin('https://192.168.1.10:4310')).toBe(false);
    expect(isLoopbackOrigin('https://design.example.org')).toBe(false);

    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('127.0.1.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('192.168.1.50')).toBe(false);
    expect(isLoopbackAddress('10.0.0.12')).toBe(false);
    expect(isLoopbackAddress('172.16.0.4')).toBe(false);
    expect(isLoopbackAddress('::ffff:192.168.1.50')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });

  test('local loopback requests without token or cookie authenticate immediately as local human', async () => {
    const identityRes = await fetch(`${service.controlOrigin}/api/identity`);
    expect(identityRes.status).toBe(200);
    const identityBody = z.object({
      ok: z.literal(true),
      data: z.object({ actor: z.literal('human'), mode: z.literal('local'), operations: z.array(z.string()) }),
    }).parse(await identityRes.json());
    expect(identityBody.data.operations).toContain('design_list_projects');
    expect(identityBody.data.operations).toContain('design_set_artboard_approval');

    const projectsRes = await fetch(`${service.controlOrigin}/api/operations/design_list_projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(projectsRes.status).toBe(200);
    expect(await projectsRes.json()).toMatchObject({
      ok: true,
      data: { projects: [expect.objectContaining({ workingCopyId })] },
    });

    // Localhost alias on the same loopback port is also accepted without token.
    const port = new URL(service.controlOrigin).port;
    const localhostRes = await probe('/api/identity', {
      headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}` },
    });
    expect(localhostRes.status).toBe(200);
    expect(JSON.parse(localhostRes.text)).toMatchObject({ ok: true, data: { actor: 'human', mode: 'local' } });
  });

  test('explicit invalid token, foreign Origin/Host, cross-site fetch, and forwarded proxy headers remain rejected', async () => {
    // Explicit invalid bearer token still fails with 401 even on loopback
    const invalidRes = await fetch(`${service.controlOrigin}/api/identity`, {
      headers: { Authorization: 'Bearer wrong-token-value' },
    });
    expect(invalidRes.status).toBe(401);

    // Malformed Authorization header fails with 401
    const malformedRes = await fetch(`${service.controlOrigin}/api/identity`, {
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(malformedRes.status).toBe(401);

    // Forwarded headers prevent accidental auto-auth behind a reverse proxy
    const forwardedRes = await fetch(`${service.controlOrigin}/api/identity`, {
      headers: { 'X-Forwarded-For': '192.168.1.42' },
    });
    expect(forwardedRes.status).toBe(401);

    // Foreign Origin, forged Host, and cross-site API fetches still fail with 403
    expect((await probe('/api/identity', { headers: { Host: 'attacker.invalid' } })).status).toBe(403);
    expect((await probe('/api/identity', { headers: { Origin: 'https://attacker.invalid' } })).status).toBe(403);
    expect((await probe('/api/identity', { headers: { Origin: service.previewOrigin } })).status).toBe(403);
    expect((await probe('/api/identity', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
  });

  test('agentToken and MCP preserve agent actor separation on the same local service', async () => {
    const agentIdentity = await fetch(`${service.controlOrigin}/api/identity`, {
      headers: { Authorization: `Bearer ${service.agentToken}` },
    });
    expect(agentIdentity.status).toBe(200);
    expect(await agentIdentity.json()).toMatchObject({ ok: true, data: { actor: 'agent', mode: 'local' } });

    // Agent token is still forbidden from human-only comment status transitions
    const forbidden = await fetch(`${service.controlOrigin}/api/operations/design_set_comment_status`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${service.agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workingCopyId, threadId: 'thread-none', expectedThreadVersion: 1, status: 'resolved' }),
    });
    expect(forbidden.status).toBe(403);

    // MCP stdio bridge continues operating identically with DESIGN_AGENT_TOKEN
    const mcpResult = await mcpClient.callTool({ name: 'design_list_projects', arguments: {} });
    const text = (mcpResult.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text;
    expect(JSON.parse(text ?? '{}')).toMatchObject({
      ok: true,
      data: { projects: [expect.objectContaining({ workingCopyId })] },
    });
  });

  test('non-loopback peers, LAN origins, server mode, and loopbackAutoAuth: false still require bearer auth (401)', async () => {
    const human = 'human_token_abcdefghijklmnopqrstuvwxyz0123456';
    const agent = 'agent_token_abcdefghijklmnopqrstuvwxyz0123456';

    // Non-loopback peer IP (e.g. LAN client 192.168.1.50) -> 401
    expect(() =>
      authenticate(fakeRequest({}, '192.168.1.50'), human, agent, 'local', undefined, {
        loopbackAutoAuth: true,
        origin: 'http://127.0.0.1:4310',
      }),
    ).toThrow(/bearer token is required/i);

    // Non-loopback LAN origin (e.g. https://192.168.1.10:4310) -> 401
    expect(() =>
      authenticate(fakeRequest({}, '127.0.0.1'), human, agent, 'local', undefined, {
        loopbackAutoAuth: true,
        origin: 'https://192.168.1.10:4310',
      }),
    ).toThrow(/bearer token is required/i);

    // Server mode -> 401 even from 127.0.0.1
    expect(() =>
      authenticate(fakeRequest({}, '127.0.0.1'), human, agent, 'server', undefined, {
        loopbackAutoAuth: true,
        origin: 'http://127.0.0.1:4310',
      }),
    ).toThrow(/bearer token is required/i);

    // LAN/non-local control handler defaults loopbackAutoAuth to false
    const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'lan-state'), watch: false });
    const lanHandler = createControlHandler({
      mode: 'server',
      readGuide: createLocalGuide(),
      origin: () => 'https://192.168.1.10:4310',
      previewOrigin: () => 'https://192.168.1.10:4311',
      token: human,
      agentToken: agent,
      workspace,
      uiDir: path.join(directory, 'ui'),
      operations: { listOperations: () => [], execute: async () => { throw new Error('unexpected'); } },
      readResource: async () => { throw new Error('unexpected'); },
    });
    let lanStatus = 0;
    const fakeResponse = {
      headersSent: false,
      setHeader: () => undefined,
      writeHead: (code: number) => { lanStatus = code; },
      end: () => undefined,
    };
    try {
      await lanHandler.handle(
        fakeRequest({ host: '192.168.1.10:4310' }, '192.168.1.50', '/api/identity'),
        fakeResponse as never,
      );
      expect(lanStatus).toBe(401);
    } finally {
      lanHandler.close();
      await workspace.close();
    }

    // Explicit loopbackAutoAuth: false on a local service returns 401 without token
    const strict = await createService({
      stateDir: path.join(directory, 'strict-state'),
      controlPort: 0,
      previewPort: 0,
      uiDir: path.join(directory, 'ui'),
      loopbackAutoAuth: false,
    });
    try {
      expect((await fetch(`${strict.controlOrigin}/api/identity`)).status).toBe(401);
      expect((await fetch(`${strict.controlOrigin}/api/identity`, {
        headers: { Authorization: `Bearer ${strict.token}` },
      })).status).toBe(200);
    } finally {
      await strict.close();
    }
  });
});
