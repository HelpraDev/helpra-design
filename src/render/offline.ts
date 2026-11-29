import { assertExportBytes } from './budgets.js';
import { parse, serialize, type DefaultTreeAdapterMap } from 'parse5';
import { strToU8 } from 'fflate';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { Artboard } from '../contracts/project.js';
import { ownedHeadScript } from './html-head.js';
import { readBuiltFile } from './build.js';
import type { BuiltOutput } from './build.types.js';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
export interface OfflineArtboard { artboard: Artboard; renderId: string; output: BuiltOutput }
export interface OfflinePackage { files: Record<string, Uint8Array>; mapping: { file: string; artboardId: string; renderId: string }[]; warnings: Diagnostic[] }
const textDecoder = new TextDecoder();
const external = /^\s*(?:https?:|wss?:|\/\/)/i;
const escapeHtml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const attribute = (node: Element, name: string): string => node.attrs.find((entry) => entry.name === name)?.value ?? '';

function publicUrl(value: string): string {
 try { const normalized = value.trim(); const url = new URL(normalized.startsWith('//') ? `https:${normalized}` : normalized); return `${url.protocol}//${url.host}${url.pathname}`; } catch { return 'external URL'; }
}
function dependencyWarning(value: string, file: string): Diagnostic {
 return { code: 'export_external_dependency', message: `External URL reference; verify whether it needs a network connection: ${publicUrl(value)}`, severity: 'warning', path: file };
}
function inspectText(text: string, file: string, warnings: Diagnostic[]): void {
 // This is a conservative disclosure, not a claim that static analysis finds every computed URL.
 for (const match of text.matchAll(/(?:https?:|wss?:)\/\/[^\s'"<>`\\)]+/gi)) warnings.push(dependencyWarning(match[0], file));
 if (/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/.test(text)) warnings.push({ code: 'export_backend_action', message: 'This file contains a network API; backend actions may require a server and are not provided by this package.', severity: 'warning', path: file });
 if (/@import\s+(?:url\(\s*)?['"]?(?:https?:|\/\/)/i.test(text)) throw new DesignError('export_external_dependency', 'An external stylesheet import prevents an offline export', { path: file });
}
function offlineHtml(html: string, file: string, warnings: Diagnostic[]): string {
 const document = parse(html);
 const sdk = ownedHeadScript(document);
 if (sdk?.parentNode) sdk.parentNode.childNodes = sdk.parentNode.childNodes.filter(node => node !== sdk);
 const visit = (node: Node): void => {
  if (!('childNodes' in node)) return;
  if ('tagName' in node) {
   const source = attribute(node, 'src');
   const href = attribute(node, 'href');
   const rel = attribute(node, 'rel').toLowerCase().split(/\s+/);
   const mandatory = node.tagName === 'script' ? source : node.tagName === 'link' && rel.some((value) => ['stylesheet', 'modulepreload', 'preload'].includes(value)) ? href : '';
   if (external.test(mandatory)) throw new DesignError('export_external_dependency', 'An external script or stylesheet prevents an offline export', { path: file, url: publicUrl(mandatory) });
   if (node.tagName === 'base' && href) throw new DesignError('export_external_dependency', 'A base URL prevents a portable offline export', { path: file });
   for (const entry of node.attrs) {
    if (external.test(entry.value)) warnings.push(dependencyWarning(entry.value, file));
    if (entry.name.startsWith('on') || entry.name === 'style') inspectText(entry.value, file, warnings);
    if (['src', 'href', 'action', 'poster'].includes(entry.name) && /^\/(?!\/)/.test(entry.value)) warnings.push({ code: 'export_root_relative_url', message: 'A root-relative URL may require its original server route.', severity: 'warning', path: file });
   }
   if (node.tagName === 'form') warnings.push({ code: 'export_backend_action', message: 'Form submission may require a backend; this package supplies no backend.', severity: 'warning', path: file });
  }
  for (const child of node.childNodes) {
   if ('value' in child && 'tagName' in node && ['script', 'style'].includes(node.tagName)) inspectText(child.value, file, warnings);
   visit(child);
  }
  if ('content' in node) visit(node.content);
 };
 visit(document);
 return serialize(document);
}

/** Packages the built entry and bundled assets, never the unbuilt React/HTML input. */
export async function offlinePackage(boards: OfflineArtboard[], maximumBytes?: number): Promise<OfflinePackage> {
 const files: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
 let inputBytes = 0;
 const mapping: OfflinePackage['mapping'] = [];
 const warnings: Diagnostic[] = [];
 for (const board of boards) {
  const prefix = `artboards/${encodeURIComponent(board.artboard.id)}/`;
  if (!board.output.files.includes(board.output.entryFile)) throw new DesignError('export_unavailable', 'Built output has no entry HTML');
  for (const file of board.output.files) {
   const bytes = await readBuiltFile(board.output, file);
   inputBytes += bytes.length; assertExportBytes(inputBytes, maximumBytes);
   if (/\.html?$/i.test(file)) files[prefix + file] = strToU8(offlineHtml(textDecoder.decode(bytes), prefix + file, warnings));
   else {
    if (/\.(?:m?js|css)$/i.test(file)) inspectText(textDecoder.decode(bytes), prefix + file, warnings);
    files[prefix + file] = bytes;
   }
  }
  mapping.push({ file: prefix + board.output.entryFile, artboardId: board.artboard.id, renderId: board.renderId });
 }
 files['index.html'] = strToU8(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Design prototype</title></head><body><h1>Design prototype</h1><nav><ul>${boards.map((board, index) => `<li><a href="${mapping[index]?.file ?? ''}">${escapeHtml(board.artboard.name)}</a></li>`).join('')}</ul></nav><p>Open an artboard to use its prototype.</p></body></html>`);
 warnings.push({ code: 'export_static_analysis_limited', message: 'External dependencies are checked statically. Computed URLs and backend behavior require manual verification.', severity: 'warning' });
 files['README.txt'] = strToU8('Extract the complete ZIP. Serve this folder with any static HTTP server, then open index.html. The editor is not required. Browser file:// module loading is not supported. No backend is included. See warnings.json for external URLs and actions.\n');
 files['warnings.json'] = strToU8(JSON.stringify(warnings, null, 2));
 assertExportBytes(Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0), maximumBytes);
 return { files, mapping, warnings };
}
