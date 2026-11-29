import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { annotationListResultSchema, type AnnotationValue } from '../../src/contracts/annotations.js';
import { operationSchemas } from '../../src/contracts/operations.js';
import { createDemoProject } from '../../src/project/demo.js';
import { listAnnotations } from '../../src/project/annotations.js';
import { createService } from '../../src/service/index.js';

const pageId = 'page-landing';
const pagePath = 'canvases/landing/pages/main/page.json';
const mutationResultSchema = z.object({ workingCopyId: z.string(), pageId: z.string(), annotationId: z.string(), contentRevision: z.string(), previousRevision: z.string(), changedPaths: z.array(z.string()), beforeSnapshot: z.string(), afterSnapshot: z.string() }).passthrough();
const exportResultSchema = z.object({ files: z.array(z.object({ resource: z.object({ id: z.string() }) })) });
const note: AnnotationValue = { kind: 'note', text: '  Агент 👋\n<script>plain text</script>  ', position: { x: 25, y: -10 }, width: 300, fontSize: 18, weight: 500, italic: false, textColor: '#122334', noteFill: '#fFddAA' };

describe('shared HTTP and real stdio annotation operations', () => {
  let directory: string;
  let root: string;
  let workingCopyId: string;
  let service: Awaited<ReturnType<typeof createService>>;
  let client: Client;
  let sequence = 0;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra-annotation-service-'));
    root = path.join(directory, 'project');
    await createDemoProject(root);
    const uiDir = path.join(directory, 'ui');
    await mkdir(uiDir);
    await writeFile(path.join(uiDir, 'index.html'), '<!doctype html><title>Owned test service</title>');
    service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0, uiDir });
    workingCopyId = (await service.workspace.openProject({ rootPath: root })).workingCopyId;
    client = new Client({ name: 'annotation-test-agent', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/service/stdio.ts'], cwd: process.cwd(), env: { PATH: process.env.PATH ?? '', DESIGN_CONTROL_ORIGIN: service.controlOrigin, DESIGN_AGENT_TOKEN: service.agentToken }, stderr: 'pipe' }));
  });
  afterAll(async () => { await client?.close(); await service?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

  const http = (name: string, body: unknown, token = service.agentToken, origin = service.controlOrigin) => fetch(`${origin}/api/operations/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const success = async <T>(response: Response, schema: z.ZodType<T>): Promise<T> => {
    expect(response.status).toBe(200);
    return z.object({ ok: z.literal(true), data: schema }).parse(await response.json()).data;
  };
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const result = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()), isError: z.boolean().optional() }).parse(await client.callTool({ name, arguments: args }));
    const text = result.content.find((item) => item.type === 'text')?.text;
    if (!text) throw new Error('MCP omitted JSON result');
    return { result, envelope: JSON.parse(text) as unknown };
  };
  const mcpSuccess = async <T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> => {
    const { result, envelope } = await mcp(name, args);
    expect(result.isError).toBe(false);
    return z.object({ ok: z.literal(true), data: schema }).parse(envelope).data;
  };
  const base = async () => ({ workingCopyId, pageId, operationId: `transport-annotation-${++sequence}`, expectedRevision: (await service.workspace.revision(workingCopyId)).contentRevision });

  it('discovers both strict schemas from the common registry and keeps read-only source stable', async () => {
    const before = await service.workspace.revision(workingCopyId);
    const httpOperations = z.object({ ok: z.literal(true), data: z.array(z.object({ name: z.string(), inputSchema: z.record(z.string(), z.unknown()) })) }).parse(await (await fetch(`${service.controlOrigin}/api/operations`, { headers: { Authorization: `Bearer ${service.agentToken}` } })).json());
    const tools = await client.listTools();
    for (const name of ['design_list_annotations', 'design_mutate_annotation'] as const) {
      const tool = tools.tools.find((entry) => entry.name === name);
      const operation = httpOperations.data.find((entry) => entry.name === name);
      expect(operation?.inputSchema).toEqual(z.toJSONSchema(operationSchemas[name], { unrepresentable: 'any' }));
      expect(tool?.inputSchema).toMatchObject({ ...operation?.inputSchema, type: 'object' });
      expect(tool?.inputSchema.properties).toHaveProperty('workingCopyId');
    }
    const read = await success(await http('design_list_annotations', { workingCopyId, pageId }), annotationListResultSchema);
    expect(read.annotations).toEqual([]);
    expect(await mcpSuccess('design_list_annotations', { workingCopyId, pageId }, annotationListResultSchema)).toEqual(read);
    expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(before.contentRevision);
    expect(await readFile(path.join(root, pagePath), 'utf8')).not.toContain('annotations');
  });

  it('creates through HTTP and edits through MCP, then reverses direction with the same source', async () => {
    const created = await success(await http('design_mutate_annotation', { ...await base(), kind: 'create', value: note }), mutationResultSchema);
    expect(created.changedPaths).toEqual([pagePath]);
    const patched = await mcpSuccess('design_mutate_annotation', { ...await base(), kind: 'update', id: created.annotationId, value: { text: 'MCP edited\nКириллица 👋', noteFill: '#ABCDEF' } }, mutationResultSchema);
    expect(patched.pageId).toBe(pageId);
    const text: AnnotationValue = { kind: 'text', position: { x: -3, y: 5 }, width: 120, text: '<b>literal</b>', fontSize: 16, weight: 400, italic: true, textColor: '#000000' };
    const second = await mcpSuccess('design_mutate_annotation', { ...await base(), kind: 'create', value: text }, mutationResultSchema);
    await success(await http('design_mutate_annotation', { ...await base(), kind: 'update', id: second.annotationId, value: { width: 420 } }), mutationResultSchema);
    const read = await success(await http('design_list_annotations', { workingCopyId, pageId }), annotationListResultSchema);
    expect(read.annotations).toEqual([{ ...note, id: created.annotationId, text: 'MCP edited\nКириллица 👋', noteFill: '#ABCDEF' }, { ...text, id: second.annotationId, width: 420 }]);
    expect(await mcpSuccess('design_list_annotations', { workingCopyId, pageId }, annotationListResultSchema)).toEqual(read);
    expect(JSON.parse(await readFile(path.join(root, pagePath), 'utf8')).annotations).toEqual(read.annotations);
    const frozen = await mcpSuccess('design_list_annotations', { workingCopyId, pageId, contentRevision: created.contentRevision }, annotationListResultSchema);
    expect(frozen.annotations).toEqual([{ ...note, id: created.annotationId }]);
  });

  it('uses identical stale/invalid/missing errors and preserves credential and preview boundaries', async () => {
    const stale = { ...await base(), kind: 'create', value: note };
    const human = await success(await http('design_mutate_annotation', { ...await base(), kind: 'create', value: note }, service.token), mutationResultSchema);
    const cases: Array<{ input: Record<string, unknown>; status: number; code: string }> = [
      { input: stale, status: 409, code: 'source_conflict' },
      { input: { ...await base(), kind: 'update', id: human.annotationId, value: {} }, status: 400, code: 'invalid_input' },
      { input: { ...await base(), kind: 'create', value: note, actor: 'human' }, status: 400, code: 'invalid_input' },
      { input: { ...await base(), kind: 'delete', id: 'missing' }, status: 404, code: 'missing_reference' },
      { input: { ...await base(), kind: 'create', value: note, path: '../outside.json' }, status: 400, code: 'invalid_input' },
    ];
    const before = await service.workspace.revision(workingCopyId);
    for (const { input, status, code } of cases) {
      const response = await http('design_mutate_annotation', input);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ ok: false, error: { code } });
      const { result, envelope } = await mcp('design_mutate_annotation', input);
      expect(result.isError).toBe(true);
      expect(envelope).toMatchObject({ ok: false, error: { code } });
    }
    expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(before.contentRevision);
    expect((await http('design_list_annotations', { workingCopyId, pageId }, 'invalid-token')).status).toBe(401);
    expect((await http('design_list_annotations', { workingCopyId, pageId }, service.agentToken, service.previewOrigin)).status).not.toBe(200);
    expect((await http('design_list_annotations', { workingCopyId, pageId }, service.token)).status).toBe(200);
    await success(await http('design_mutate_annotation', { ...await base(), kind: 'update', id: human.annotationId, value: { text: 'Human edit' } }, service.token), mutationResultSchema);
    await success(await http('design_mutate_annotation', { ...await base(), kind: 'delete', id: human.annotationId }, service.token), mutationResultSchema);
  });

  it('exports exact frozen source ZIP bytes and reopens both types from its portable contents', async () => {
    const frozen = await success(await http('design_list_annotations', { workingCopyId, pageId }), annotationListResultSchema);
    const pageBytes = await service.workspace.readBytes(workingCopyId, pagePath, frozen.contentRevision);
    const created = await mcpSuccess('design_mutate_annotation', { ...await base(), kind: 'create', value: note }, mutationResultSchema);
    const exported = await success(await http('design_export', { workingCopyId, contentRevision: frozen.contentRevision, format: 'source', scope: { kind: 'project' } }), exportResultSchema);
    const file = exported.files[0];
    if (!file) throw new Error('Source export omitted file');
    const response = await fetch(`${service.controlOrigin}/api/resources/${file.resource.id}`, { headers: { Authorization: `Bearer ${service.agentToken}` } });
    expect(response.status).toBe(200);
    const archive = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(Buffer.from(archive[pagePath] ?? [])).toEqual(Buffer.from(pageBytes));
    expect(Buffer.from(archive[pagePath] ?? []).toString('utf8')).not.toContain(created.annotationId);
    const reopenedRoot = path.join(directory, 'reopened');
    for (const [filename, bytes] of Object.entries(archive)) {
      await mkdir(path.dirname(path.join(reopenedRoot, filename)), { recursive: true });
      await writeFile(path.join(reopenedRoot, filename), bytes);
    }
    const reopened = await service.workspace.openProject({ rootPath: reopenedRoot });
    expect((await listAnnotations(service.workspace, { workingCopyId: reopened.workingCopyId, pageId })).annotations).toEqual(frozen.annotations);
    expect(new Set(frozen.annotations.map((annotation) => annotation.kind))).toEqual(new Set(['text', 'note']));
    expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(created.contentRevision);
  });
});
