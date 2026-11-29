import { previewHeaders } from './preview-headers.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DesignError } from '../contracts/common.js';
import type { RenderRecord } from '../contracts/render.js';
import { refreshPreviewSdk } from './html-head.js';
import { runtimeScript } from './runtime.js';
import type { FileCache } from '../project/file-cache.js';
import { hashBytes, readProjectFile } from '../project/paths.js';
import { permittedFile, readBuiltFile } from './build.js';
import type { BuiltOutput } from './build.types.js';

const mimeTypes: Record<string, string> = { html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', avif: 'image/avif', apng: 'image/apng', bmp: 'image/bmp', ttf: 'font/ttf', otf: 'font/otf', mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm', ogg: 'audio/ogg', ogv: 'video/ogg', wav: 'audio/wav', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', woff: 'font/woff', woff2: 'font/woff2', ico: 'image/x-icon', json: 'application/json' };
const stylesheetKey = {};

async function previewText(output: BuiltOutput, file: string, cache: FileCache, key: object | string, transform: (text: string) => string) {
 if (!output.files.includes(file) || !permittedFile(file)) throw new DesignError('forbidden_path', 'Preview file is not in the output allowlist');
 return readProjectFile(output.root, file, { requireCanonicalRoot: true, memo: { cache, key, weight: (text: string) => text.length * 2 } }, bytes => transform(bytes.toString('utf8')));
}

// The preview cannot fetch stylesheet text. Supply the CSS actually served for this render.
async function linkedStyleSources(output: BuiltOutput, renderId: string, cache: FileCache) {
 const sources: Record<string, string> = {};
 const files = output.files.filter(file => /\.css$/i.test(file));
 for (let offset = 0; offset < files.length; offset += 8) {
  const batch = files.slice(offset, offset + 8);
  const read = await Promise.allSettled(batch.map(file => previewText(output, file, cache, stylesheetKey, text => /var\(/i.test(text) ? text : '')));
  for (const [index, result] of read.entries()) {
   if (result.status === 'fulfilled' && result.value) sources[`/renders/${renderId}/${batch[index]}`] = result.value;
  }
 }
 return sources;
}

export function previewHandler(options: { origin(): string; controlOrigin(): string; getOutput(renderId: string): Promise<BuiltOutput>; getRender(renderId: string): Promise<RenderRecord>; cache: FileCache }): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
 return async (request, response) => {
  const origin = new URL(options.origin());
  previewHeaders(response, options.controlOrigin());
  const fail = (status: number): boolean => { response.writeHead(status, { 'Content-Type': 'text/plain' }); response.end('Preview unavailable'); return true; };
  if (request.headers.host !== origin.host) return fail(403);
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405);
  if (request.url?.includes('?')) return fail(400);
  const rawPath = request.url ?? '';
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return fail(400); }
  const match = /^\/renders\/(render-[a-f0-9-]{36})\/(.+)$/.exec(decoded);
  if (!match?.[1] || !match[2] || /%|\\/.test(decoded) || decoded.includes('\0')) return fail(404);
  try {
   const output = await options.getOutput(match[1]);
   let bytes: Uint8Array;
   if (match[2] === output.entryFile) {
    const [record, linkedStyles] = await Promise.all([options.getRender(match[1]), linkedStyleSources(output, match[1], options.cache)]);
    const sdk = runtimeScript({ archiveWorkspaceNavigation: output.archiveWorkspaceNavigation, renderId: record.renderId, channelId: record.channelId, controlOrigin: options.controlOrigin(), scenario: record.scenario, sources: output.sources, tokenPaths: output.tokenPaths, linkedStyles });
    const html = await previewText(output, match[2], options.cache, hashBytes(sdk), text => refreshPreviewSdk(text, sdk));
    bytes = Buffer.from(html);
   } else {
    bytes = await readBuiltFile(output, match[2]);
   }
   const extension = match[2].split('.').at(-1)?.toLowerCase() ?? '';
   response.writeHead(200, { 'Content-Type': mimeTypes[extension] ?? 'application/octet-stream', 'Content-Length': bytes.byteLength });
   response.end(request.method === 'HEAD' ? undefined : bytes);
   return true;
  } catch (error) { if (error instanceof DesignError) return fail(404); return fail(500); }
 };
}
