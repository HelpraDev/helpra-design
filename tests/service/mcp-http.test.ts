import { SystemArtifacts } from '../../src/render/system-artifacts.js';
import { systemBrowserResultSchema } from '../../src/contracts/system-browser.schemas.js';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { renderHarness } from '../render/harness.js';
import path from 'node:path';
import { createLocalGuide } from '../../src/guide/bundle.js';
import { GUIDE_FILES, GUIDE_URI } from '../../src/guide/guide.constants.js';
import { createService } from '../../src/service/index.js';
import { createControlHandler } from '../../src/service/http.js';
import { createOperations } from '../../src/service/operations.js';
import { createDesignService } from '../../src/system/index.js';
import { createReviewService } from '../../src/review/index.js';
import { guideContentSchema, operationSchemas, type OperationName } from '../../src/contracts/operations.js';
import { DesignError } from '../../src/contracts/common.js';

const allowlist = ['design_list_artboard_approvals', 'design_list_screen_transitions', 'design_list_projects', 'design_get_guide', 'design_get_project_brief', 'design_query_graph', 'design_get_context', 'design_get_system', 'design_get_design_system', 'design_get_system_catalog', 'design_find_usages', 'design_find_elements', 'design_inspect', 'design_list_annotations', 'design_list_comments', 'design_get_comment_evidence', 'design_prepare_handoff', 'design_render', 'design_screenshot_artboard', 'design_screenshot_region', 'design_screenshot_comment', 'design_export', 'design_prepare_source_export', 'design_get_source_export', 'design_list_project_component_dirs', 'design_list_assets'];
const humanReview = ['design_create_comment', 'design_reply_comment', 'design_set_comment_status', 'design_delete_comment'];
const human = 'human_test_token_abcdefghijklmnopqrstuvwxyz', agent = 'agent_test_token_abcdefghijklmnopqrstuvwxyz';
const toolResult = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional(), data: z.string().optional(), uri: z.string().optional() })), isError: z.boolean().optional() });

