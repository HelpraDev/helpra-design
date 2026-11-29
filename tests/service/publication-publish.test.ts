import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { link, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request as httpRequest } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { createService } from '../../src/service/index.js';
import { readServerConfiguration } from '../../src/service/server-config.js';
import { PublicationPublisher, PUBLISH_SLOTS, publishFingerprint } from '../../src/publication/publish.js';
import { publicationPublishInputSchema, publicationPublishJobSchema, publicationPublishResultSchema } from '../../src/contracts/publication-publish.schemas.js';
import type { PublicationPublishInput } from '../../src/contracts/publication-publish.types.js';
import { serverFixture } from './server-harness.js';
import { main as cli } from '../../src/service/cli.js';
import { serverOrigin } from '../../src/service/client.js';
import { publicationStatusFixture } from './publication-status-harness.js';
import { insertPublicationIdentity } from '../../src/publication/publish-identity.js';

const tool = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })), isError: z.boolean().optional() });
const publisherToken = 'p'.repeat(43);
const sample = (operationId: string): PublicationPublishInput => ({ operationId, repository: 'example-org/design-assets', branch: 'dev', sourceCommit: 'a'.repeat(40), expected: { sourceCommit: 'b'.repeat(40), storeTreeDigest: `sha256:${'c'.repeat(64)}` } });
// Connect to the disposable listener while preserving its configured external Host.
const configuredFetch: typeof fetch = async (url, init) => new Promise<Response>((resolve, reject) => {
 const request = httpRequest(String(url), { method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)) }, response => {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => chunks.push(chunk));
  response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value ?? ''])) })));
  response.on('error', reject);
 });
 request.on('error', reject); request.end(typeof init?.body === 'string' ? init.body : undefined);
});

test('canonical fingerprints match host vectors independent of JSON ordering', async () => {
 const protocol = JSON.parse(await readFile('deploy/publication-ipc.json', 'utf8'));
 for (const vector of protocol.fingerprint.vectors) {
  expect(publishFingerprint(vector.request)).toBe(vector.sha256);
  expect(publishFingerprint(Object.fromEntries(Object.entries(vector.request).reverse()) as PublicationPublishInput)).toBe(vector.sha256);
 }
});

