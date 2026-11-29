import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError, jsonValueSchema } from '../contracts/common.js';
import type { SystemBrowserCatalog } from '../contracts/system-browser.types.js';
import { sourceMimeType } from '../contracts/source-mime.js';
import { previewHeaders } from './preview-headers.js';
import type { SystemArtifacts } from './system-artifacts.js';

export function systemPreviewRuntime(catalog: SystemBrowserCatalog): string[] {
 const manifest = z.object({ libraries: z.array(z.object({ file: z.string() })).max(20) }).safeParse(catalog.manifest?.data);
 if (!manifest.success) throw new DesignError('missing_reference', 'Saved preview libraries are unavailable');
 const files = ['tokens.css', 'components/bundle.css', ...manifest.data.libraries.map(library => library.file), 'components/bundle.js'];
 if (files.some(path => !catalog.files.some(file => file.path === `design-system/${path}`) || !/\.(?:css|js)$/.test(path))) throw new DesignError('missing_reference', 'Saved preview runtime member is unavailable');
 return files;
}
export function systemPreviewHandler(options: { artifacts: SystemArtifacts; origin(): string; controlOrigin(): string }) {
 return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
  if (!request.url?.startsWith('/system-previews/')) return false;
  previewHeaders(response, options.controlOrigin(), true);
  const fail = (status: number) => { response.writeHead(status, { 'Content-Type': 'text/plain' }); response.end('System preview unavailable'); return true; };
  if (request.headers.host !== new URL(options.origin()).host) return fail(403);
  if (!['GET', 'HEAD'].includes(request.method ?? '')) return fail(405);
  if (request.url.includes('?')) return fail(400);
  let decoded: string;
  try { decoded = decodeURIComponent(request.url); } catch { return fail(400); }
  const match = /^\/system-previews\/([a-f0-9-]{36})\/([A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*)\/(.+)$/.exec(decoded);
  if (!match?.[1] || !match[3] || /%|\\|\0/.test(decoded)) return fail(404);
  try {
   const saved = await options.artifacts.load(match[1]);
   let bytes = await options.artifacts.read(saved, match[3]);
   const preview = saved.catalog.previews.find(preview => preview.id === match[3]);
   if (preview) {
    const prefix = `/system-previews/${saved.capability}/${match[2]}/`;
    const manifest = saved.catalog.manifest;
    const catalog = { ...saved.catalog, manifest: manifest ? { ...manifest, data: jsonValueSchema.parse(JSON.parse(new TextDecoder().decode(await options.artifacts.read(saved, manifest.path.slice('design-system/'.length)))) as unknown) } : null };
    const includes = systemPreviewRuntime(catalog).map(file => { const url = prefix + file.split('/').map(encodeURIComponent).join('/'); return file.endsWith('.css') ? `<link rel="stylesheet" href="${url}">` : `<script src="${url}"></script>`; }).join('');
    let html = new TextDecoder().decode(bytes);
    if (/<html\b/i.test(html)) html = html.replace(/<html\b([^>]*)>/i, (_tag, attributes: string) => `<html${attributes.replace(/\sdata-theme=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')} data-theme="${match[2]}">`);
    else html = `<!doctype html><html data-theme="${match[2]}"><head></head><body>${html}</body></html>`;
    html = /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, head => head + includes) : includes + html;
    bytes = new TextEncoder().encode(html);
   }
   response.writeHead(200, { 'Content-Type': sourceMimeType(match[3]), 'Content-Length': bytes.length }); response.end(request.method === 'HEAD' ? undefined : bytes); return true;
  } catch { return fail(404); }
 };
}
