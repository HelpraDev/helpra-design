import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import sharp from 'sharp';
import { unzipSync } from 'fflate';
import { captureRefSchema, renderRecordSchema } from '../../src/contracts/render.js';
import { validationReportSchema } from '../../src/contracts/system.js';
import { createService } from '../../src/service/index.js';
import { createServiceClient } from '../../src/service/client.js';
import { createDemoProject } from '../../src/project/index.js';

describe('one authenticated local operation service', () => {
  let directory: string;
  let service: Awaited<ReturnType<typeof createService>>;
  let workingCopyId: string;
  let client: Client;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra-service-'));
    const root = path.join(directory, 'project');
    const uiDir = path.join(directory, 'ui');
    await mkdir(uiDir);
    await writeFile(path.join(uiDir, 'index.html'), '<!doctype html><title>Helpra Design</title><div id="root"></div>');
    await writeFile(path.join(uiDir, 'app.js'), 'export {};');
    await createDemoProject(root);
    service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0, uiDir, loopbackAutoAuth: false });
    const project = await service.workspace.openProject({ rootPath: root });
    workingCopyId = project.workingCopyId;
    client = new Client({ name: 'service-test', version: '1.0.0' });
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', path.join('src', 'service', 'stdio.ts')],
      cwd: process.cwd(), env: { ...env, DESIGN_CONTROL_ORIGIN: service.controlOrigin, DESIGN_AGENT_TOKEN: service.agentToken }, stderr: 'pipe',
    }));
  });
  afterAll(async () => { await client?.close(); await service?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });
  const operation = (name: string, body: unknown, token?: string, origin?: string) => fetch(`${service.controlOrigin}/api/operations/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  const documentHeaders = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  const probe = (target: string, { method = 'GET', headers = {}, origin = service.controlOrigin }: { method?: string; headers?: Record<string, string>; origin?: string } = {}) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(origin, { path: target, method, headers, timeout: 5000 }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP security probe timed out')));
    req.end();
  });

  test('health exposes origins but no credential or project root', async () => {
    const response = await fetch(`${service.controlOrigin}/api/health`);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ service: 'helpra-design', state: 'ready', previewOrigin: service.previewOrigin });
    expect(text).not.toContain(service.token);
    expect(text).not.toContain(directory);
  });
  test('missing token, foreign origin and forged Host fail before operation', async () => {
    expect((await operation('design_list_projects', {})).status).toBe(401);
    expect((await operation('design_list_projects', {}, service.token, service.previewOrigin)).status).toBe(403);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${service.controlOrigin}/api/health`, { headers: { Host: 'attacker.invalid' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    expect(status).toBe(403);
  });
  test('cross-site top-level root document entry serves only the public UI shell', async () => {
    for (const target of ['/', '/?canvas=example']) {
      const response = await probe(target, { headers: documentHeaders });
      expect(response.status, target).toBe(200);
      expect(response.text).toBe('<!doctype html><title>Helpra Design</title><div id="root"></div>');
      expect(response.text).not.toContain(service.token);
      expect(response.text).not.toContain(service.agentToken);
    }
    expect((await fetch(`${service.controlOrigin}/api/identity`)).status).toBe(401);
    expect((await fetch(`${service.controlOrigin}/api/operations`)).status).toBe(401);
  });
  test('root document entry still enforces Host and Origin and does not apply to preview', async () => {
    const rejectedHeaders: Record<string, string>[] = [{ Host: 'attacker.invalid' }, { Origin: 'https://attacker.invalid' }, { Origin: service.previewOrigin }];
    for (const headers of rejectedHeaders) {
      expect((await probe('/', { headers: { ...documentHeaders, ...headers } })).status).toBe(403);
    }
    expect((await probe('/', { headers: documentHeaders, origin: service.previewOrigin })).status).toBe(403);
  });
  test('cross-site API, resource, static asset and normalized-root lookalikes stay forbidden', async () => {
    for (const target of ['/api/health', '/api/identity', '/api/operations', '/api/operations/design_list_projects', '/api/resources/missing', '/api/events?workingCopyId=missing', '/mcp', '/index.html', '/app.js', '//', '/./', '/api/..', '/%2e/', '/%2f', `${service.controlOrigin}/`]) {
      const response = await probe(target, { headers: { ...documentHeaders, Authorization: `Bearer ${service.token}` } });
      expect(response.status, target).toBe(403);
    }
    expect((await probe('/api/operations/design_list_projects', { method: 'POST', headers: { ...documentHeaders, Authorization: `Bearer ${service.token}` } })).status).toBe(403);
  });
  test('cross-site root methods, fetches, frames and upgrade lookalikes stay forbidden', async () => {
    for (const method of ['POST', 'HEAD', 'OPTIONS']) {
      expect((await probe('/', { method, headers: documentHeaders })).status, method).toBe(403);
    }
    for (const headers of [
      { 'Sec-Fetch-Site': 'cross-site' },
      { ...documentHeaders, 'Sec-Fetch-Mode': 'cors' },
      { ...documentHeaders, 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'script' },
      { ...documentHeaders, 'Sec-Fetch-Dest': 'iframe' },
      { ...documentHeaders, 'Sec-Fetch-Dest': 'frame' },
      { ...documentHeaders, 'Sec-Fetch-Dest': 'empty' },
      { ...documentHeaders, 'Sec-Fetch-Mode': 'websocket', Upgrade: 'websocket', Connection: 'Upgrade' },
      { ...documentHeaders, Upgrade: 'websocket', Connection: 'Upgrade' },
      { ...documentHeaders, Connection: 'keep-alive, Upgrade' },
    ]) {
      expect((await probe('/', { headers })).status, JSON.stringify(headers)).toBe(403);
    }
  });
  test('strict schemas reject unknown operations and attempted actor injection', async () => {
    expect((await operation('unknown', {}, service.token)).status).toBe(400);
    const response = await operation('design_list_projects', { actor: 'human' }, service.agentToken);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });
  test('HTTP and actual SDK stdio tools use the same registered project', async () => {
    const http = await (await operation('design_get_context', { workingCopyId }, service.agentToken)).json();
    const mcp = await client.callTool({ name: 'design_get_context', arguments: { workingCopyId } });
    const content = mcp.content as { type: string; text?: string }[];
    expect(JSON.parse(content[0]?.text ?? '{}')).toEqual(http);
    const text = JSON.stringify(http);
    expect(text).not.toContain(directory);
    const tools = await client.listTools();
    expect(tools.tools.some((tool) => tool.name === 'design_get_guide')).toBe(true);
    const guideHttp = await (await operation('design_get_guide', {}, service.agentToken)).json();
    const guideMcp = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(await client.callTool({ name: 'design_get_guide', arguments: {} }));
    expect(JSON.parse(guideMcp.content[0]?.text ?? '{}')).toEqual(guideHttp);
    expect(tools.tools.some((tool) => tool.name === 'design_set_comment_status')).toBe(false);
    const forged = await client.callTool({ name: 'design_set_comment_status', arguments: { workingCopyId, threadId: 'thread-none', expectedThreadVersion: 1, status: 'resolved', actor: 'human' } });
    expect(forged.isError).toBe(true);
  });
  test('agent token cannot resolve over HTTP and preview has no control API', async () => {
    const response = await operation('design_set_comment_status', { workingCopyId, threadId: 'thread-none', expectedThreadVersion: 1, status: 'resolved' }, service.agentToken);
    expect(response.status).toBe(403);
    expect((await fetch(`${service.previewOrigin}/api/operations/design_list_projects`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${service.token}` }, body: '{}' })).status).not.toBe(200);
  });
  test('MCP capture returns actual image bytes and a readable resource', async () => {
    const result = z.object({ content: z.array(z.object({ type: z.string(), data: z.string().optional(), mimeType: z.string().optional(), uri: z.string().optional() })) }).parse(await client.callTool({ name: 'design_screenshot_artboard', arguments: { workingCopyId, artboardId: 'artboard-landing-mobile', scale: 1 } }));
    const image = result.content.find((item) => item.type === 'image');
    const resource = result.content.find((item) => item.type === 'resource_link');
    expect(image?.mimeType).toBe('image/png');
    const bytes = Buffer.from(image?.data ?? '', 'base64');
    expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(resource?.uri).toMatch(/^helpra-design:\/\/resources\//);
    const read = z.object({ contents: z.array(z.object({ blob: z.string(), mimeType: z.string() })).min(1) }).parse(await client.readResource({ uri: resource?.uri ?? '' }));
    expect(Buffer.from(read.contents[0]?.blob ?? '', 'base64')).toEqual(bytes);
  });
  test.each(['light', 'dark'] as const)('HTTP and stdio capture a %s scrolled thread and export paints its observed scene', async (theme) => {
    const artboardId = 'artboard-landing-desktop';
    const viewport = theme === 'dark' ? { width: 900, height: 640 } : undefined;
    const rendered = await operation('design_render', { workingCopyId, artboardId, theme, viewport }, service.token);
    const record = z.object({ data: renderRecordSchema }).parse(await rendered.json()).data;
    const rect = { x: theme === 'dark' ? 124 : 32, y: record.viewport.height + 50, width: 60, height: 35 };
    const original = await operation('design_screenshot_region', {
      workingCopyId, renderId: record.renderId, rect,
    }, service.token);
    const originalCaptureId = z.object({ data: captureRefSchema }).parse(await original.json()).data.id;
    const created = await operation('design_create_comment', {
      workingCopyId,
      originalCaptureId,
      target: {
        projectId: record.projectId, artboardId, kind: 'region', rect,
        hints: { relativePoint: { x: rect.x + 10, y: rect.y + 10 } },
      },
      observed: {
        renderId: record.renderId, contentRevision: record.contentRevision, viewport: record.viewport,
        theme: record.theme, scenario: record.scenario, scroll: { x: 0, y: 120 },
      },
      body: 'Include this scrolled region in evidence',
    }, service.token);
    const { id: threadId } = z.object({ data: z.object({ id: z.string() }) }).parse(await created.json()).data;
    const input = { workingCopyId, threadId, mode: 'current' };
    const response = await operation('design_screenshot_comment', input, service.token);
    expect(response.status).toBe(200);
    const capture = z.object({ data: captureRefSchema }).parse(await response.json()).data;
    expect(capture).toMatchObject({ rect, width: rect.width, height: rect.height });

    const mcp = z.object({
      content: z.array(z.object({ type: z.string(), data: z.string().optional() })),
    }).parse(await client.callTool({ name: 'design_screenshot_comment', arguments: input }));
    const image = Buffer.from(mcp.content.find((item) => item.type === 'image')?.data ?? '', 'base64');
    await expect(sharp(image).metadata()).resolves.toMatchObject({ width: rect.width, height: rect.height });

    const exported = await operation('design_export', {
      workingCopyId, format: 'png', scope: { kind: 'artboards', ids: [artboardId] }, annotations: true,
    }, service.token);
    const output = z.object({ data: z.object({
      files: z.array(z.object({ resource: z.object({ id: z.string() }) })).min(1),
      warnings: z.array(z.object({ code: z.string() })),
      mapping: z.array(z.object({ file: z.string(), renderId: z.string() })),
    }) }).parse(await exported.json()).data;
    expect(output.warnings.map(({ code }) => code)).not.toContain('annotation_anchor_unresolved');
    const resource = await fetch(`${service.controlOrigin}/api/resources/${output.files[0]!.resource.id}`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    expect(resource.status).toBe(200);
    const file = output.mapping.find(({ renderId }) => renderId === record.renderId)?.file;
    expect(file).toBeDefined();
    const bytes = new Uint8Array(await resource.arrayBuffer());
    const png = output.mapping.length > 1 ? unzipSync(bytes)[file ?? ''] : bytes;
    const { data: pixel } = await sharp(png)
      .extract({ left: rect.x + rect.width - 1, top: rect.y + 20, width: 1, height: 1 })
      .removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect([...pixel]).toEqual([220, 38, 38]);

    const validated = await operation('design_validate', {
      workingCopyId, scope: { kind: 'artboard', artboardId }, artboardIds: [artboardId], visual: true,
    }, service.agentToken);
    const report = z.object({
      data: z.object({ id: z.string(), captureIds: z.array(z.string()).min(1) }),
    }).parse(await validated.json()).data;
    const addressed = await operation('design_mark_addressed', {
      workingCopyId, threadId, expectedThreadVersion: 1, contentRevision: record.contentRevision,
      validationId: report.id, captureIds: report.captureIds, summary: 'Verified the scrolled region',
      limitations: ['Demo scenario replay has no application readiness signal'],
    }, service.agentToken);
    expect(await addressed.json()).toMatchObject({
      ok: true,
      data: { status: 'addressed', addressed: { visualComparison: {
        anchorResolved: true, originalAvailable: true, currentAvailable: true,
        viewModes: ['side_by_side', 'swipe', 'onion_skin'],
      } } },
    });
  });
  test.each(['light', 'dark'] as const)('mark_addressed accepts current visual proof that a %s scene button was removed', async (theme) => {
    const artboardId = 'artboard-admin-desktop';
    const before = await operation('design_render', { workingCopyId, artboardId, theme }, service.token);
    const record = z.object({ data: renderRecordSchema }).parse(await before.json()).data;
    const created = await operation('design_create_comment', {
      workingCopyId,
      target: { projectId: record.projectId, artboardId, kind: 'node', nodeId: 'hero-primary' },
      observed: {
        renderId: record.renderId, contentRevision: record.contentRevision, viewport: record.viewport,
        theme: record.theme, scenario: record.scenario, scroll: { x: 0, y: 0 },
      },
      body: 'Remove the redundant Invite a member button',
    }, service.token);
    const { id: threadId } = z.object({ data: z.object({ id: z.string() }) }).parse(await created.json()).data;
    const pathToFixture = path.join(directory, 'project', 'src', 'admin.html');
    const html = await readFile(pathToFixture, 'utf8');
    const updated = html.replace(/<design-button data-design-id="hero-primary"[^>]*>[^<]*<\/design-button>/, '');
    expect(updated).not.toBe(html);
    try {
      await writeFile(pathToFixture, updated);

      const validated = await operation('design_validate', {
        workingCopyId, scope: { kind: 'artboard', artboardId }, artboardIds: [artboardId], visual: true,
      }, service.agentToken);
      const report = z.object({
        data: z.object({
          id: z.string(), contentRevision: z.string(), captureIds: z.array(z.string()).min(1),
          checks: z.array(z.object({ name: z.string(), status: z.string() })),
        }),
      }).parse(await validated.json()).data;
      expect(report.contentRevision).not.toBe(record.contentRevision);
      expect(report.checks).toContainEqual({ name: 'visual', status: 'passed' });

      const addressed = await operation('design_mark_addressed', {
        workingCopyId, threadId, expectedThreadVersion: 1, contentRevision: report.contentRevision,
        validationId: report.id, captureIds: report.captureIds, summary: 'Removed the Invite a member button',
        limitations: ['Demo scenario replay has no application readiness signal'],
      }, service.agentToken);
      const result: unknown = await addressed.json();
      expect(result).toMatchObject({ ok: true, data: { status: 'addressed' } });
      expect(addressed.status).toBe(200);
      expect(report.captureIds).toHaveLength(theme === 'dark' ? 2 : 1);
    } finally {
      await writeFile(pathToFixture, html);
    }
  });
  test('HTTP visual validation captures the current scene after a commented scenario is retired', async () => {
    const artboardId = 'artboard-admin-mobile';
    const scenario = 'alternate';
    const fixturePath = path.join(directory, 'project', 'fixtures', 'default.json');
    const htmlPath = path.join(directory, 'project', 'src', 'admin.html');
    const [fixture, html] = await Promise.all([readFile(fixturePath, 'utf8'), readFile(htmlPath, 'utf8')]);
    const withoutButton = html.replace(/<design-button data-design-id="hero-primary"[^>]*>[^<]*<\/design-button>/, '');
    expect(withoutButton).not.toBe(html);

    try {
      await writeFile(fixturePath, JSON.stringify({ scenarios: { [scenario]: { state: 'default' } } }));
      const rendered = await operation('design_render', { workingCopyId, artboardId, scenario }, service.token);
      const { renderId, projectId, contentRevision, viewport, theme, status } = z.object({ data: renderRecordSchema }).parse(await rendered.json()).data;
      expect(status).toBe('ready');
      const created = await operation('design_create_comment', {
        workingCopyId,
        target: { projectId, artboardId, kind: 'node', nodeId: 'hero-primary' },
        observed: { renderId, contentRevision, viewport, theme, scenario, scroll: { x: 0, y: 0 } },
        body: 'Remove the Invite a member button from this scenario',
      }, service.token);
      const { id: threadId, threadVersion } = z.object({
        data: z.object({ id: z.string(), threadVersion: z.number(), status: z.literal('open') }),
      }).parse(await created.json()).data;

      await writeFile(fixturePath, fixture);
      await writeFile(htmlPath, withoutButton);
      const validated = await operation('design_validate', {
        workingCopyId, scope: { kind: 'artboard', artboardId }, artboardIds: [artboardId], visual: true,
      }, service.agentToken);
      const result: unknown = await validated.json();
      expect(validated.status, JSON.stringify(result)).toBe(200);
      const { data: report } = z.object({ ok: z.literal(true), data: validationReportSchema }).parse(result);
      expect(report.contentRevision).not.toBe(contentRevision);
      expect(report.checks.find(check => check.name === 'visual')?.status).toBe('passed');
      expect(report.captureIds).toHaveLength(1);

      const addressed = await operation('design_mark_addressed', {
        workingCopyId, threadId, expectedThreadVersion: threadVersion, contentRevision: report.contentRevision,
        validationId: report.id, captureIds: report.captureIds, summary: 'Removed the Invite a member button',
        limitations: ['The alternate scenario was retired'],
      }, service.agentToken);
      expect(await addressed.json()).toMatchObject({
        ok: false, error: { code: 'validation_incomplete', message: 'Missing visual evidence needs a persisted unavailable result' },
      });
    } finally {
      await writeFile(fixturePath, fixture);
      await writeFile(htmlPath, html);
    }
  });
  test('HTTP visual validation returns 503 when a declared comment scenario is not ready', async () => {
    const artboardId = 'artboard-admin-desktop';
    const scenario = 'alternate';
    const fixturePath = path.join(directory, 'project', 'fixtures', 'default.json');
    const htmlPath = path.join(directory, 'project', 'src', 'admin.html');
    const [fixture, html] = await Promise.all([readFile(fixturePath, 'utf8'), readFile(htmlPath, 'utf8')]);
    const scenarioFixture = (ready: boolean) => JSON.stringify({ scenarios: { [scenario]: { ready } } });

    try {
      await writeFile(htmlPath, `<!doctype html><html><head></head><body>
        <button data-design-id="hero-primary">Invite a member</button>
        <script>window.__HELPRA_SCENARIO_READY__ = window.__HELPRA_SCENARIO__.fixture.ready !== false;</script>
      </body></html>`);
      await writeFile(fixturePath, scenarioFixture(true));
      const rendered = await operation('design_render', { workingCopyId, artboardId, scenario }, service.token);
      const { renderId, projectId, contentRevision, viewport, theme, status } = z.object({ data: renderRecordSchema }).parse(await rendered.json()).data;
      expect(status).toBe('ready');
      const created = await operation('design_create_comment', {
        workingCopyId,
        target: { projectId, artboardId, kind: 'node', nodeId: 'hero-primary' },
        observed: { renderId, contentRevision, viewport, theme, scenario, scroll: { x: 0, y: 0 } },
        body: 'Review the Invite a member button in this scenario',
      }, service.token);
      expect(await created.json()).toMatchObject({ ok: true, data: { status: 'open' } });

      await writeFile(fixturePath, scenarioFixture(false));
      const validated = await operation('design_validate', {
        workingCopyId, scope: { kind: 'artboard', artboardId }, artboardIds: [artboardId], visual: true,
      }, service.agentToken);
      const result: unknown = await validated.json();
      expect(validated.status, JSON.stringify(result)).toBe(503);
      expect(result).toMatchObject({
        ok: false, error: { code: 'capture_unavailable', message: 'Scenario reported it is not ready' },
      });
    } finally {
      await writeFile(fixturePath, fixture);
      await writeFile(htmlPath, html);
    }
  });
  test('resource reads require bearer authentication and arbitrary static paths fail', async () => {
    expect((await fetch(`${service.controlOrigin}/api/resources/no-resource`)).status).toBe(401);
    expect((await fetch(`${service.controlOrigin}/.git/config`)).status).toBe(403);
    expect((await fetch(`${service.previewOrigin}/.system/review/threads/secret.json`)).status).not.toBe(200);
  });
  test('bridge rejects human credential and gives honest unavailable guidance', async () => {
    const human = createServiceClient({ origin: service.controlOrigin, token: service.token, expectedActor: 'agent' });
    await expect(human.execute('design_list_projects', {})).rejects.toMatchObject({ code: 'forbidden' });
    const unavailable = createServiceClient({ origin: 'http://127.0.0.1:1', token: service.agentToken });
    await expect(unavailable.execute('design_list_projects', {})).rejects.toMatchObject({ code: 'service_unavailable' });
    expect(() => createServiceClient({ origin: 'https://example.com', token: service.agentToken })).toThrow('loopback');
  });
  test('explicit remote service requests omit credentials and reject redirects', async () => {
    const seen: Array<{ url: string; credentials: unknown; redirect: unknown }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      seen.push({ url, credentials: init?.credentials, redirect: init?.redirect });
      return Response.json({ ok: true, data: url.endsWith('/api/identity') ? { actor: 'human' } : { projects: [] } });
    };
    try {
      const cli = createServiceClient({ origin: 'https://control.example.invalid', token: service.token, expectedActor: 'human', remote: true });
      expect(await cli.execute('design_list_projects', {})).toMatchObject({ ok: true });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen.map((item) => new URL(item.url).pathname)).toEqual(['/api/identity', '/api/operations/design_list_projects']);
    expect(seen.every((item) => item.credentials === 'omit' && item.redirect === 'error')).toBe(true);
  });
});
