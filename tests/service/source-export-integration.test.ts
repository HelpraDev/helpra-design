import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { expect, test } from 'vitest';
import { sourceExportResultSchema } from '../../src/contracts/source-export.schemas.js';
import { createWorkspaceService } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { publicationStatusFixture } from './publication-status-harness.js';
import { serverFixture } from './server-harness.js';

const envelope = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });
const configuredFetch: typeof fetch = async (url, init) => new Promise<Response>((resolve, reject) => {
 const outgoing = request(String(url), { method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)), signal: init?.signal ?? undefined }, incoming => {
  const chunks: Buffer[] = []; incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
  incoming.once('end', () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: Object.fromEntries(Object.entries(incoming.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value ?? ''])) })));
  incoming.once('error', reject);
 }); outgoing.once('error', reject); outgoing.end(typeof init?.body === 'string' ? init.body : undefined);
});

// The publication host uses POSIX ownership and filesystem primitives.
test.runIf(process.platform !== 'win32')('actual SDK prepare/get obtains a streamed source archive with reader and publisher roles', async () => {
 const fixture = await serverFixture(), publisher = 'p'.repeat(43), spool = path.join(fixture.directory, 'source-spool');
 await mkdir(spool, { mode: 0o700 });
 fixture.server.sourceExport = { directory: spool, quotaBytes: 200 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 };
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 const gateway = await publicationStatusFixture(fixture.directory, () => service?.controlListenerOrigin ?? 'http://127.0.0.1:1', fixture.server.controlOrigin, fixture.agentToken, publisher);
 const clients: Client[] = [];
 try {
  fixture.server.publish = gateway.publish;
  service = await createService({ ...fixture, publisherToken: publisher });
  const main = service;
  for (const token of [fixture.agentToken, publisher]) {
   const client = new Client({ name: 'source-export-fixture', version: '1' }); clients.push(client);
   await client.connect(new StreamableHTTPClientTransport(new URL(gateway.statusOrigin + '/mcp'), { fetch: configuredFetch, requestInit: { headers: { Host: new URL(fixture.server.controlOrigin).host, Authorization: `Bearer ${token}` } } }));
  }
  const reader = clients[0], writer = clients[1]; if (!reader || !writer) throw new Error('Fixture clients unavailable');
  const readTools = (await reader.listTools()).tools, publishTools = (await writer.listTools()).tools;
  expect(readTools).toHaveLength(26); expect(publishTools).toHaveLength(28);
  for (const name of ['design_prepare_source_export', 'design_get_source_export']) {
   expect(readTools.map(tool => tool.name)).toContain(name);
   expect(publishTools.map(tool => tool.name)).toContain(name);
  }
  const projects = await service.workspace.listWorkingCopies(), project = projects[0];
  if (!project) throw new Error('Fixture project unavailable');
  const revision = (await service.workspace.revision(project.workingCopyId)).contentRevision;
  const input = { workingCopyId: project.workingCopyId, contentRevision: revision, requestId: 'sdk-source' };
  const call = async (name: string, args: Record<string, unknown>) => {
   const response = envelope.parse(await reader.callTool({ name, arguments: args }));
   return JSON.parse(response.content.find(item => item.type === 'text')?.text ?? '{}') as unknown;
  };
  expect(await call('design_prepare_source_export', { ...input, path: '../foreign' })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  const first = z.object({ ok: z.literal(true), data: sourceExportResultSchema }).parse(await call('design_prepare_source_export', input)).data;
  expect(first.state).toBe('preparing');
  let ready = first;
  for (let count = 0; count < 500 && ready.state === 'preparing'; count++) {
   await new Promise(resolve => setTimeout(resolve, 20));
   ready = z.object({ ok: z.literal(true), data: sourceExportResultSchema }).parse(await call('design_get_source_export', { workingCopyId: input.workingCopyId, exportId: first.exportId })).data;
  }
  if (ready.state !== 'ready') throw new Error(`Fixture export did not complete: ${ready.state}`);
  expect(JSON.stringify(ready)).not.toContain(fixture.directory);
  const download = async (url: string, method = 'GET', headers: Record<string, string> = {}) => new Promise<{ status: number; data: Buffer; allowOrigin: string | undefined }>((resolve, reject) => {
   const outgoing = request(main.controlListenerOrigin + new URL(url).pathname, { method, headers: { Host: new URL(fixture.server.controlOrigin).host, ...headers }, signal: AbortSignal.timeout(5000) }, incoming => {
    const chunks: Buffer[] = []; incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.once('end', () => resolve({ status: incoming.statusCode ?? 0, data: Buffer.concat(chunks), allowOrigin: incoming.headers['access-control-allow-origin'] })); incoming.once('error', reject);
   }); outgoing.once('error', reject); outgoing.end();
  });
  const reply = await download(ready.download.url);
  expect(reply.status).toBe(200); expect(reply.data.length).toBe(ready.size);
  expect(`sha256:${createHash('sha256').update(reply.data).digest('hex')}`).toBe(ready.sha256);
  const crossSite = { Origin: 'https://untrusted.example.invalid', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  const crossDownload = await download(ready.download.url, 'GET', crossSite);
  expect(crossDownload.status).toBe(200); expect(crossDownload.data).toEqual(reply.data); expect(crossDownload.allowOrigin).toBeUndefined();
  expect((await download(ready.download.url, 'HEAD', crossSite)).status).toBe(200);
  const invalid = new URL(ready.download.url);
  invalid.pathname = invalid.pathname.slice(0, -1) + (invalid.pathname.endsWith('0') ? '1' : '0');
  expect((await download(invalid.href, 'GET', crossSite)).status).toBe(404);
  expect((await download(invalid.href, 'HEAD', crossSite)).status).toBe(404);
  expect((await download(ready.download.url, 'GET', { ...crossSite, Host: 'untrusted.example.invalid' })).status).toBe(403);
  expect((await download(ready.download.url, 'POST', crossSite)).status).toBe(403);
  expect((await download(`${fixture.server.controlOrigin}/api/operations/design_list_projects`, 'POST', crossSite)).status).toBe(403);
  expect((await download(`${fixture.server.controlOrigin}/api/health`, 'GET', crossSite)).status).toBe(403);
  const archive = path.join(fixture.directory, 'owned-source.zip'), restored = path.join(fixture.directory, 'restored-project');
  await writeFile(archive, reply.data);
  const script = 'import importlib.util,sys\ns=importlib.util.spec_from_file_location("helper",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)\nwith open(sys.argv[2],"rb") as source: m.restore(source,sys.argv[3],None,lambda:None)';
  await promisify(execFile)('python3', ['-B', '-c', script, path.join(process.cwd(), 'scripts/fetch-source-export.py'), archive, restored], { timeout: 20000 });
  const imported = await createWorkspaceService({ stateDir: path.join(fixture.directory, 'imported-state'), watch: false });
  try {
   const reopened = await imported.openProject({ rootPath: restored });
   expect(reopened.projectId).toBe(project.projectId); expect(reopened.contentRevision).toBe(revision);
   expect((await imported.getSnapshot(reopened.workingCopyId, revision)).contentRevision).toBe(revision);
  } finally { await imported.close(); }
  const replay = z.object({ ok: z.literal(true), data: sourceExportResultSchema }).parse(await call('design_prepare_source_export', input)).data;
  expect(replay).toMatchObject({ state: 'ready', exportId: ready.exportId, sha256: ready.sha256 });
  expect(await call('design_prepare_source_export', { ...input, contentRevision: `sha256:${'f'.repeat(64)}` })).toMatchObject({ ok: false, error: { code: 'operation_conflict' } });
  const old = z.object({ ok: z.literal(true), data: z.object({ id: z.string(), files: z.array(z.object({ sha256: z.string(), resource: z.object({ url: z.string() }) })).length(1) }) }).parse(await call('design_export', { workingCopyId: input.workingCopyId, contentRevision: revision, format: 'source', scope: { kind: 'project' } })).data;
  const legacy = z.object({ ok: z.literal(true), data: sourceExportResultSchema }).parse(await call('design_get_source_export', { workingCopyId: input.workingCopyId, exportId: old.id })).data;
  if (legacy.state !== 'ready') throw new Error('Legacy fixture export unavailable');
  const oldBytes = await download(legacy.download.url);
  expect(oldBytes.status).toBe(200);
  expect(`sha256:${createHash('sha256').update(oldBytes.data).digest('hex')}`).toBe(old.files[0]?.sha256);
  expect(old.files[0]?.resource.url).toMatch(/^\/api\/resources\//);
 } finally { await Promise.all(clients.map(client => client.close())); await service?.close(); await gateway.close(); await rm(fixture.directory, { recursive: true, force: true }); }
}, 30000);
