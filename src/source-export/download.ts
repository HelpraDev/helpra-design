import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import { DesignError } from '../contracts/common.js';
import { isMissing } from '../project/paths.js';
import type { SourceExportDownloads } from './downloads.js';
import type { SourceExportTickets } from './tickets.js';

function range(value: string | undefined, size: number): { start: number; end: number } | undefined {
 if (value === undefined) return { start: 0, end: size - 1 };
 const match = /^bytes=(\d*)-(\d*)$/.exec(value);
 if (!match || !size || !match[1] && !match[2]) return undefined;
 const first = match[1] ? Number(match[1]) : undefined, last = match[2] ? Number(match[2]) : undefined;
 if (first !== undefined && !Number.isSafeInteger(first) || last !== undefined && !Number.isSafeInteger(last)) return undefined;
 if (first === undefined) return last ? { start: Math.max(0, size - last), end: size - 1 } : undefined;
 if (first >= size || last !== undefined && last < first) return undefined;
 return { start: first, end: Math.min(last ?? size - 1, size - 1) };
}

interface DownloadAccess {
 check?(): Promise<unknown>;
 trackDownload?(): () => void;
 onCapacityExceeded?(): void;
}

/** Capability-only data plane. No response or diagnostic contains the ticket. */
export async function downloadSourceExport(request: IncomingMessage, response: ServerResponse, exportId: string, token: string,
 downloads: SourceExportDownloads, tickets: SourceExportTickets, { check, trackDownload, onCapacityExceeded }: DownloadAccess = {}): Promise<void> {
 response.setHeader('Cache-Control', 'no-store');
 response.setHeader('Referrer-Policy', 'no-referrer');
 if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }); response.end(); return; }
 let release: (() => void) | undefined, untrack: (() => void) | undefined;
 try {
  const job = await downloads.read(exportId);
  const deadline = tickets.verify(exportId, job.sha256, token, Date.parse(job.expiresAt));
  if (deadline === undefined) { response.writeHead(404); response.end(); return; }
  if (request.method === 'GET') release = downloads.acquire(exportId);
  const handle = await open(job.filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
   if (isMissing(error)) throw new DesignError('export_not_found', 'Export bytes are unavailable');
   throw error;
  });
  try {
   const info = await handle.stat();
   if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size !== job.size) throw new DesignError('export_corrupt', 'Export bytes are unavailable');
   if (job.kind === 'legacy' && (info.dev !== job.dev || info.ino !== job.ino || info.mtimeMs !== job.mtimeMs || info.ctimeMs !== job.ctimeMs)) throw new DesignError('export_corrupt', 'Export bytes changed');
   if (job.kind === 'source' && (info.dev !== job.file.dev || info.ino !== job.file.ino || info.mtimeMs !== job.file.mtimeMs || info.ctimeMs !== job.file.ctimeMs)) throw new DesignError('export_corrupt', 'Export bytes changed');
   await check?.();
   const etag = `"${job.sha256}"`;
   const matches = request.headers['if-match'] === undefined || request.headers['if-match'] === etag;
   const requestedRange = request.headers.range !== undefined && (request.headers['if-range'] === undefined || request.headers['if-range'] === etag) ? request.headers.range : undefined;
   const selected = range(requestedRange, job.size);
   if (matches && selected && request.method === 'GET') untrack = trackDownload?.();
   response.setHeader('ETag', etag);
   response.setHeader('Accept-Ranges', 'bytes');
   response.setHeader('Content-Disposition', `attachment; filename="${job.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
   response.setHeader('Content-Type', job.mimeType);
   if (!matches) { response.writeHead(412); response.end(); return; }
   if (!selected) { response.writeHead(416, { 'Content-Range': `bytes */${job.size}` }); response.end(); return; }
   const length = selected.end - selected.start + 1;
   response.setHeader('Content-Length', length);
   if (requestedRange !== undefined) response.setHeader('Content-Range', `bytes ${selected.start}-${selected.end}/${job.size}`);
   response.writeHead(requestedRange === undefined ? 200 : 206);
   if (request.method === 'HEAD') { response.end(); return; }
   const controller = new AbortController();
   const abort = (): void => { controller.abort(); response.destroy(); };
   const closed = (): void => controller.abort();
   const hard = setTimeout(abort, Math.max(0, deadline - Date.now()));
   response.setTimeout(30000, abort); response.once('close', closed);
   try {
    let position = selected.start;
    while (position <= selected.end) {
     if (controller.signal.aborted || Date.now() >= deadline) throw new DesignError('service_unavailable', 'Download expired');
     const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, selected.end - position + 1));
     const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
     await check?.();
     if (!bytesRead) throw new DesignError('export_corrupt', 'Export bytes are unavailable');
     position += bytesRead;
     if (!response.write(buffer.subarray(0, bytesRead))) await once(response, 'drain', { signal: controller.signal });
    }
    const done = finished(response, { cleanup: true }); response.end(); await done;
   } finally { clearTimeout(hard); response.setTimeout(0); response.off('timeout', abort); response.off('close', closed); }
  } finally { await handle.close(); }
 } catch (error) {
  if (response.headersSent) { response.destroy(); return; }
  if (!(error instanceof DesignError)) throw error;
  if (error.code === 'export_busy') {
   onCapacityExceeded?.();
   response.writeHead(503).end();
  } else if (['export_not_found', 'export_expired', 'export_corrupt'].includes(error.code)) response.writeHead(404).end();
  else throw error;
 } finally { untrack?.(); release?.(); }
}