describe('real stateless SDK HTTP over shared operation policy', () => {
 let h: Awaited<ReturnType<typeof renderHarness>>, http: Server, origin = '', client: Client;
 let handler: ReturnType<typeof createControlHandler>;
 let design: ReturnType<typeof createDesignService>;
 const connect = async (endpoint = '/mcp', credential = agent): Promise<Client> => {
  const connection = new Client({ name: 'remote-test', version: '1' });
  await connection.connect(new StreamableHTTPClientTransport(new URL(origin + endpoint), { requestInit: { headers: credential ? { Authorization: `Bearer ${credential}` } : {} } }));
  return connection;
 };
 const rest = (name: string, input: unknown, credential = agent) => fetch(`${origin}/api/operations/${name}`, { method: 'POST', headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
 beforeAll(async () => {
  h = await renderHarness();
  design = createDesignService(h.workspace);
  const review = createReviewService(h.workspace, { evidence: { getRender: id => h.renderer.getRender(id), inspectDom: input => h.renderer.inspectDom(input), getCapture: id => h.renderer.getCapture(id), getValidation: (id, validationId) => design.getValidation(id, validationId), readResource: id => h.renderer.readResource(id), currentRender: input => h.renderer.render(input) } });
  const operations = createOperations({ workspace: h.workspace, renderer: h.renderer, design, review, mode: 'server', systemArtifacts: new SystemArtifacts(path.join(h.dir, 'renderer')), previewOrigin: () => h.previewOrigin });
  handler = createControlHandler({ readGuide: createLocalGuide(), mode: 'server', origin: () => origin, previewOrigin: () => h.previewOrigin, token: human, agentToken: agent, operations, workspace: h.workspace, uiDir: h.dir, readResource: id => h.renderer.readResource(id) });
  http = createServer((req, res) => { void handler.handle(req, res); });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address(); if (!address || typeof address === 'string') throw new Error('No port');
  origin = `http://127.0.0.1:${address.port}`;
  client = await connect();
 });
 afterAll(async () => { await client?.close(); handler?.close(); if (http) await new Promise<void>(resolve => http.close(() => resolve())); await h?.close(); });
 afterEach(() => { vi.restoreAllMocks(); });
 test('identity and exact allowlist agree, stateless resources do not leak listings', async () => {
  const tools = await client.listTools();
  expect(tools.tools.map(tool => tool.name).sort()).toEqual([...allowlist].sort());
  const graphSchema = z.object({ properties: z.record(z.string(), z.unknown()) }).parse(tools.tools.find(tool => tool.name === 'design_query_graph')?.inputSchema);
  expect(graphSchema.properties.query).toEqual({ type: 'string', minLength: 1, maxLength: 200 });
  expect(tools.tools.find(tool => tool.name === 'design_get_guide')?.inputSchema).toMatchObject({ additionalProperties: false, properties: { view: expect.any(Object), section: expect.any(Object) }, description: expect.stringContaining('compact validated workflow') });
  expect((await client.listResources()).resources.map(resource => resource.uri)).toEqual([GUIDE_URI]);
  const identity = await (await fetch(origin + '/api/identity', { headers: { Authorization: `Bearer ${human}` } })).json();
  expect(identity).toMatchObject({ ok: true, data: { actor: 'human', mode: 'server', previewOrigin: h.previewOrigin } });
  expect(identity.data.operations.sort()).toEqual([...allowlist, 'design_save_ui_state', 'design_upload_review_attachment', ...humanReview].sort());
 });
 test('SDK HTTP returns the existing portable JSON in both representations', async () => {
  const result = await client.callTool({ name: 'design_list_projects', arguments: {} });
  const text = toolResult.parse(result).content[0]?.text;
  expect(text).toBeDefined();
  expect(result.structuredContent).toEqual(JSON.parse(text ?? '{}'));
  expect(JSON.stringify(result.structuredContent)).not.toContain('rootPath');
 });
 test('every forged forbidden operation fails MCP and REST for either actor', async () => {
  const forbidden = (Object.keys(operationSchemas) as OperationName[]).filter(name => !allowlist.includes(name) && name !== 'design_save_ui_state');
  for (const name of forbidden) {
   const denied = await client.callTool({ name, arguments: {} });
   expect(denied.isError, name).toBe(true);
   expect(denied.structuredContent, name).toBeUndefined();
   for (const token of humanReview.includes(name) || name === 'design_upload_review_attachment' ? [agent] : [human, agent]) {
    // Inputs may also be malformed; the authorization must run before any handler.
    const response = await rest(name, {}, token);
    expect(response.status, name).toBe(403);
    const result = await response.json();
    expect(result.ok, `${name}:${token === human ? 'human' : 'agent'}`).toBe(false);
   }
  }
  expect((await rest('design_open_project', { rootPath: h.root }, human)).status).toBe(403);
  expect((await rest('design_list_projects', { actor: { kind: 'human', trustedLocal: true } })).status).toBe(400);
 });
 test('missing, wrong and human credentials cannot initialize MCP; URL-only capability works', async () => {
  for (const credential of ['', 'wrong_token_abcdefghijklmnopqrstuvwxyz', human]) await expect(connect('/mcp', credential)).rejects.toThrow();
  const capabilityClient = await connect(`/mcp/a/${agent}`, '');
  try { expect((await capabilityClient.listTools()).tools).toHaveLength(allowlist.length); } finally { await capabilityClient.close(); }
  expect((await fetch(origin + '/mcp', { headers: { Authorization: `Bearer ${agent}` } })).status).toBe(405);
  expect((await fetch(origin + '/mcp?token=x', { method: 'POST', headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(400);
  const duplicate = await new Promise<number | undefined>((resolve, reject) => {
   const req = request(origin + '/api/identity', { headers: { Authorization: [`Bearer ${human}`, `Bearer ${agent}`] } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end();
  });
  expect(duplicate).toBe(401);
 });
 test('foreign origin/Host, malformed auth and oversized body fail', async () => {
  for (const headers of [{ Origin: 'https://foreign.invalid' }, { Host: 'foreign.invalid' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
   const status = await new Promise<number | undefined>((resolve, reject) => { const req = request(origin + '/api/identity', { headers: { Authorization: `Bearer ${human}`, ...headers } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(); });
   expect(status, JSON.stringify(headers)).toBe(403);
  }
  expect((await fetch(origin + '/api/identity', { headers: { Authorization: `Bearer ${human}, Bearer ${agent}` } })).status).toBe(401);
  expect((await fetch(origin + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ value: 'x'.repeat(10 * 1024 * 1024) }) })).status).toBe(400);
 });
 test('local explicit bearer credentials retain their supported punctuation', async () => {
  const token = 'local-human-token.~+/=';
  const local = await createService({ stateDir: path.join(h.dir, 'local-credential-state'), token, agentToken: 'local-agent-token.~+/=' });
  try { expect(await (await fetch(local.controlOrigin + '/api/identity', { headers: { Authorization: `Bearer ${token}` } })).json()).toMatchObject({ ok: true, data: { actor: 'human', mode: 'local' } }); }
  finally { await local.close(); }
 });
 test('fixed guide is authenticated, versioned and readable without a prior stateless session', async () => {
  expect(client.getInstructions()?.slice(0, 512)).toContain('design_query_graph');
  expect(client.getInstructions()?.slice(0, 512)).toContain('design_get_guide({})');
  const guide = z.object({ contents: z.array(z.object({ uri: z.literal(GUIDE_URI), mimeType: z.literal('text/markdown'), text: z.string(), _meta: z.object({ guide: z.object({ version: z.string(), sha256: z.string() }) }) })).min(1) }).parse(await client.readResource({ uri: GUIDE_URI }));
  const tool = toolResult.parse(await client.callTool({ name: 'design_get_guide', arguments: { view: 'full' } }));
  const content = z.object({ ok: z.literal(true), data: guideContentSchema }).parse(JSON.parse(tool.content[0]?.text ?? '{}')).data;
  const resource = guide.contents[0];
  expect(content).toEqual({ uri: resource?.uri, mimeType: resource?.mimeType, guide: resource?._meta.guide, text: resource?.text, view: 'full' });
  for (const file of GUIDE_FILES) expect(content.text).toContain(`## ${file}\n\n${await readFile(path.join(process.cwd(), 'skills/helpra-design', file), 'utf8')}`);
  for (const credential of [human, agent]) {
   const response = await rest('design_get_guide', { view: 'full' }, credential);
   expect(response.status).toBe(200);
   expect(await response.json()).toEqual({ ok: true, data: content });
  }
  expect(guide.contents[0]?.text).toContain(`Version: ${guide.contents[0]?._meta.guide.version}`);
  expect(guide.contents[0]?.text).toContain(`SHA-256: ${guide.contents[0]?._meta.guide.sha256}`);
  const context = toolResult.parse(await client.callTool({ name: 'design_get_context', arguments: { workingCopyId: h.project.workingCopyId } }));
  expect(JSON.parse(context.content[0]?.text ?? '{}')).toMatchObject({ ok: true, data: { guide: guide.contents[0]?._meta.guide, skillVersions: { 'helpra-design': guide.contents[0]?._meta.guide.version } } });
  const response = await fetch(origin + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' }, body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: GUIDE_URI } }) });
  expect(response.status).toBe(200); expect((await response.json()).result).toEqual(guide);
  expect((await fetch(origin + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
  await expect(client.readResource({ uri: 'helpra-design://guides/../../etc/passwd' })).rejects.toThrow();
  const query = toolResult.parse(await client.callTool({ name: 'design_query_graph', arguments: { workingCopyId: h.project.workingCopyId, kind: 'canvas', limit: 1 } }));
  expect(JSON.parse(query.content[0]?.text ?? '{}')).toMatchObject({ ok: true, data: { coverage: { metadata: 'missing', runtimeVerified: false }, items: [{ type: 'node' }] } });
 });
 test('guide tool rejects every extra URI, path, project or actor input', async () => {
  for (const input of [{ uri: GUIDE_URI }, { path: '../../etc/passwd' }, { workingCopyId: h.project.workingCopyId }, { actor: { kind: 'human', trustedLocal: true } }]) {
   const result = toolResult.parse(await client.callTool({ name: 'design_get_guide', arguments: input }));
   expect(result.isError).toBe(true);
   expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
   for (const credential of [human, agent]) expect((await rest('design_get_guide', input, credential)).status).toBe(400);
  }
 });
 test('guide tool fails closed for unavailable, empty or invalid provider output without caching a prior success', async () => {
  const bundle = await createLocalGuide()();
  const provider = vi.spyOn(design, 'getGuide');
  expect((await rest('design_get_guide', {})).status).toBe(200);
  provider.mockRejectedValueOnce(new DesignError('publication_invalid', 'Verified guide provider unavailable'));
  expect(await (await rest('design_get_guide', {})).json()).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
  for (const invalid of [{ ...bundle, text: '' }, { ...bundle, text: '  \n' }, { ...bundle, identity: { ...bundle.identity, version: 'invalid' } }, { ...bundle, identity: { ...bundle.identity, sha256: 'invalid' } }]) {
   provider.mockResolvedValueOnce(invalid);
   const result = toolResult.parse(await client.callTool({ name: 'design_get_guide', arguments: {} }));
   expect(result.isError).toBe(true);
   expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
  }
  expect((await rest('design_get_guide', {})).status).toBe(200);
 });
 test('system MCP metadata is bounded, full is exact, REST defaults stay compatible', async () => {
  const workingCopyId = h.project.workingCopyId;
  const contentRevision = (await h.workspace.revision(workingCopyId)).contentRevision;
  const read = async (extra: Record<string, unknown> = {}) => toolResult.parse(await client.callTool({ name: 'design_get_system', arguments: { workingCopyId, contentRevision, ...extra } }));
  const compact = await read(), full = await read({ detail: 'full' });
  expect(compact.isError).toBe(false); expect(full.isError).toBe(false);
  const metadata = JSON.parse(compact.content[0]!.text!).data;
  const expanded = JSON.parse(full.content[0]!.text!).data;
  expect(metadata).not.toHaveProperty('tokenBuild');
  expect(metadata.tokenSummary).toMatchObject({ passed: true, themes: [{ theme: 'light', tokenCount: expect.any(Number) }, { theme: 'dark', tokenCount: expect.any(Number) }] });
  expect(metadata.coverage).toMatchObject({ complete: false, unknown: 1 });
  for (const key of ['system', 'rules', 'contentRevision', 'coverage', 'guide']) expect(metadata[key]).toEqual(expanded[key]);
  const ordered = (items: { id: string }[]) => items.toSorted((a, b) => a.id.localeCompare(b.id));
  expect(ordered(metadata.components)).toEqual(ordered(expanded.components));
  expect(expanded.tokenBuild.light.css).toContain(':root');
  expect(expanded.tokenBuild.dark.catalog.length).toBeGreaterThan(0);
  const legacy = await (await rest('design_get_system', { workingCopyId, contentRevision })).json();
  expect(legacy.ok).toBe(true); expect(legacy.data.tokenBuild).toEqual(expanded.tokenBuild);
  expect(ordered(legacy.data.components)).toEqual(ordered(expanded.components));
  const compactBytes = Buffer.byteLength(JSON.stringify(compact)), fullBytes = Buffer.byteLength(JSON.stringify(full));
  expect(compactBytes).toBeLessThan(16 * 1024); expect(fullBytes).toBeGreaterThan(compactBytes * 5);
  console.info('MCP fixture response bytes', { compactBytes, fullBytes });
  const tool = (await client.listTools()).tools.find(item => item.name === 'design_get_system')!;
  expect(tool.inputSchema.properties).toHaveProperty('detail'); expect(tool.description).toContain('MCP default');
  for (const extra of [{ detail: 'invalid' }, { detail: 'full', browser: { kind: 'catalog' } }, { contentRevision: `sha256:${'f'.repeat(64)}` }]) expect((await read(extra)).isError).toBe(true);
 });
 test('saved system catalog/file reuse authenticated stateless SDK resource delivery', async () => {
  const catalog = toolResult.parse(await client.callTool({ name: 'design_get_system', arguments: { workingCopyId: h.project.workingCopyId, browser: { kind: 'catalog' } } }));
  const value = z.object({ ok: z.literal(true), data: systemBrowserResultSchema }).parse(JSON.parse(catalog.content[0]?.text ?? '{}'));
  expect(value.data.browser.kind).toBe('catalog');
  const file = toolResult.parse(await client.callTool({ name: 'design_get_system', arguments: { workingCopyId: h.project.workingCopyId, contentRevision: value.data.contentRevision, browser: { kind: 'file', path: 'design-system/system.json' } } }));
  const link = file.content.find(item => item.type === 'resource_link'); expect(link?.uri).toMatch(/^helpra-design:\/\/resources\/resource-/);
  const fresh = await connect();
  try {
   const resource = z.object({ contents: z.array(z.object({ blob: z.string() })) }).parse(await fresh.readResource({ uri: link!.uri! }));
   expect(Buffer.from(resource.contents[0]!.blob, 'base64').toString('utf8')).toContain('system-helpra');
   expect((await fresh.listResources()).resources.map(item => item.uri)).toEqual([GUIDE_URI]);
  } finally { await fresh.close(); }
 });
 test('context, render, capture and resource bytes use the actual shared renderer', async () => {
  const workingCopyId = h.project.workingCopyId;
  const context = toolResult.parse(await client.callTool({ name: 'design_get_context', arguments: { workingCopyId } }));
  expect(JSON.parse(context.content[0]?.text ?? '{}')).toMatchObject({ ok: true, data: { workingCopyId } });
  const render = toolResult.parse(await client.callTool({ name: 'design_render', arguments: { workingCopyId, artboardId: 'artboard-landing-mobile' } }));
  expect(JSON.parse(render.content[0]?.text ?? '{}')).toMatchObject({ ok: true, data: { status: 'ready' } });
  const capture = toolResult.parse(await client.callTool({ name: 'design_screenshot_artboard', arguments: { workingCopyId, artboardId: 'artboard-landing-mobile' } }));
  const image = capture.content.find(item => item.type === 'image'), link = capture.content.find(item => item.type === 'resource_link');
  expect(Buffer.from(image?.data ?? '', 'base64').subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const resource = z.object({ contents: z.array(z.object({ blob: z.string() })).min(1) }).parse(await client.readResource({ uri: link?.uri ?? '' }));
  expect(resource.contents[0]?.blob).toBe(image?.data);
  const fresh = await connect();
  try { expect((await fresh.listResources()).resources.map(resource => resource.uri)).toEqual([GUIDE_URI]); expect(await fresh.readResource({ uri: link?.uri ?? '' })).toEqual(await client.readResource({ uri: link?.uri ?? '' })); } finally { await fresh.close(); }
  const exported = toolResult.parse(await client.callTool({ name: 'design_export', arguments: { workingCopyId, scope: { kind: 'artboards', ids: ['artboard-landing-mobile'] }, format: 'png' } }));
  expect(exported.isError).toBe(false); expect(exported.content.some(item => item.type === 'resource_link')).toBe(true);
  await expect(client.readResource({ uri: 'helpra-design://resources/../../.git/config' })).rejects.toThrow();
 });
});
