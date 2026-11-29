import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { FIND_ELEMENTS_RESPONSE_MAX_BYTES } from '../../src/contracts/find-elements.js';
import { createService } from '../../src/service/index.js';

const name = 'design_find_elements';
let directory: string, service: Awaited<ReturnType<typeof createService>>, client: Client;
beforeAll(async () => {
 directory = await mkdtemp(path.join(tmpdir(), 'element-transport-'));
 service = await createService({ stateDir: directory, controlPort: 0, previewPort: 0 });
 client = new Client({ name: 'element-transport-test', version: '1' });
 await client.connect(new StdioClientTransport({
  command: process.execPath, args: ['--import', 'tsx', 'src/service/stdio.ts'], stderr: 'pipe',
  env: { TMPDIR: directory, DESIGN_CONTROL_ORIGIN: service.controlOrigin, DESIGN_AGENT_TOKEN: service.agentToken },
 }));
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await client?.close(); await service?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

async function http(input: Record<string, unknown>) {
 const response = await fetch(service.controlOrigin + '/api/operations/' + name, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + service.agentToken }, body: JSON.stringify(input),
 });
 const bytes = Buffer.from(await response.arrayBuffer());
 expect(bytes.length).toBeLessThanOrEqual(FIND_ELEMENTS_RESPONSE_MAX_BYTES);
 return { status: response.status, result: JSON.parse(bytes.toString()) as unknown };
}
async function mcp(input: Record<string, unknown>) {
 const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: input }));
 expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(FIND_ELEMENTS_RESPONSE_MAX_BYTES);
 expect(response.isError).toBe(true);
 const block = response.content[0];
 if (block?.type !== 'text') throw new Error('Expected MCP error text');
 return JSON.parse(block.text) as unknown;
}
test('local HTTP and stdio report a bounded unknown field and allowed keys', async () => {
 const input = { workingCopyId: 'wc-fixture', ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['界'.repeat(256) + i, 'client value'])) };
 const response = await http(input);
 expect(response).toMatchObject({ status: 400, result: { ok: false, error: { code: 'invalid_input',
  details: { field: expect.any(String), reason: 'Unknown field', allowedKeys: expect.arrayContaining(['workingCopyId', 'selector']) },
 } } });
 expect(await mcp(input)).toEqual(response.result);
});

test('HTTP measures both final envelopes and stdio measures its additional text escaping', async () => {
 const resourceLimit = { ok: false, error: { code: 'resource_limit' } };
 const execute = vi.spyOn(service.operations, 'execute');
 const message = '界'.repeat(22_000);
 execute.mockResolvedValue({ ok: true, data: { message } });
 expect(await http({})).toMatchObject({ status: 429, result: resourceLimit });
 execute.mockResolvedValue({ ok: false, error: { code: 'invalid_input', message } });
 expect(await http({})).toMatchObject({ status: 429, result: resourceLimit });

 const escaped = { ok: false as const, error: { code: 'invalid_input', message: '\\'.repeat(20_000) } };
 execute.mockResolvedValue(escaped);
 expect(await http({})).toEqual({ status: 400, result: escaped });
 expect(await mcp({})).toMatchObject(resourceLimit);
});
