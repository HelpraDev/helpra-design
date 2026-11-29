import { readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { FIND_ELEMENTS_RESPONSE_MAX_BYTES, findElementsOutputSchema, type FindElementsInput } from '../../src/contracts/find-elements.js';
import { hashBytes } from '../../src/project/paths.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { createService } from '../../src/service/index.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { serverFixture } from './server-harness.js';

const count = 121;
const label = (i: number) => i + ' ' + '界😀"\\'.repeat(46);
const bulk = Array.from({ length: count }, (_, i) => '<li class="bulk">' + label(i) + '</li>').join('');
const buttons = '<button id="one" class="z Action Action" role="tab switch" data-note="x ] y"><b>Go &amp; see</b></button>' +
 '<BUTTON id="two" class="Action z" role="tab switch" data-note="x ] y"><b> Different   Copy </b></BUTTON>';
const source = '<!doctype html><title>Head only</title><body>' + buttons + '<table><tr><td>Cell</td></tr></table><ul>' + bulk + '</ul></body>';
const operation = 'design_find_elements';
const success = z.object({ ok: z.literal(true), data: findElementsOutputSchema });

describe('published static element search', () => {
 let fixture: Awaited<ReturnType<typeof serverFixture>>, service: Awaited<ReturnType<typeof createService>>, workingCopyId: string;
 beforeAll(async () => {
  fixture = await serverFixture(async root => {
   await writeFile(path.join(root, 'src/landing.html'), source);
   await writeFile(path.join(root, 'src/client.tsx'), 'export default () => <main><button className="go">JSX &amp; text</button>{unresolved()}<Foreign /></main>');
  });
  service = await createService(fixture);
  workingCopyId = (await service.workspace.listWorkingCopies()).find(p => p.projectId === fixture.business.projectId)!.workingCopyId;
 });
 afterAll(async () => { await service?.close(); if (fixture) await rm(fixture.directory, { recursive: true, force: true }); });
 const actor = { kind: 'agent', trustedLocal: false } as const;
 const call = (input: Partial<FindElementsInput>) => service.operations.execute(operation, { workingCopyId, ...input }, actor);
 const page = async (input: Partial<FindElementsInput>) => success.parse(await call(input)).data;
 const rest = (endpoint: string, body: unknown) => new Promise<Buffer>((resolve, reject) => {
  const req = request(service.controlListenerOrigin + endpoint, { method: 'POST', headers: {
   Host: new URL(service.controlOrigin).host, Authorization: 'Bearer ' + fixture.agentToken,
   'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
  } }, res => {
   const chunks: Buffer[] = []; res.on('data', (chunk: Buffer) => chunks.push(chunk)); res.on('error', reject);
   res.on('end', () => resolve(Buffer.concat(chunks)));
  });
  req.on('error', reject); req.end(JSON.stringify(body));
 });
 const rpc = async (method: string, params: unknown) => {
  const response = await rest('/mcp', { jsonrpc: '2.0', id: 1, method, params });
  return z.object({ result: z.unknown() }).parse(JSON.parse(response.toString())).result;
 };

 test('intersects the exact compound selector, normalized text, structural hash and native scope', async () => {
  const scope = { canvasId: 'canvas-landing', pageId: 'page-landing' };
  const selector = 'BUTTON.Action[ROLE][data-note="x ] y"]';
  const all = await page({ scope, selector });
  const leaf = hashBytes(JSON.stringify(['helpra-structure-v1', 'b', [], [], []]));
  const structuralHash = hashBytes(JSON.stringify(['helpra-structure-v1', 'button', ['tab', 'switch'], ['Action', 'z'], [leaf]]));
  expect(all).toMatchObject({ workingCopyId, contentRevision: fixture.business.contentRevision, total: 4, coverage: { complete: true, known: 2, unknown: 0 } });
  expect(all.matches.map(m => m.textSnippet)).toEqual(['Go & see', 'Different Copy', 'Go & see', 'Different Copy']);
  for (const row of all.matches) expect(row).toMatchObject({ structuralHash, clusterId: structuralHash, clusterCount: 4,
   sourcePath: 'src/landing.html', fileHash: hashBytes(source), selectorHint: 'button.Action.z' });
  const one = await page({ scope: { ...scope, artboardId: 'artboard-landing-mobile' }, selector: '.Action[id=one]', text: '  GO  & SEE ', structuralHash });
  expect(one).toMatchObject({ workingCopyId, contentRevision: fixture.business.contentRevision, total: 1, matches: [{ artboardId: 'artboard-landing-mobile', clusterCount: 1 }] });
  expect(one.nextCursor).toBeUndefined();
  for (const input of [{ selector: 'button.action' }, { selector: 'tbody' }, { selector: 'title' }, { scope: { ...scope, artboardId: 'artboard-admin-desktop' } }]) {
   expect(await page({ scope, ...input })).toMatchObject({ workingCopyId, contentRevision: fixture.business.contentRevision, matches: [], total: 0 });
  }
  expect((await page({ scope, selector: 'tr' })).total).toBe(2);
  expect((await page({ scope, selector: '#one, tr' })).total).toBe(4);
  for (const selector of ['button b', 'button:first-child', '[role~=tab]', 'button,']) expect(await call({ selector })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
 });

 test('unexecuted JSX returns static descendants with bounded partial coverage', async () => {
  const result = await page({ scope: { pageId: 'page-app' }, selector: 'button.go', text: 'jsx & text' });
  expect(result).toMatchObject({ total: 5, coverage: { known: 0, unknown: 5, complete: false } });
  expect(result.warnings).toEqual(result.coverage.warnings);
  expect(result.warnings).toEqual([{ code: 'partial_static_source', severity: 'warning', message: expect.stringMatching(/^[^/\\]{1,512}$/u), path: 'src/client.tsx' }]);
 });

 test('actual REST and MCP short pages preserve every occurrence and the saved identity', async () => {
  const tools = ListToolsResultSchema.parse(await rpc('tools/list', {})).tools;
  expect(tools.find(t => t.name === operation)).toMatchObject({ annotations: { readOnlyHint: true }, inputSchema: { required: ['workingCopyId'], additionalProperties: false } });
  const lease = vi.spyOn(WorkBudget.prototype, 'run');
  const noLiveScan = vi.spyOn(service.workspace, 'revision').mockRejectedValue(new Error('Expected saved publication'));
  try {
   const snippets: string[] = [], scope = { artboardId: 'artboard-landing-mobile' };
   let cursor: string | undefined;
   do {
    const input = { workingCopyId, scope, selector: 'li.bulk', limit: cursor ? 17 : 100, cursor };
    const http = await rest('/api/operations/' + operation, input);
    const tool = CallToolResultSchema.parse(await rpc('tools/call', { name: operation, arguments: input }));
    expect(http.length).toBeLessThanOrEqual(FIND_ELEMENTS_RESPONSE_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(tool))).toBeLessThanOrEqual(FIND_ELEMENTS_RESPONSE_MAX_BYTES);
    const text = tool.content[0];
    if (text?.type !== 'text') throw new Error('Expected MCP text');
    const result = success.parse(JSON.parse(text.text)).data;
    expect(result).toEqual(success.parse(JSON.parse(http.toString())).data);
    expect(result).toMatchObject({ workingCopyId, contentRevision: fixture.business.contentRevision, total: count });
    expect(result.matches.length).toBeGreaterThan(0);
    if (!cursor) expect(result.matches.length).toBeLessThan(100);
    expect(result.matches.every(row => row.clusterCount === count)).toBe(true);
    snippets.push(...result.matches.map(row => row.textSnippet));
    expect(snippets.length).toBeLessThanOrEqual(count);
    cursor = result.nextCursor;
   } while (cursor);
   expect(snippets).toEqual(Array.from({ length: count }, (_, i) => label(i)));
   const leases = lease.mock.calls.length;
   await page({ scope, limit: 1 });
   expect(lease).toHaveBeenCalledTimes(leases + 1);
  } finally { lease.mockRestore(); noLiveScan.mockRestore(); }
 });

 test('canonical query binding permits equivalent predicates and rejects edited offsets or selectors', async () => {
  const input = { selector: 'BUTTON[ID].Action, .nonexistent', limit: 1 };
  const first = await page(input), cursor = first.nextCursor!;
  const equivalent = await page({ selector: '.nonexistent, button.Action[id].Action', cursor, limit: 3 });
  expect(equivalent.total).toBe(first.total);
  expect(equivalent.matches[0]?.textSnippet).toBe('Different Copy');
  const altered = Buffer.from(JSON.stringify([first.contentRevision, 3])).toString('base64url') + '.' + cursor.split('.')[1];
  for (const change of [{ cursor: 'bad' }, { cursor: cursor + '=' }, { cursor: altered }, { cursor, text: 'go' }, { cursor, selector: 'button.Action[id], .different' },
   { cursor, contentRevision: 'sha256:' + 'a'.repeat(64) }, { cursor, workingCopyId: (await service.workspace.listWorkingCopies()).find(p => p.workingCopyId !== workingCopyId)!.workingCopyId }]) {
   expect(await call({ ...input, ...change })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
 });

 test('a linked or corrupt saved member fails even when live source still matches', async () => {
  const original = path.join(fixture.roots.business, 'src/landing.html');
  const saved = path.join(fixture.roots.business, historyPrefix(fixture.business.contentRevision), 'files/src/landing.html');
  const input = { scope: { artboardId: 'artboard-landing-desktop' } };
  await rename(saved, saved + '.held');
  try {
   // The linked file has identical bytes but is outside the immutable snapshot.
   await symlink(original, saved);
   expect(await call(input)).toMatchObject({ ok: false, error: { code: 'forbidden_path' } });
   await rm(saved);
   await writeFile(saved, Buffer.alloc((await readFile(original)).length));
   expect(await call(input)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  } finally { await rm(saved, { force: true }); await rename(saved + '.held', saved); }
 });
});
