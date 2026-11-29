import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, expect, test } from 'vitest';
import type { OperationResult } from '../../src/contracts/common.js';
import { createMcpServer } from '../../src/service/mcp.js';

let result: OperationResult<unknown> = { ok: true, data: {} };
let client: Client | undefined;
let server: ReturnType<typeof createMcpServer> | undefined;
async function connect(): Promise<Client> {
 server = createMcpServer({
  listOperations: async () => [{ name: 'design_list_projects', inputSchema: { type: 'object', properties: {} } }, { name: 'design_get_guide', inputSchema: { type: 'object', properties: {} } }],
  execute: async () => result,
  guide: async () => { throw new Error('unused'); },
  resource: async () => { throw new Error('unused'); },
 });
 const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
 client = new Client({ name: 'structured-result-test', version: '1' });
 await server.connect(serverTransport); await client.connect(clientTransport);
 return client;
}
afterEach(async () => { await client?.close(); await server?.close(); client = undefined; server = undefined; });

test('SDK receives the identical successful object in text and structuredContent without changing tool schemas', async () => {
 const sdk = await connect();
 result = { ok: true, data: { projects: [{ name: 'Проект', revision: 'r1' }], nested: { value: true } } };
 const tools = await sdk.listTools();
 expect(tools.tools.every(tool => tool.outputSchema === undefined)).toBe(true);
 const response = CallToolResultSchema.parse(await sdk.callTool({ name: 'design_list_projects', arguments: {} }));
 expect(response.isError).toBe(false);
 const block = response.content[0]; if (!block || block.type !== 'text') throw new Error('missing text');
 expect(JSON.parse(block.text)).toEqual(result);
 expect(response.structuredContent).toEqual(result);
});

test('errors, non-object results, binary content and large JSON keep the legacy response only', async () => {
 const sdk = await connect();
 const cases: OperationResult<unknown>[] = [
  { ok: false, error: { code: 'forbidden', message: 'safe error' } },
  { ok: true, data: ['array'] },
  { ok: true, data: { chunk: { encoding: 'base64', content: 'AAEC' } } },
  { ok: true, data: { nested: [{ blob: 'AAEC' }] } },
  { ok: true, data: { nested: 'data:image/png;base64,AAEC' } },
  { ok: true, data: { text: 'x'.repeat(16 * 1024) } },
 ];
 for (const item of cases) {
  result = item;
  const response = CallToolResultSchema.parse(await sdk.callTool({ name: 'design_list_projects', arguments: {} }));
  expect(response.structuredContent).toBeUndefined();
  expect(response.isError).toBe(!item.ok);
  const block = response.content[0]; if (!block || block.type !== 'text') throw new Error('missing text');
  expect(JSON.parse(block.text)).toEqual(item);
 }
});

test('the structured size cap counts UTF-8 bytes rather than characters', async () => {
 const sdk = await connect();
 for (const [length, expected] of [[6000, true], [8200, false]] as const) {
  result = { ok: true, data: { text: 'я'.repeat(length) } };
  const response = CallToolResultSchema.parse(await sdk.callTool({ name: 'design_list_projects', arguments: {} }));
  expect(response.isError).toBe(false);
  const block = response.content[0]; if (!block || block.type !== 'text') throw new Error('missing text');
  expect(JSON.parse(block.text)).toEqual(result);
  if (expected) expect(response.structuredContent).toEqual(result);
  else expect(response.structuredContent).toBeUndefined();
 }
});

test('compact limits are enforced on the final response without failing an existing fitting text result', async () => {
 const sdk = await connect();
 result = { ok: true, data: { text: 'q'.repeat(3000) } };
 const response = CallToolResultSchema.parse(await sdk.callTool({ name: 'design_get_guide', arguments: {} }));
 expect(response.isError).toBe(false);
 expect(response.structuredContent).toBeUndefined();
 expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(4 * 1024);
 const block = response.content[0]; if (!block || block.type !== 'text') throw new Error('missing text');
 expect(JSON.parse(block.text)).toEqual(result);
 result = { ok: true, data: { text: 'q'.repeat(5000) } };
 const failure = CallToolResultSchema.parse(await sdk.callTool({ name: 'design_get_guide', arguments: {} }));
 expect(failure.isError).toBe(true);
 const failureBlock = failure.content[0]; if (!failureBlock || failureBlock.type !== 'text') throw new Error('missing text');
 expect(JSON.parse(failureBlock.text)).toMatchObject({ ok: false, error: { code: 'resource_limit' } });
 expect(failure.structuredContent).toBeUndefined();
});
