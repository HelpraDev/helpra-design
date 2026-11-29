import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { mkdir, open, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { expect, test } from 'vitest';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { ReviewStore } from '../../src/review/storage.js';
import { createService } from '../../src/service/index.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { downloadSourceExport } from '../../src/source-export/download.js';
import { SourceExportDownloads } from '../../src/source-export/downloads.js';
import { SourceExportManager } from '../../src/source-export/manager.js';
import { SourceExportTickets } from '../../src/source-export/tickets.js';
import { publicationStatusFixture } from './publication-status-harness.js';
import { serverFixture } from './server-harness.js';

const configuredFetch: typeof fetch = async (url, init) => new Promise<Response>((resolve, reject) => {
 const outgoing = request(String(url), { method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)), signal: init?.signal ?? undefined }, incoming => {
  const chunks: Buffer[] = [];
  incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
  incoming.once('end', () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: Object.fromEntries(Object.entries(incoming.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value ?? ''])) })));
  incoming.once('error', reject);
 }); outgoing.once('error', reject); outgoing.end(typeof init?.body === 'string' ? init.body : undefined);
});
const envelope = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });

// The publication host uses POSIX ownership and filesystem primitives.
test.runIf(process.platform !== 'win32')('a large owned source export streams while SDK publication status remains responsive', async () => {
 const fixture = await serverFixture(), publisherToken = 'p'.repeat(43);
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 const gateway = await publicationStatusFixture(fixture.directory, () => service?.controlListenerOrigin ?? 'http://127.0.0.1:1', fixture.server.controlOrigin, fixture.agentToken, publisherToken);
 const client = new Client({ name: 'export-status-fixture', version: '1' });
 const sourceRoot = path.join(fixture.directory, 'owned-project'), spool = path.join(fixture.directory, 'owned-spool');
 await createDemoProject(sourceRoot); await mkdir(spool, { mode: 0o700 });
 const inputFile = await open(path.join(sourceRoot, 'src/owned-large.bin'), 'wx', 0o600);
 try {
  const block = Buffer.alloc(64 * 1024, 0x51);
  for (let index = 0; index < 544; index++) {
   const written = await inputFile.write(block);
   if (written.bytesWritten !== block.length) throw new Error('Fixture write was incomplete');
  }
 } finally { await inputFile.close(); }
 const workspace = await createWorkspaceService({ stateDir: path.join(fixture.directory, 'owned-state'), watch: false });
 const project = await workspace.openProject({ rootPath: sourceRoot });
 const review = new ReviewStore(workspace), budget = new WorkBudget();
 const downloadState: { current?: SourceExportDownloads } = {};
 const manager = new SourceExportManager({ directory: spool, quotaBytes: 256 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 }, workspace, { acquireMutationLease: id => review.acquire(id, 'review-mutations') }, budget, [], () => downloadState.current?.activeIds() ?? new Set());
 const downloads = new SourceExportDownloads(workspace, manager); downloadState.current = downloads;
 const tickets = new SourceExportTickets();
 const volumeBefore = await statfs(spool);
 const listener = createServer((req, res) => {
  const match = /^\/api\/source-exports\/(export-[a-f0-9]{64})\/([0-9]+-[a-f0-9]{64})$/.exec(req.url ?? '');
  if (!match?.[1] || !match[2]) { res.writeHead(404); res.end(); return; }
  void downloadSourceExport(req, res, match[1], match[2], downloads, tickets);
 });
 let polling = true, polls = 0, maxPollMs = 0, pollFailure: unknown;
 let poller: Promise<void> | undefined;
 const started = performance.now(), cpu = process.cpuUsage(), rss = process.memoryUsage().rss;
 try {
  fixture.server.publish = gateway.publish;
  service = await createService({ ...fixture, publisherToken });
  await client.connect(new StreamableHTTPClientTransport(new URL(gateway.statusOrigin + '/mcp'), { fetch: configuredFetch, requestInit: { headers: { Host: new URL(fixture.server.controlOrigin).host, Authorization: `Bearer ${publisherToken}` } } }));
  const submitted = await client.callTool({ name: 'design_publish_changes', arguments: { operationId: 'stream-fixture', repository: 'example-org/design-assets', branch: 'dev', sourceCommit: fixture.gitCommit, expected: { sourceCommit: fixture.gitCommit, storeTreeDigest: fixture.status.storeTreeDigest } } });
  expect(submitted.isError).toBe(false);
  poller = (async () => {
   try {
    while (polling) {
     const before = performance.now();
     const reply = envelope.parse(await client.callTool({ name: 'design_get_publication_status', arguments: { operationId: 'stream-fixture' } }));
     const parsed = z.object({ ok: z.literal(true), data: z.object({ job: z.object({ state: z.literal('queued') }) }) }).parse(JSON.parse(reply.content.find(item => item.type === 'text')?.text ?? '{}') as unknown);
     expect(parsed.data.job.state).toBe('queued');
     maxPollMs = Math.max(maxPollMs, performance.now() - before); polls++;
     await new Promise(resolve => setTimeout(resolve, 100));
    }
   } catch (error) { pollFailure = error; }
  })();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address(); if (!address || typeof address === 'string') throw new Error('Fixture listener unavailable');
  const input = { requestId: 'large-owned-fixture', workingCopyId: project.workingCopyId, contentRevision: project.contentRevision };
  let job = await manager.prepare(input);
  for (let attempt = 0; attempt < 3000 && (job.phase === 'intent' || job.phase === 'checkpoint'); attempt++) {
   await new Promise(resolve => setTimeout(resolve, 20));
   job = await manager.get(input.workingCopyId, job.exportId);
  }
  if (job.phase !== 'ready') throw new Error(`Owned source export ended in ${job.phase}`);
  expect(job.size).toBeGreaterThan(64 * 1024 * 1024);
  const ticket = tickets.issue(`http://127.0.0.1:${address.port}`, job.exportId, job.sha256);
  const received = await new Promise<{ size: number; sha256: string }>((resolve, reject) => {
   const outgoing = request(ticket.url, { signal: AbortSignal.timeout(120000) }, incoming => {
    if (incoming.statusCode !== 200) { reject(new Error('Owned download failed')); incoming.resume(); return; }
    const hash = createHash('sha256'); let size = 0;
    incoming.on('data', (chunk: Buffer) => { size += chunk.length; hash.update(chunk); });
    incoming.once('end', () => resolve({ size, sha256: `sha256:${hash.digest('hex')}` })); incoming.once('error', reject);
   }); outgoing.once('error', reject); outgoing.end();
  });
  expect(received).toEqual({ size: job.size, sha256: job.sha256 });
  polling = false; await poller;
  if (pollFailure) throw pollFailure;
  expect(polls).toBeGreaterThanOrEqual(2); expect(maxPollMs).toBeLessThan(15000);
  const elapsed = process.cpuUsage(cpu);
  const volumeAfter = await statfs(spool), archiveStat = await stat(path.join(spool, job.exportId, 'package.zip'));
  console.log(JSON.stringify({ fixture: 'source-stream-and-publication-status', archiveBytes: job.size, archiveAllocatedBytes: archiveStat.blocks * 512, filesystemAvailableDeltaBytes: (volumeBefore.bavail - volumeAfter.bavail) * volumeBefore.bsize, sourceBytes: 544 * 65536, polls, maxPollMs: Math.round(maxPollMs), peakRssBytes: process.resourceUsage().maxRSS * 1024, rssDeltaBytes: process.memoryUsage().rss - rss, cpuMicros: elapsed.user + elapsed.system, elapsedMs: Math.round(performance.now() - started) }));
 } finally {
  polling = false; await poller;
  if (listener.listening) await new Promise<void>(resolve => listener.close(() => resolve()));
  await client.close(); await manager.drain(); await workspace.close(); await service?.close(); await gateway.close(); await rm(fixture.directory, { recursive: true, force: true });
 }
}, 180000);
