import { previewGrantExpired } from '../contracts/preview-lease.js';
import { previewHeaders } from './preview-headers.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import type { RenderRecord } from '../contracts/render.js';
import { refreshPreviewSdk } from './html-head.js';
import { runtimeScript } from './runtime.js';
import type { FileCache } from '../project/file-cache.js';
import { hashBytes, isMissing, readProjectFile } from '../project/paths.js';
import { permittedFile } from './preview-build-paths.js';
import type { BuiltOutput } from './build.types.js';
import { acceptsGzip } from '../shared/http-encoding.js';
import { CAPTURE_CSS_BUDGET } from './capture-css-budget.js';
import type { PreviewCache } from './preview-cache.js';

const mimeTypes: Record<string, string> = { html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', avif: 'image/avif', apng: 'image/apng', bmp: 'image/bmp', ttf: 'font/ttf', otf: 'font/otf', mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm', ogg: 'audio/ogg', ogv: 'video/ogg', wav: 'audio/wav', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', woff: 'font/woff', woff2: 'font/woff2', ico: 'image/x-icon', json: 'application/json' };
const stylesheetKey = {};
const captureFontKey = {};
const assetBytesKey = {};
const MAX_CACHED_PREVIEW_ASSET_BYTES = 2 * 1024 * 1024;
const compress = promisify(gzip);
const compressible = new Set(['html', 'htm', 'js', 'css', 'svg', 'json']);
const missingOutput = (error: unknown): boolean => isMissing(error) ||
 Boolean(error && typeof error === 'object' && 'code' in error && ['ENOTDIR', 'EISDIR'].includes(String(error.code)));
const unusableOutput = (root: string, member: string) => lstat(root).then(async stat =>
 !stat.isDirectory() || await lstat(path.join(root, member)).then(file => !file.isFile(), missingOutput), missingOutput);
export interface PreviewScope {
  prefix: string;
  pathname: string;
  channelId?: string;
  visualOnly?: boolean;
  assetsOnly?: boolean;
  check(): Promise<unknown>;
}

async function previewText(output: BuiltOutput, file: string, cache: FileCache, key: object | string, transform: (text: string) => string) {
 if (!output.files.includes(file) || !permittedFile(file)) throw new DesignError('forbidden_path', 'Preview file is not in the output allowlist');
 return readProjectFile(output.root, file, { requireCanonicalRoot: true, memo: { cache, key, weight: (text: string) => text.length * 2 } }, bytes => transform(bytes.toString('utf8')));
}

// The preview cannot fetch stylesheet text. Supply the CSS actually served for this render.
export async function linkedStyleSources(output: Pick<BuiltOutput, 'root' | 'files'>, renderId: string, cache: FileCache, scopedPrefix = '') {
 const sources: Record<string, string> = {};
 const base = `/renders/${renderId}/`;
 let unread: number = CAPTURE_CSS_BUDGET.totalBytes;
 let unsent: number = CAPTURE_CSS_BUDGET.totalBytes;
 for (const file of output.files) {
  if (!unread || !unsent) break;
  if (!/\.css$/i.test(file) || !permittedFile(file)) continue;
  try {
   const { size, text } = await readProjectFile<{ size: number; text: string }>(output.root, file, {
    requireCanonicalRoot: true, maxBytes: Math.min(CAPTURE_CSS_BUDGET.fileBytes, unread),
    memo: { cache, key: stylesheetKey, weight: value => value.text.length * 2 },
   }, bytes => {
    const text = bytes.toString('utf8');
    return { size: bytes.byteLength, text };
   });
   unread -= size;
   if (!text.trim()) continue;
   const scoped = scopedPrefix ? text.replaceAll(base, scopedPrefix + base) : text;
   const bytes = Buffer.byteLength(scoped);
   if (bytes > Math.min(CAPTURE_CSS_BUDGET.fileBytes, unsent)) continue;
   sources[scopedPrefix + base + file] = scoped;
   unsent -= bytes;
  } catch {
   // Omit the unreadable or oversized capture copy. The live stylesheet is still served.
  }
 }
 return sources;
}

async function captureFonts(output: BuiltOutput, base: string, cache: FileCache) {
 const fonts: Record<string, string> = {};
 let remaining = 2 * 1024 * 1024;
 for (const file of output.files.filter(file => /\.(woff2?|ttf|otf)$/i.test(file)).slice(0, 24)) {
  const extension = file.split('.').at(-1)?.toLowerCase() ?? '';
  if (!permittedFile(file)) continue;
  const font = await readProjectFile(output.root, file, {
   requireCanonicalRoot: true, memo: { cache, key: captureFontKey, weight: (value: string) => value.length },
  }, bytes => bytes.length <= 512 * 1024 ? `data:${mimeTypes[extension]};base64,${bytes.toString('base64')}` : '');
  if (!font || font.length > remaining) continue;
  fonts[encodeURI(base + file)] = font;
  remaining -= font.length;
 }
 return fonts;
}

export function previewHandler(options: { origin(): string; controlOrigin(): string; getOutput(renderId: string): Promise<BuiltOutput>; getRender(renderId: string): Promise<RenderRecord>;
 forgetOutput?(id: string, root: string): void;
 cache: FileCache; builds?: Pick<PreviewCache, 'hold' | 'markUsed'> }) {
 return async (request: IncomingMessage, response: ServerResponse, scope?: PreviewScope): Promise<boolean> => {
  const origin = new URL(options.origin());
  const rawPath = scope?.pathname ?? request.url ?? '';
  if (!scope) previewHeaders(response, options.controlOrigin());
  const fail = (status: number): boolean => { response.writeHead(status, { 'Content-Type': 'text/plain' }); response.end('Preview unavailable'); return true; };
  if (request.headers.host !== origin.host) return fail(403);
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405);
  if (request.url?.includes('?')) return fail(400);
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return fail(400); }
  const match = /^\/renders\/(render-[a-f0-9-]{36})\/(.+)$/.exec(decoded);
  if (!match?.[1] || !match[2] || /%|\\/.test(decoded) || decoded.includes('\0')) return fail(404);
  const base = `/renders/${match[1]}/`;
  if (scope) previewHeaders(response, options.controlOrigin(), false, origin.origin + scope.prefix + base);
  const release = options.builds?.hold(match[1]);
  if (options.builds && !release) return fail(404);
  let served: BuiltOutput | undefined;
  try {
   const output = await options.getOutput(match[1]);
   if (scope?.assetsOnly && (match[2] === output.entryFile || /\.html?$/i.test(match[2]))) return fail(404);
   if (scope && /\.html?$/i.test(match[2]) && match[2] !== output.entryFile) return fail(404);
   if (!output.files.includes(match[2]) || !permittedFile(match[2])) return fail(404);
   served = output;
   let bytes: Uint8Array;
   if (match[2] === output.entryFile) {
    const [record, linkedStyles, fonts] = await Promise.all([
      options.getRender(match[1]), linkedStyleSources(output, match[1], options.cache, scope?.prefix),
      captureFonts(output, (scope?.prefix ?? '') + base, options.cache),
    ]);
    const sdk = runtimeScript({ archiveWorkspaceNavigation: scope ? undefined : output.archiveWorkspaceNavigation,
      renderId: record.renderId, channelId: scope?.channelId ?? record.channelId, privateChannel: Boolean(scope?.channelId),
      controlOrigin: options.controlOrigin(), scenario: record.scenario, sources: scope?.visualOnly ? {} : output.sources,
      tokenPaths: scope?.visualOnly ? undefined : output.tokenPaths, linkedStyles, captureFonts: fonts });
    const html = await previewText(output, match[2], options.cache, hashBytes(sdk), text => refreshPreviewSdk(
      scope ? text.replaceAll(base, scope.prefix + base) : text, sdk,
    ));
    bytes = Buffer.from(html);
   } else {
    bytes = await readProjectFile(output.root, match[2], {
     requireCanonicalRoot: true,
     memo: {
      cache: options.cache,
      key: assetBytesKey,
      weight: (value: Uint8Array) => value.byteLength <= MAX_CACHED_PREVIEW_ASSET_BYTES ? value.byteLength : Number.MAX_SAFE_INTEGER,
     },
    }, raw => raw);
   }
   const extension = match[2].split('.').at(-1)?.toLowerCase() ?? '';
   if (scope && match[2] !== output.entryFile && ['js', 'css'].includes(extension)) {
    bytes = Buffer.from(Buffer.from(bytes).toString('utf8').replaceAll(base, scope.prefix + base));
   }
   const canCompress = Boolean(scope) && bytes.byteLength >= 1024 && compressible.has(extension);
   const encoded = canCompress && acceptsGzip(request.headers['accept-encoding']);
   if (encoded) bytes = await compress(bytes);
   await scope?.check();
   response.writeHead(200, { 'Content-Type': mimeTypes[extension] ?? 'application/octet-stream', 'Content-Length': bytes.byteLength,
    ...(canCompress ? { Vary: 'Accept-Encoding' } : {}), ...(encoded ? { 'Content-Encoding': 'gzip' } : {}) });
   response.end(request.method === 'HEAD' ? undefined : bytes);
   await options.builds?.markUsed(match[1]);
   return true;
  } catch (error) {
   if (error instanceof DesignError && error.code === previewGrantExpired) throw error;
   if (missingOutput(error)) {
    if (served) options.forgetOutput?.(match[1], served.root);
    return fail(404);
   }
   if (error instanceof DesignError) {
    if (served && ['symlink_escape', 'invalid_input', 'forbidden_path'].includes(error.code) && await unusableOutput(served.root, match[2])) {
     options.forgetOutput?.(match[1], served.root);
    }
    return fail(404);
   }
   return fail(500);
  }
  finally { release?.(); }
 };
}