// The publication host uses POSIX ownership and filesystem primitives.
describe.runIf(process.platform !== 'win32')('durable bounded app IPC adapter', () => {
 let root: string, requestDirectory: string, resultDirectory: string, publisher: PublicationPublisher;
 let status: Awaited<ReturnType<typeof publicationStatusFixture>>;
 let configuration: ConstructorParameters<typeof PublicationPublisher>[0];
 beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'publish-ipc-'));
  status = await publicationStatusFixture(root, () => 'http://127.0.0.1:1', 'https://control.example.invalid', 'a'.repeat(43), publisherToken);
  requestDirectory = status.directories.requestDirectory; resultDirectory = status.directories.resultDirectory;
  configuration = { ...status.publish, gateway: { origin: status.statusOrigin, controlOrigin: 'https://control.example.invalid', publisherToken } };
  publisher = new PublicationPublisher(configuration); await publisher.initialize();
 });
 afterAll(async () => { await status?.close(); await rm(root, { recursive: true, force: true }); });
 test('restart repairs a crash between linking a request and removing its staging link', async () => {
  const input = sample('link-crash'), slot = path.join(requestDirectory, PUBLISH_SLOTS[0]!), temporary = path.join(requestDirectory, `.${PUBLISH_SLOTS[0]}.tmp`);
  await writeFile(temporary, JSON.stringify(input)); await link(temporary, slot);
  const restarted = new PublicationPublisher(configuration);
  await restarted.initialize();
  expect(await readdir(requestDirectory)).toEqual([PUBLISH_SLOTS[0]]);
  await expect(restarted.request(input)).rejects.toMatchObject({ code: 'service_unavailable' });
  await rm(slot);
  await writeFile(temporary, JSON.stringify(input)); await restarted.initialize();
  expect(await readdir(requestDirectory)).toEqual([]);
 });
 test('concurrent identical enqueues occupy one slot and a restart reads the same request', async () => {
  const input = sample('concurrent');
  const jobs = await Promise.all(Array.from({ length: 8 }, () => publisher.request(input)));
  expect(jobs.every(job => job.state === 'queued')).toBe(true);
  expect(await readdir(requestDirectory)).toEqual([PUBLISH_SLOTS[0]]);
  const restarted = new PublicationPublisher(configuration);
  await restarted.initialize(); expect(await restarted.request(input)).toEqual(jobs[0]);
  await expect(restarted.request({ ...input, sourceCommit: 'd'.repeat(40) })).rejects.toMatchObject({ code: 'publication_conflict' });
 });
 test('queue is bounded, terminal lookup precedes capacity and safe slots are reclaimed', async () => {
  for (let index = 1; index < 16; index++) await publisher.request(sample(`bound-${index}`));
  await expect(publisher.request(sample('overflow'))).rejects.toMatchObject({ code: 'resource_limit' });
  const input = sample('concurrent');
  const completed = { operationId: input.operationId, sourceCommit: input.sourceCommit, requestFingerprint: publishFingerprint(input), state: 'failed', errorCode: 'ref_conflict' };
  await writeFile(path.join(resultDirectory, `${input.operationId}.json`), JSON.stringify(completed));
  await writeFile(path.join(status.directories.recordDirectory, `${input.operationId}.json`), JSON.stringify({ request: input, result: completed }, null, 2) + '\n');
  await rm(path.join(status.directories.reservationDirectory, `${input.operationId}.json`));
  expect(await publisher.request(input)).toEqual(completed);
  await publisher.request(sample('after-reclaim'));
  expect(await readdir(requestDirectory)).toHaveLength(16);
  await expect(publisher.request({ ...input, sourceCommit: 'd'.repeat(40) })).rejects.toMatchObject({ code: 'publication_conflict' });
 });
 test('strict host result rejects mixed states, unexpected diagnostics and wrong receipt', async () => {
  const input = sample('invalid-result'), filename = path.join(resultDirectory, `${input.operationId}.json`);
  const base = { operationId: input.operationId, sourceCommit: input.sourceCommit, requestFingerprint: publishFingerprint(input), state: 'running' };
  for (const extra of [{ errorCode: 'smoke_failed' }, { stdout: 'private-sentinel' }, { requestFingerprint: `sha256:${'d'.repeat(64)}` }, { sourceCommit: 'd'.repeat(40) }]) {
   await writeFile(filename, JSON.stringify({ ...base, ...extra }));
   await expect(publisher.request(input)).rejects.toBeDefined();
  }
  expect(publicationPublishJobSchema.safeParse({ ...base, state: 'succeeded', errorCode: 'rollback_failed' }).success).toBe(false);
  await rm(filename);
 });
 test('unsafe result symlink/hardlink and oversized input never read private members', async () => {
  const input = sample('attack'), outside = path.join(root, 'private'); await writeFile(outside, 'private-sentinel');
  const filename = path.join(resultDirectory, `${input.operationId}.json`);
  await symlink(outside, filename);
  await expect(publisher.request(input)).rejects.toMatchObject({ code: 'service_unavailable' }); await rm(filename);
  await link(outside, filename);
  await expect(publisher.request(input)).rejects.toMatchObject({ code: 'service_unavailable' }); await rm(filename);
  await writeFile(filename, 'x'.repeat(4097));
  await expect(publisher.request(input)).rejects.toMatchObject({ code: 'service_unavailable' }); await rm(filename);
  expect(await readFile(outside, 'utf8')).toBe('private-sentinel');
 });
});

