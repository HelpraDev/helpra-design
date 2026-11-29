import { createHash } from 'node:crypto';
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createWorkspaceService } from '../../src/project/index.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { downloadSourceExport } from '../../src/source-export/download.js';
import { SourceExportJobStore } from '../../src/source-export/job-store.js';
import { SourceExportManager } from '../../src/source-export/manager.js';
import { SourceExportTickets } from '../../src/source-export/tickets.js';
import { SourceExportDownloads } from '../../src/source-export/downloads.js';

// The durable export spool requires POSIX directory fsync and inode accounting.
test.runIf(process.platform !== 'win32')('scoped downloads preserve bytes, strong ETag, single-range semantics and ticket expiry', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-download-')), spool = path.join(root, 'spool');
 await mkdir(spool, { mode: 0o700 });
 const workspace = await createWorkspaceService({ stateDir: path.join(root, 'state'), watch: false });
 const manager = new SourceExportManager({ directory: spool, quotaBytes: 128 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 }, workspace, { acquireMutationLease: async () => async () => {} }, new WorkBudget());
 const downloads = new SourceExportDownloads(workspace, manager);
 const store = new SourceExportJobStore(spool), tickets = new SourceExportTickets();
 const server = createServer((req, res) => {
  const match = /^\/api\/source-exports\/(export-[a-f0-9]{64})\/([0-9]+-[a-f0-9]{64})$/.exec(req.url ?? '');
  if (!match?.[1] || !match[2]) { res.writeHead(404); res.end(); return; }
  void downloadSourceExport(req, res, match[1], match[2], downloads, tickets);
 });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const address = server.address(); if (!address || typeof address === 'string') throw new Error('Owned listener unavailable');
 const origin = `http://127.0.0.1:${address.port}`, bytes = Buffer.from('immutable archive bytes');
 const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
 const call = async (url: string, method: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
  const outgoing = request(url, { method, headers, signal: AbortSignal.timeout(4000) }, incoming => {
   const chunks: Buffer[] = []; incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
   incoming.once('end', () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, bytes: Buffer.concat(chunks) })); incoming.once('error', reject);
  }); outgoing.once('error', reject); outgoing.end();
 });
 try {
  const created = await store.create({ requestId: 'download', workingCopyId: 'wc-one', contentRevision: `sha256:${'a'.repeat(64)}` });
  await writeFile(path.join(spool, created.exportId, 'package.zip'), bytes, { mode: 0o600 });
  const info = await stat(path.join(spool, created.exportId, 'package.zip'));
  const expiresAt = new Date(Date.now() + 1800000).toISOString();
  await store.save({ ...created, phase: 'ready', size: bytes.length, sha256, reviewSnapshotDigest: `sha256:${'b'.repeat(64)}`, expiresAt, file: { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs } });
  const ticket = tickets.issue(origin, created.exportId, sha256), etag = `"${sha256}"`;
  const whole = await call(ticket.url, 'GET');
  expect(whole.status).toBe(200); expect(whole.bytes).toEqual(bytes); expect(whole.headers.etag).toBe(etag);
  expect(whole.headers['content-disposition']).toContain('attachment');
  expect(whole.headers['cache-control']).toBe('no-store');
  const head = await call(ticket.url, 'HEAD'); expect(head.status).toBe(200); expect(head.bytes.length).toBe(0); expect(Number(head.headers['content-length'])).toBe(bytes.length);
  const piece = await call(ticket.url, 'GET', { Range: 'bytes=3-8', 'If-Match': etag });
  expect(piece.status).toBe(206); expect(piece.bytes).toEqual(bytes.subarray(3, 9)); expect(piece.headers['content-range']).toBe(`bytes 3-8/${bytes.length}`);
  const matchedRange = await call(ticket.url, 'GET', { Range: 'bytes=3-8', 'If-Range': etag });
  expect(matchedRange.status).toBe(206); expect(matchedRange.bytes).toEqual(bytes.subarray(3, 9));
  for (const condition of ['"other"', `W/${etag}`, 'Wed, 21 Oct 2015 07:28:00 GMT']) {
   const unmatched = await call(ticket.url, 'GET', { Range: 'bytes=3-8', 'If-Range': condition });
   expect(unmatched.status).toBe(200); expect(unmatched.bytes).toEqual(bytes); expect(unmatched.headers['content-range']).toBeUndefined();
  }
  const unmatchedHead = await call(ticket.url, 'HEAD', { Range: 'bytes=3-8', 'If-Range': '"other"' });
  expect(unmatchedHead.status).toBe(200); expect(Number(unmatchedHead.headers['content-length'])).toBe(bytes.length); expect(unmatchedHead.bytes.length).toBe(0);
  expect((await call(ticket.url, 'HEAD', { Range: 'bytes=3-8', 'If-Range': etag })).status).toBe(206);
  expect((await call(ticket.url, 'GET', { Range: 'bytes=999-', 'If-Range': '"other"' })).status).toBe(200);
  expect((await call(ticket.url, 'GET', { Range: 'bytes=3-8', 'If-Range': '"other"', 'If-Match': '"different"' })).status).toBe(412);
  expect((await call(ticket.url, 'GET', { Range: 'bytes=0-1,3-4' })).status).toBe(416);
  expect((await call(ticket.url, 'GET', { Range: 'bytes=999-' })).headers['content-range']).toBe(`bytes */${bytes.length}`);
  expect((await call(ticket.url, 'GET', { 'If-Match': '"different"' })).status).toBe(412);
  expect((await call(ticket.url, 'POST')).status).toBe(405);
  const expired = tickets.issue(origin, created.exportId, sha256, Date.now() - 301000);
  expect((await call(expired.url, 'GET')).status).toBe(404);
  const wrong = tickets.issue(origin, created.exportId, `sha256:${'d'.repeat(64)}`);
  expect((await call(wrong.url, 'GET')).status).toBe(404);
  const held1 = downloads.acquire(created.exportId), held2 = downloads.acquire(created.exportId);
  expect((await call(wrong.url, 'GET')).status).toBe(404);
  expect((await call(ticket.url, 'GET')).status).toBe(503);
  expect((await call(ticket.url, 'HEAD')).status).toBe(200);
  held1(); held2();
  expect((await call(ticket.url, 'GET')).bytes).toEqual(bytes);
  const largeBytes = Buffer.alloc(16 * 1024 * 1024, 9), largeSha = `sha256:${createHash('sha256').update(largeBytes).digest('hex')}`;
  const largeJob = await store.create({ requestId: 'download-abort', workingCopyId: 'wc-one', contentRevision: `sha256:${'a'.repeat(64)}` });
  const largeFile = path.join(spool, largeJob.exportId, 'package.zip'); await writeFile(largeFile, largeBytes, { mode: 0o600 });
  const largeInfo = await stat(largeFile);
  await store.save({ ...largeJob, phase: 'ready', size: largeBytes.length, sha256: largeSha, reviewSnapshotDigest: `sha256:${'b'.repeat(64)}`, expiresAt, file: { dev: largeInfo.dev, ino: largeInfo.ino, mtimeMs: largeInfo.mtimeMs, ctimeMs: largeInfo.ctimeMs } });
  const largeTicket = tickets.issue(origin, largeJob.exportId, largeSha);
  const hold = () => new Promise<IncomingMessage>((resolve, reject) => {
   const outgoing = request(largeTicket.url, { signal: AbortSignal.timeout(4000) }, incoming => { incoming.pause(); resolve(incoming); });
   outgoing.once('error', reject); outgoing.end();
  });
  const streams = await Promise.all([hold(), hold()]);
  try {
   expect(streams.map(stream => stream.statusCode)).toEqual([200, 200]);
   expect((await call(largeTicket.url, 'GET')).status).toBe(503);
   streams[0]?.destroy();
   let reacquired = false;
   for (let attempt = 0; attempt < 100 && !reacquired; attempt++) {
    try { const release = downloads.acquire(largeJob.exportId); release(); reacquired = true; }
    catch { await new Promise(resolve => setTimeout(resolve, 20)); }
   }
   expect(reacquired).toBe(true);
  } finally { streams.forEach(stream => stream.destroy()); }
  const packageDeadline = Date.now() + 3000;
  expect(Date.parse(tickets.issue(origin, created.exportId, sha256, Date.now(), packageDeadline).expiresAt)).toBeLessThanOrEqual(packageDeadline);
  await writeFile(path.join(spool, created.exportId, 'package.zip'), Buffer.alloc(bytes.length, 1));
  await expect(manager.get('wc-one', created.exportId)).rejects.toMatchObject({ code: 'export_corrupt' });
  expect((await call(ticket.url, 'GET')).status).toBe(404);
 } finally { await new Promise<void>(resolve => server.close(() => resolve())); await manager.drain(); await workspace.close(); await rm(root, { recursive: true, force: true }); }
}, 12000);
