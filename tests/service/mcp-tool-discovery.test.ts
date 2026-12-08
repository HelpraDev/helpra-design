import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { operationSchemas, type OperationName } from '../../src/contracts/operations.js';
import { createMcpServer } from '../../src/service/mcp.js';

const operations = (Object.keys(operationSchemas) as OperationName[]).map(name => ({
 name, inputSchema: z.toJSONSchema(operationSchemas[name], { unrepresentable: 'any', io: 'input' }),
}));
const server = createMcpServer({
 listOperations: async () => operations,
 execute: async () => { throw new Error('Discovery does not execute tools'); },
 guide: async () => { throw new Error('Unexpected guide read'); },
 resource: async () => { throw new Error('Unexpected resource read'); },
});
const client = new Client({ name: 'tool-discovery-test', version: '1' });
let tools: Awaited<ReturnType<Client['listTools']>>['tools'];

beforeAll(async () => {
 const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
 await server.connect(serverTransport);
 await client.connect(clientTransport);
 ({ tools } = await client.listTools());
});
afterAll(async () => { await client.close(); await server.close(); });

test('tools/list provides a substantive description for every registered tool', () => {
 expect(tools.map(tool => tool.name).sort()).toEqual(operations.map(operation => operation.name).sort());
 expect(tools.filter(({ description }) => (description?.trim().length ?? 0) < 20 ||
  description?.startsWith('Helpra Design operation:')).map(tool => tool.name)).toEqual([]);
});

test('tools/list exposes top-level object properties for each tool that accepts arguments', () => {
 expect(tools.filter(tool => tool.inputSchema.type !== 'object').map(tool => tool.name)).toEqual([]);
 expect(tools.filter(tool => Object.keys(tool.inputSchema.properties ?? {}).length === 0)
  .map(tool => tool.name).sort()).toEqual(['design_list_design_systems', 'design_list_projects']);
});

test.each([
 ['design_clone_project', 'anyOf', ['branch', 'designSubdir', 'destination', 'operationId', 'repository', 'slug', 'sourceWorkingCopyId'], []],
 ['design_manage_design_system_themes', 'oneOf', ['action', 'colorScheme', 'expectedRevision', 'forceDetach', 'fromThemeId', 'label', 'patches', 'systemId', 'theme', 'themeId', 'themeIds'], ['action', 'expectedRevision', 'systemId']],
 ['design_upsert_ds_doc', 'anyOf', ['docPath', 'expectedRevision', 'expectedSha256', 'hunks', 'markdown', 'order', 'systemId'], ['docPath', 'expectedRevision', 'systemId']],
 ['design_mutate_annotation', 'oneOf', ['expectedRevision', 'id', 'kind', 'operationId', 'pageId', 'value', 'workingCopyId'], ['expectedRevision', 'kind', 'operationId', 'pageId', 'workingCopyId']],
 ['design_touch_recent', 'oneOf', ['canvasId', 'kind', 'pageId', 'systemId', 'workingCopyId'], ['kind']],
] as const)('%s keeps its strict alternatives and exposes every branch field', (name, keyword, properties, required) => {
 const schema = tools.find(tool => tool.name === name)?.inputSchema;
 expect(schema?.[keyword]).toEqual(operations.find(operation => operation.name === name)?.inputSchema[keyword]);
 expect(Object.keys(schema?.properties ?? {}).sort()).toEqual(properties);
 expect([...(schema?.required ?? [])].sort()).toEqual(required);
});

const expectedRevision = 'sha256:' + 'a'.repeat(64);
const systemEdit = { systemId: 'system', expectedRevision };
const documentEdit = { ...systemEdit, docPath: 'docs/guide.md' };
const annotationEdit = { workingCopyId: 'project', operationId: 'edit', pageId: 'page', expectedRevision };
const jsonSchemaValidator = new AjvJsonSchemaValidator();

test.each([
 ['design_find_elements', { workingCopyId: 'project' }],
 ['design_extract_html_component', { workingCopyId: 'project', expectedRevision, operationId: 'extract', name: 'button' }],
] as const)('%s advertises a portable selector pattern with the same grammar as the service', (name, input) => {
 const tool = tools.find(tool => tool.name === name);
 if (!tool) throw new Error(`Missing tool ${name}`);
 const property = z.object({ pattern: z.string() }).parse(tool.inputSchema.properties?.selector);
 expect(property.pattern).not.toMatch(/\\u[\da-f]{4}|\(\?!/i);
 const validate = jsonSchemaValidator.getValidator(tool.inputSchema);
 for (const [selector, valid] of [
  ['button.primary#submit[data-label="Да, продолжить"],\u2028#cancel', true],
  ["button[data-label='Да, продолжить']", true],
  ['button[data-label="Да\u2028продолжить"]', false],
  ["button[data-label='Да\u2029продолжить']", false],
  ['button > span', false],
  ['button,', false],
 ] as const) {
  const toolInput = { ...input, selector };
  expect(validate(toolInput)).toMatchObject({ valid });
  expect(operationSchemas[name].safeParse(toolInput).success).toBe(valid);
 }
});

test.each([
 ['design_clone_project', [{ sourceWorkingCopyId: 'project', slug: 'copy' }, { repository: 'https://example.org/repo', destination: 'copy' }], { sourceWorkingCopyId: 'project', destination: 'copy' }],
 ['design_manage_design_system_themes', [{ ...systemEdit, action: 'reorder', themeIds: ['light', 'dark'] }, { ...systemEdit, action: 'remove', themeId: 'extra' }], { ...systemEdit, action: 'remove', themeIds: ['light', 'dark'] }],
 ['design_upsert_ds_doc', [{ ...documentEdit, markdown: '# Overview' }, { ...documentEdit, hunks: [{ oldText: 'old', newText: 'new' }] }], { ...documentEdit, markdown: '# Overview', hunks: [{ oldText: 'old', newText: 'new' }] }],
 ['design_mutate_annotation', [{ ...annotationEdit, kind: 'update', id: 'note', value: { text: 'Updated' } }, { ...annotationEdit, kind: 'delete', id: 'note' }], { ...annotationEdit, kind: 'delete', id: 'note', value: { text: 'Updated' } }],
 ['design_touch_recent', [{ kind: 'canvas', workingCopyId: 'project', canvasId: 'canvas' }, { kind: 'design_system', systemId: 'system' }], { kind: 'canvas', systemId: 'system' }],
] as const)('%s advertises valid alternatives and rejects mixed arguments', (name, valid, invalid) => {
 const tool = tools.find(tool => tool.name === name);
 if (!tool) throw new Error(`Missing tool ${name}`);
 const validate = jsonSchemaValidator.getValidator(tool.inputSchema);
 for (const input of valid) {
  expect(operationSchemas[name].safeParse(input).success).toBe(true);
  expect(validate(input)).toMatchObject({ valid: true });
 }
 expect(operationSchemas[name].safeParse(invalid).success).toBe(false);
 expect(validate(invalid)).toMatchObject({ valid: false });
});
