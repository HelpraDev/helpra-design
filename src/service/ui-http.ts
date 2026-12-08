import { realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { DesignError } from '../contracts/design-error.js';
import { acceptsGzip } from '../shared/http-encoding.js';
import type { UiAssetCache } from './ui-asset-cache.js';

interface UiOptions {
  uiDir: string;
  previewOrigin: () => string;
  embedParentOrigin?: string;
  assetCacheControl?: (relative: string) => Promise<string>;
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
export async function serveUi(requestPath: string, request: IncomingMessage, options: UiOptions, response: ServerResponse, cache: UiAssetCache): Promise<void> {
  let decoded: string;
  try { decoded = decodeURIComponent(requestPath); } catch { throw new DesignError('invalid_input', 'Malformed URL.'); }
  const relative = decoded === '/' ? 'index.html' : decoded.slice(1);
  if (!relative || relative.split('/').some((part) => !part || part.startsWith('.') || part === '..') || relative.includes('\\') || relative.includes('\0')) throw new DesignError('forbidden', 'UI asset path is not allowed.');
  const extension = path.extname(relative);
  const mime = MIME[extension];
  if (!mime) throw new DesignError('missing_reference', 'UI asset not found.');
  try {
    const root = await realpath(options.uiDir);
    const file = await realpath(path.join(root, relative));
    if (!file.startsWith(`${root}${path.sep}`)) throw new DesignError('forbidden', 'UI asset path is not allowed.');
    const asset = await cache.read(file, extension);
    const encoded = asset.gzip && acceptsGzip(request.headers['accept-encoding']) ? asset.gzip : undefined;
    const bytes = encoded ?? asset.bytes;
    const cacheControl = extension === '.html' ? 'no-store' : await options.assetCacheControl?.(relative) ?? 'no-store';
    const tag = cacheControl === 'no-store' ? undefined : encoded ? asset.gzipEtag : asset.etag;
    const matched = tag && request.headers['if-none-match']?.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === tag);
    const headers = { 'Origin-Agent-Cluster': '?1', Vary: 'Accept-Encoding', 'Cache-Control': cacheControl, ...(tag ? { ETag: tag } : {}) };
    if (matched) { response.writeHead(304, headers); response.end(); return; }
    response.writeHead(200, { ...headers, 'Content-Type': mime, 'Content-Length': bytes.byteLength, ...(encoded ? { 'Content-Encoding': 'gzip' } : {}), 'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src ${options.previewOrigin()}; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${options.embedParentOrigin ?? "'none'"}` });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch (error) {
    if (error instanceof DesignError) throw error;
    throw new DesignError('missing_reference', 'Build the control UI with npm run build before opening it.');
  }
}
