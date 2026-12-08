import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DesignError, jsonValueSchema } from '../contracts/common.js';
import type { SystemBrowserCatalog } from '../contracts/system-browser.types.js';
import { sourceMimeType } from '../contracts/source-mime.js';
import { previewHeaders } from './preview-headers.js';
import type { SystemArtifacts } from './system-artifacts.js';
import type { PreviewScope } from './preview.js';
import { inputReferences } from './input-references.js';
import { resolveModuleMember } from '../project/module-resolution.js';

const scrollbarStyle = `<style>${readFileSync(new URL('../shared/scrollbar-appearance.css', import.meta.url), 'utf8')}</style>`;

export function systemPreviewRuntime(catalog: SystemBrowserCatalog): string[] {
 const manifest = z.object({ libraries: z.array(z.object({ file: z.string() })).max(20) }).safeParse(catalog.manifest?.data);
 if (!manifest.success) throw new DesignError('missing_reference', 'Saved preview libraries are unavailable');
 const files = ['tokens.css', 'components/bundle.css', ...manifest.data.libraries.map(library => library.file), 'components/bundle.js'];
 if (files.some(path => !catalog.files.some(file => file.path === `design-system/${path}`) || !/\.(?:css|js)$/.test(path))) throw new DesignError('missing_reference', 'Saved preview runtime member is unavailable');
 return files;
}
export function systemPreviewHandler(options: { artifacts: SystemArtifacts; origin(): string; controlOrigin(): string }) {
 return async (request: IncomingMessage, response: ServerResponse, scope?: PreviewScope & { entry: string }): Promise<boolean> => {
  const pathname = scope?.pathname ?? request.url ?? '';
  if (!pathname.startsWith('/system-previews/')) return false;
  if (!scope) previewHeaders(response, options.controlOrigin(), true);
  const fail = (status: number) => { response.writeHead(status, { 'Content-Type': 'text/plain' }); response.end('System preview unavailable'); return true; };
  if (request.headers.host !== new URL(options.origin()).host) return fail(403);
  if (!['GET', 'HEAD'].includes(request.method ?? '')) return fail(405);
  if (pathname.includes('?')) return fail(400);
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return fail(400); }
  const match = /^\/system-previews\/([a-f0-9-]{36})\/([A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*)\/(.+)$/.exec(decoded);
  if (!match?.[1] || !match[2] || !match[3] || /%|\\|\0/.test(decoded)) return fail(404);
  try {
   const saved = await options.artifacts.load(match[1]);
   const base = `/system-previews/${saved.capability}/${match[2]}/`;
   const prefix = (scope?.prefix ?? '') + base;
   if (scope) previewHeaders(response, options.controlOrigin(), true, options.origin() + prefix);
   const preview = saved.catalog.previews.find(preview => preview.id === match[3]);
   const runtime = scope || preview ? await savedRuntime(options.artifacts, saved) : [];
   if (scope && !await permittedSystemMember(options.artifacts, saved, runtime, decodeURIComponent(scope.entry), match[3])) return fail(404);
   let bytes = await options.artifacts.read(saved, match[3]);
   if (preview) {
    const includes = runtime.map(file => { const url = prefix + file.split('/').map(encodeURIComponent).join('/'); return file.endsWith('.css') ? `<link rel="stylesheet" href="${url}">` : `<script src="${url}"></script>`; }).join('') + scrollbarStyle;
    let html = new TextDecoder().decode(bytes);
    if (/<html\b/i.test(html)) html = html.replace(/<html\b([^>]*)>/i, (_tag, attributes: string) => `<html${attributes.replace(/\sdata-theme=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')} data-theme="${match[2]}">`);
    else html = `<!doctype html><html data-theme="${match[2]}"><head></head><body>${html}</body></html>`;
    html = /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, head => head + includes) : includes + html;
    bytes = new TextEncoder().encode(scope ? html.replaceAll(base, (match, offset: number) =>
      html.slice(Math.max(0, offset - scope.prefix.length), offset) === scope.prefix ? match : prefix) : html);
   }
   await scope?.check();
   response.writeHead(200, { 'Content-Type': sourceMimeType(match[3]), 'Content-Length': bytes.length }); response.end(request.method === 'HEAD' ? undefined : bytes); return true;
  } catch { return fail(404); }
 };
}

async function savedRuntime(artifacts: SystemArtifacts, saved: Awaited<ReturnType<SystemArtifacts['load']>>) {
 const manifest = saved.catalog.manifest;
 if (!manifest) throw new DesignError('missing_reference', 'Saved preview libraries are unavailable');
 const bytes = await artifacts.read(saved, manifest.path.slice('design-system/'.length));
 const data = jsonValueSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
 return systemPreviewRuntime({ ...saved.catalog, manifest: { ...manifest, data } });
}

async function permittedSystemMember(artifacts: SystemArtifacts, saved: Awaited<ReturnType<SystemArtifacts['load']>>,
 runtime: string[], entry: string, requested: string): Promise<boolean> {
 if (!saved.catalog.previews.some(preview => preview.id === entry)) return false;
 const pending = [entry, ...runtime];
 const seen = new Set<string>();
 const inventory = new Set(saved.catalog.files.map(file => file.path.slice('design-system/'.length)));
 for (let member = pending.pop(); member && seen.size < 1024; member = pending.pop()) {
  if (member === requested) return true;
  if (seen.has(member) || !/\.(?:html?|css|[cm]?js)$/i.test(member)) continue;
  seen.add(member);
  const bytes = await artifacts.read(saved, member);
  for (const reference of inputReferences(member, bytes)) {
   if (/^(?:[a-z]+:|\/\/|#)/i.test(reference.value)) continue;
   const target = path.posix.normalize(path.posix.join(path.posix.dirname(member), reference.value.split(/[?#]/, 1)[0] ?? ''));
   const resolved = inventory.has(target) ? target : resolveModuleMember(target, inventory);
   if (resolved && !/\.(?:html?|json|md)$/i.test(resolved)) pending.push(resolved);
  }
 }
 return false;
}