describe.runIf(process.platform !== 'win32')('publisher capability over actual SDK Streamable HTTP and shared operation', () => {
 let f: Awaited<ReturnType<typeof serverFixture>>, service: Awaited<ReturnType<typeof createService>>;
 let status: Awaited<ReturnType<typeof publicationStatusFixture>>;
 let read: Client, publish: Client, input: PublicationPublishInput;
 const connect = async (token: string, endpoint = '/mcp', bearer = true) => {
  const client = new Client({ name: 'publication-test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(status.statusOrigin + endpoint), { fetch: configuredFetch, requestInit: { headers: { Host: new URL(f.server.controlOrigin).host, ...(bearer ? { Authorization: `Bearer ${token}` } : {}) } } });
  try { await client.connect(transport); return client; } catch (error) { await client.close(); throw error; }
 };
 const call = async (client: Client, value: unknown) => {
  const result = tool.parse(await client.callTool({ name: 'design_publish_changes', arguments: value as Record<string, unknown> }));
  return JSON.parse(result.content.find(item => item.type === 'text')?.text ?? '{}');
 };
 const rest = async (token: string, value: unknown) => configuredFetch(service.controlListenerOrigin + '/api/operations/design_publish_changes', { method: 'POST', headers: { Host: new URL(f.server.controlOrigin).host, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
 beforeAll(async () => {
  f = await serverFixture();
  status = await publicationStatusFixture(f.directory, () => service?.controlListenerOrigin ?? 'http://127.0.0.1:1', f.server.controlOrigin, f.agentToken, publisherToken);
  f.server.publish = status.publish;
  input = { ...sample('sdk-publish'), sourceCommit: f.gitCommit, expected: { sourceCommit: f.gitCommit, storeTreeDigest: f.status.storeTreeDigest } };
  service = await createService({ ...f, publisherToken });
  read = await connect(f.agentToken); publish = await connect(publisherToken);
 }, 30000);
 afterAll(async () => { await read?.close(); await publish?.close(); await service?.close(); await status?.close(); if (f) await rm(f.directory, { recursive: true, force: true }); });
 test('listing and execution enforce derived capability; strict schema denies actor/path/command injection', async () => {
  expect((await read.listTools()).tools).toHaveLength(25);
  const tools = (await publish.listTools()).tools; expect(tools).toHaveLength(27);
  expect(tools.find(item => item.name === 'design_get_system_catalog')?.annotations).toMatchObject({ readOnlyHint: true });
  expect(tools.find(item => item.name === 'design_get_publication_status')?.annotations).toMatchObject({ readOnlyHint: true });
  expect(tools.find(item => item.name === 'design_publish_changes')?.annotations).toBeUndefined();
  expect(tools.find(item => item.name === 'design_publish_changes')?.inputSchema).toMatchObject({ additionalProperties: false, required: ['operationId', 'repository', 'branch', 'sourceCommit', 'expected'], properties: { repository: { const: 'example-org/design-assets' }, branch: { const: 'dev' }, expected: { additionalProperties: false } } });
  expect(await call(read, input)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  for (const token of [f.token, f.agentToken]) expect((await rest(token, input)).status).toBe(403);
  for (const change of [{ actor: { canPublish: true } }, { path: '../host' }, { command: 'anything' }, { operationId: '../host' }, { operationId: 'id\n' }, { branch: 'main' }, { repository: 'https://evil.invalid' }, { sourceCommit: 'A'.repeat(40) }, { sourceCommit: 'a'.repeat(40) + '\n' }, { expected: { ...input.expected, storeTreeDigest: input.expected.storeTreeDigest + '\n' } }, { expected: {} }]) {
   const value = { ...input, ...change };
   expect(publicationPublishInputSchema.safeParse(value).success).toBe(false);
   expect(await call(publish, value)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
  for (const name of ['design_apply_changes', 'design_create_comment', 'design_reply_comment', 'design_set_comment_status', 'design_clone_project']) expect((await publish.callTool({ name, arguments: {} })).isError).toBe(true);
  for (const name of ['design_create_comment', 'design_reply_comment', 'design_set_comment_status']) {
   const response = await configuredFetch(service.controlListenerOrigin + '/api/operations/' + name, { method: 'POST', headers: { Host: new URL(f.server.controlOrigin).host, Authorization: `Bearer ${publisherToken}`, 'Content-Type': 'application/json' }, body: '{}' });
   expect(response.status, name).toBe(403);
  }
 });
 test('URL capabilities retain scope and reject a conflicting bearer credential', async () => {
  const publisher = await connect('', `/mcp/a/${publisherToken}`, false), reader = await connect('', `/mcp/a/${f.agentToken}`, false);
  try {
   expect((await publisher.listTools()).tools).toHaveLength(27); expect((await reader.listTools()).tools).toHaveLength(25);
   expect(await call(publisher, { ...input, operationId: 'url-capability-publish' })).toMatchObject({ ok: true, data: { job: { state: 'queued' } } });
   expect(await call(reader, input)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  }
  finally { await publisher.close(); await reader.close(); }
  await expect(connect(publisherToken, `/mcp/a/${f.agentToken}`)).rejects.toThrow();
  await expect(connect(f.agentToken, `/mcp/a/${publisherToken}`)).rejects.toThrow();
  const preview = await configuredFetch(service.previewListenerOrigin + `/mcp/a/${publisherToken}`, { method: 'POST', headers: { Host: new URL(f.server.previewOrigin).host, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  expect(preview.status).not.toBe(200); expect(await preview.text()).not.toContain('design_publish_changes');
 });
 test.each([
  { label: 'empty then read', values: (token: string) => ['', `Bearer ${token}`] },
  { label: 'read then empty', values: (token: string) => [`Bearer ${token}`, ''] },
  { label: 'single empty', values: () => [''] },
 ])('raw URL authorization rejects $label for listing and execution without enqueueing', async ({ values }) => {
  const before = await readdir(f.server.publish!.requestDirectory);
  const statuses: number[] = [];
  for (const method of ['tools/list', 'tools/call']) {
   const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: method === 'tools/call' ? { name: 'design_publish_changes', arguments: { ...input, operationId: 'raw-authorization' } } : {} });
   const httpStatus = await new Promise<number>((resolve, reject) => {
    // The flat header array preserves empty values, duplicate fields and their wire order.
    const headers = ['Host', new URL(f.server.controlOrigin).host, 'Content-Type', 'application/json', 'Accept', 'application/json, text/event-stream', 'Content-Length', String(Buffer.byteLength(body)), ...values(f.agentToken).flatMap(value => ['Authorization', value])];
    const request = httpRequest(status.statusOrigin + `/mcp/a/${publisherToken}`, { method: 'POST', headers }, response => {
     response.resume(); response.on('end', () => resolve(response.statusCode ?? 0)); response.on('error', reject);
    });
    request.on('error', reject); request.end(body);
   });
   statuses.push(httpStatus);
  }
  expect(statuses).toEqual([401, 401]);
  expect(await readdir(f.server.publish!.requestDirectory)).toEqual(before);
 });
 test('actual served guide describes read and publisher scopes with the validated identity', async () => {
  for (const client of [read, publish]) {
   const result = tool.parse(await client.callTool({ name: 'design_get_guide', arguments: {} }));
   const guide = JSON.parse(result.content[0]!.text!).data;
   expect(guide.guide).toEqual(f.status.guide);
   expect(guide.text).toContain('Discover the tools available to your connection');
   expect(guide.text).toContain('no source or comment writes');
   expect(guide.text).toContain('design_publish_changes');
   expect(guide.text).toContain('publisher credential');
  }
 });
 test('enqueue returns queued, HTTP/CLI engine shares it, reconnect reads running and terminal jobs before CAS', async () => {
  const queued = publicationPublishResultSchema.parse((await call(publish, input)).data);
  expect(queued.job.state).toBe('queued');
  expect(queued.currentPublication.map(item => item.source.gitCommit)).toEqual([f.gitCommit, f.gitCommit]);
  expect((await (await rest(publisherToken, input)).json()).data.job).toEqual(queued.job);
  const hostState = status.state;
  await promisify(execFile)('python3', ['-B', '-c', 'import sys; from publication_jobs import PublicationJobs; jobs=PublicationJobs(sys.argv[1],sys.argv[2]); jobs.admit(); jobs.finish("sdk-publish","running")', f.directory, hostState], { env: { ...process.env, PYTHONPATH: path.join(process.cwd(), 'deploy') } });
  expect((await call(publish, input)).data.job.state).toBe('running');
  const receipt = { sourceCommit: f.gitCommit, observedRevision: f.gitCommit, storeTreeDigest: f.status.storeTreeDigest, guide: f.status.guide, catalogs: Object.fromEntries((['business', 'works'] as const).map(name => [name, { projectId: f.paired.catalogs[name].projectId, contentRevision: f.paired.catalogs[name].contentRevision, sourceTreeDigest: f.paired.catalogs[name].sourceTreeDigest }])) };
  const terminal = { ...queued.job, state: 'succeeded', receipt };
  // Real Node request files cross the Python admission/result boundary. Lifecycle is
  // covered by the host's local-Git crash/rollback tests, not simulated as a deployment here.
  const hostReceipt = path.join(hostState, 'receipt.json'); await writeFile(hostReceipt, JSON.stringify(f.paired));
  await promisify(execFile)('python3', ['-B', '-c', 'import sys; from pathlib import Path; from publication_jobs import PublicationJobs; from updater_files import read_json; jobs=PublicationJobs(sys.argv[1], sys.argv[2]); jobs.admit(); jobs.succeed("sdk-publish", read_json(sys.argv[3]), read_json(sys.argv[4]))', f.directory, hostState, f.server.publicationFile, hostReceipt], { env: { ...process.env, PYTHONPATH: path.join(process.cwd(), 'deploy') } });
  await read.close(); await publish.close(); await service.close();
  service = await createService({ ...f, publisherToken }); read = await connect(f.agentToken); publish = await connect(publisherToken);
  expect(publicationPublishResultSchema.parse((await call(publish, input)).data).job).toEqual(terminal);
  expect(await call(publish, { ...input, sourceCommit: 'd'.repeat(40) })).toMatchObject({ ok: false, error: { code: 'publication_conflict' } });
  const changedStatus = structuredClone(f.status); changedStatus.checkedAt = new Date().toISOString(); changedStatus.lastAttempt = 'error'; changedStatus.errorCode = 'git_failed';
  await writeFile(f.server.publicationFile, JSON.stringify(changedStatus));
  const later = publicationPublishResultSchema.parse((await call(publish, input)).data);
  expect(later.job).toEqual(terminal); expect(later.currentPublication[0]?.freshness).toBe('error');
  await writeFile(f.server.publicationFile, JSON.stringify(f.status));
  expect(JSON.stringify(later)).not.toMatch(/requestDirectory|resultDirectory|stdout|stderr|Bearer|private-sentinel/);
 });
 test('historical completed receipt remains separate from the current served source', async () => {
  const historical = { ...input, operationId: 'historical', sourceCommit: 'e'.repeat(40) };
  const prior = JSON.parse(await readFile(path.join(f.server.publish!.resultDirectory, `${input.operationId}.json`), 'utf8'));
  const completed = { ...prior, operationId: historical.operationId, sourceCommit: historical.sourceCommit, requestFingerprint: publishFingerprint(historical), receipt: { ...prior.receipt, sourceCommit: historical.sourceCommit, observedRevision: historical.sourceCommit, guide: { ...prior.receipt.guide, version: `git:${historical.sourceCommit}` } } };
  await writeFile(path.join(f.server.publish!.resultDirectory, 'historical.json'), JSON.stringify(completed));
  await insertPublicationIdentity(status.directories.identityDirectory, { operationId: historical.operationId, requestFingerprint: publishFingerprint(historical), sourceCommit: historical.sourceCommit });
  await writeFile(path.join(status.directories.recordDirectory, 'historical.json'), JSON.stringify({ request: historical, result: completed }, null, 2) + '\n');
  const result = publicationPublishResultSchema.parse((await call(publish, historical)).data);
  expect(result.job).toEqual(completed); expect(result.currentPublication.every(item => item.source.gitCommit === f.gitCommit)).toBe(true);
 });
 test('a missing public projection does not hide a verified primary record', async () => {
  const directory = status.directories.resultDirectory;
  await rename(directory, directory + '.saved');
  try {
   const historical = { ...input, operationId: 'historical', sourceCommit: 'e'.repeat(40) };
   expect((await call(publish, historical)).data.job.state).toBe('succeeded');
   const response = tool.parse(await publish.callTool({ name: 'design_get_publication_status', arguments: { operationId: 'historical' } }));
   expect(JSON.parse(response.content[0]?.text ?? '{}')).toMatchObject({ ok: true, data: { job: { state: 'succeeded' } } });
   expect(await call(publish, { ...historical, sourceCommit: 'd'.repeat(40) })).toMatchObject({ ok: false, error: { code: 'publication_conflict' } });
  } finally { await rename(directory + '.saved', directory); }
 });
 test('generic CLI sends the same operation with explicit HTTPS opt-in and publisher credential', async () => {
  for (const invalid of ['http://example.invalid', 'https://user:password@example.invalid', 'https://example.invalid/path', 'https://example.invalid?token=x']) expect(() => serverOrigin(invalid)).toThrow();
  const filename = path.join(f.directory, 'cli-request.json'); await writeFile(filename, JSON.stringify(input));
  vi.stubEnv('DESIGN_CONTROL_ORIGIN', 'https://control.example.invalid'); vi.stubEnv('DESIGN_AGENT_TOKEN', publisherToken);
  const requests: string[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
   requests.push(String(url));
   expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${publisherToken}`);
   if (String(url).endsWith('/api/identity')) return Response.json({ ok: true, data: { actor: 'agent' } });
   expect(JSON.parse(String(init?.body))).toEqual(input);
   return Response.json({ ok: true, data: (await call(publish, input)).data });
  });
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
   await cli(['call', 'design_publish_changes', '--input', filename, '--server']);
   expect(requests).toEqual(['https://control.example.invalid/api/identity', 'https://control.example.invalid/api/operations/design_publish_changes']);
   expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({ ok: true, data: { job: { state: 'succeeded' } } });
  } finally { fetcher.mockRestore(); output.mockRestore(); vi.unstubAllEnvs(); }
 });
 test('protected configuration requires all three publish settings and distinct credentials', async () => {
  const human = path.join(f.directory, 'human-token'), agent = path.join(f.directory, 'read-token'), publisher = path.join(f.directory, 'publish-token'), projects = path.join(f.directory, 'projects.json');
  await writeFile(human, f.token); await writeFile(agent, f.agentToken); await writeFile(publisher, publisherToken); await writeFile(projects, JSON.stringify({ schemaVersion: 1, projects: f.server.projects }));
  const env = { DESIGN_STATE_DIR: f.stateDir, DESIGN_STORE_ROOT: f.storeRoot, DESIGN_BIND_HOST: '127.0.0.1', DESIGN_CONTROL_PORT: '4310', DESIGN_PREVIEW_PORT: '4311', DESIGN_CONTROL_ORIGIN: f.server.controlOrigin, DESIGN_PREVIEW_ORIGIN: f.server.previewOrigin, DESIGN_HUMAN_TOKEN_FILE: human, DESIGN_MCP_TOKEN_FILE: agent, DESIGN_PROJECTS_FILE: projects, DESIGN_PUBLICATION_FILE: f.server.publicationFile, DESIGN_PUBLISH_TOKEN_FILE: publisher, DESIGN_PUBLISH_REQUESTS_DIR: status.publish.requestDirectory, DESIGN_PUBLISH_RESULTS_DIR: status.publish.resultDirectory, DESIGN_PUBLISH_IDENTITY_DIR: status.publish.identityDirectory, DESIGN_PUBLISH_RESERVATIONS_DIR: status.publish.reservationDirectory, DESIGN_STATUS_ORIGIN: status.statusOrigin };
  expect(await readServerConfiguration(env)).toMatchObject({ publisherToken, server: { publish: f.server.publish } });
  await expect(readServerConfiguration({ ...env, DESIGN_PUBLISH_TOKEN_FILE: undefined })).rejects.toThrow();
  await writeFile(publisher, f.agentToken); await expect(readServerConfiguration(env)).rejects.toThrow('differ');
  await expect(createService({ ...f, publisherToken: f.agentToken })).rejects.toThrow('distinct');
 });
 test('status remains available to a newly connected publisher while main is stopped', async () => {
  const callStatus = async (client: Client, operationId: string) => {
   const result = tool.parse(await client.callTool({ name: 'design_get_publication_status', arguments: { operationId } }));
   return JSON.parse(result.content.find(item => item.type === 'text')?.text ?? '{}');
  };
  const queued = { ...input, operationId: 'status-during-cutover' };
  await call(publish, queued);
  const before = await readdir(status.directories.requestDirectory);
  expect(await callStatus(read, queued.operationId)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  expect(await callStatus(publish, 'never-enqueued')).toMatchObject({ ok: false, error: { code: 'publication_not_found' } });
  expect(await readdir(status.directories.requestDirectory)).toEqual(before);
  expect(await callStatus(publish, 'historical')).toMatchObject({ ok: true, data: { job: { state: 'succeeded', receipt: { sourceCommit: 'e'.repeat(40) } }, currentPublication: { state: 'known' } } });
  const current = await callStatus(publish, queued.operationId);
  expect(current).toMatchObject({ ok: true, data: { job: { state: 'queued' }, source: 'reservation', rollback: 'unknown', currentPublication: { state: 'known' } } });
  expect(Date.parse(current.data.observedAt)).toBe(Math.trunc((await stat(path.join(status.directories.reservationDirectory, `${queued.operationId}.json`))).mtimeMs));
  await promisify(execFile)('python3', ['-B', '-c', 'import sys; from publication_jobs import PublicationJobs; jobs=PublicationJobs(sys.argv[1],sys.argv[2]); jobs.admit(); jobs.finish("status-during-cutover","running")', f.directory, status.state], { env: { ...process.env, PYTHONPATH: path.join(process.cwd(), 'deploy') } });
  expect(await callStatus(publish, queued.operationId)).toMatchObject({ ok: true, data: { job: { state: 'running' }, source: 'record' } });
  await publish.close(); await read.close(); await service.close();
  const restarted = await connect('', `/mcp/a/${publisherToken}`, false), reader = await connect('', `/mcp/a/${f.agentToken}`, false);
  try {
   expect((await restarted.listTools()).tools).toHaveLength(27);
   expect((await reader.listTools()).tools).toHaveLength(25);
   expect(await callStatus(restarted, queued.operationId)).toMatchObject({ ok: true, data: { job: { state: 'running' }, currentPublication: { state: 'unknown' } } });
   expect(await callStatus(reader, queued.operationId)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  } finally { await restarted.close(); await reader.close(); }
  service = await createService({ ...f, publisherToken }); read = await connect(f.agentToken); publish = await connect(publisherToken);
 });
 test('a missing admitted record is unavailable and cannot be re-enqueued', async () => {
  const value = { ...input, operationId: 'lost-primary' };
  await call(publish, value);
  await promisify(execFile)('python3', ['-B', '-c', 'import sys; from publication_jobs import PublicationJobs; jobs=PublicationJobs(sys.argv[1],sys.argv[2]); jobs.admit(); jobs.finish("lost-primary","failed",errorCode="expected_conflict")', f.directory, status.state], { env: { ...process.env, PYTHONPATH: path.join(process.cwd(), 'deploy') } });
  const failed = tool.parse(await publish.callTool({ name: 'design_get_publication_status', arguments: { operationId: value.operationId } }));
  expect(JSON.parse(failed.content[0]?.text ?? '{}')).toMatchObject({ ok: true, data: { job: { state: 'failed', errorCode: 'expected_conflict' }, rollback: 'unknown' } });
  await rm(path.join(status.directories.recordDirectory, `${value.operationId}.json`));
  const before = await readdir(status.directories.requestDirectory);
  const response = tool.parse(await publish.callTool({ name: 'design_get_publication_status', arguments: { operationId: value.operationId } }));
  expect(JSON.parse(response.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'service_unavailable' } });
  expect(await call(publish, value)).toMatchObject({ ok: false, error: { code: 'service_unavailable' } });
  expect(await call(publish, { ...value, sourceCommit: 'd'.repeat(40) })).toMatchObject({ ok: false, error: { code: 'publication_conflict' } });
  expect(await readdir(status.directories.requestDirectory)).toEqual(before);
  for (const name of before) {
   const filename = path.join(status.directories.requestDirectory, name);
   const slot = JSON.parse(await readFile(filename, 'utf8'));
   if (slot.operationId === value.operationId) await rm(filename);
  }
  const after = await readdir(status.directories.requestDirectory);
  expect(JSON.parse((tool.parse(await publish.callTool({ name: 'design_get_publication_status', arguments: { operationId: value.operationId } }))).content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'service_unavailable' } });
  expect(await call(publish, value)).toMatchObject({ ok: false, error: { code: 'service_unavailable' } });
  expect(await readdir(status.directories.requestDirectory)).toEqual(after);
 });
});
