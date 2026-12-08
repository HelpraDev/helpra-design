import path from 'node:path';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { workspaceSelectionScript } from '../contracts/screen-workspace-palette.js';
import type { BuildInput } from './build.types.js';
import { passiveSvg } from './static-svg.js';
import type { VerifiedReference } from './asset-safety.js';
import { previewOutputStagingSuffix } from './preview-build-paths.js';
import { cssModulesAdapter } from './adapters/css-modules.js';
import { legacyStyleSource } from './adapters/css.js';

const passiveAsset = /\.(?:css|svg|png|apng|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|mp[34]|webm|ogg|ogv|wav)$/i;
const activeTags = new Set(['base', 'iframe', 'frame', 'frameset', 'embed', 'object', 'applet', 'noscript', 'foreignobject', 'animate', 'animatemotion', 'animatetransform', 'set']);
const decoder = new TextDecoder('utf-8', { fatal: true });
const svgNamespace = 'http://www.w3.org/2000/svg';

function plainCss(css: string): boolean {
 // Escaped identifiers can spell module directives. Let the controlled compiler decide.
 return !/\\|\bcomposes\s*:|:(?:local|global|export|import)\b|@(?:value|use|forward|mixin|include|tailwind|apply)\b/i.test(css.replace(/\/\*[\s\S]*?\*\//g, ' '));
}

function passiveElement(node: Tree.Element, standardPublicScreen: boolean): boolean {
 const tag = node.tagName.toLowerCase();
 const attr = (name: string) => node.attrs.find(item => item.name === name)?.value;
 const cssType = () => (!attr('lang') || attr('lang')?.toLowerCase() === 'css') && (!attr('type') || attr('type')?.toLowerCase() === 'text/css');
 if (activeTags.has(tag) || node.attrs.some(a => a.name.startsWith('on') || ['srcdoc', 'ping', 'manifest', 'codebase', 'background', 'profile', 'formaction', 'action', 'archive'].includes(a.name) || a.prefix === 'xml' && a.name === 'base')) return false;
 if (tag === 'script') {
  if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || attr('src') !== undefined) return false;
  const [body] = node.childNodes;
  const workspaceSelector = standardPublicScreen && !node.attrs.length && node.childNodes.length === 1 &&
   body?.nodeName === '#text' && 'value' in body && body.value === workspaceSelectionScript;
  if (!workspaceSelector && !/^(?:application\/json|application\/ld\+json)$/i.test(attr('type')?.trim() ?? '')) return false;
 }
 if (tag === 'meta' && attr('http-equiv') !== undefined) return false;
 if (tag === 'link') {
  const rel = attr('rel')?.trim().toLowerCase();
  if (rel === 'stylesheet') {
   if (!/\.css(?:#.*)?$/i.test(attr('href') ?? '') || !cssType()) return false;
  } else if (!['icon', 'apple-touch-icon'].includes(rel ?? '')) return false;
 }
 if ((tag === 'a' || tag === 'area') && node.attrs.some(a => a.name === 'href' && a.value !== '' && !a.value.startsWith('#'))) return false;
 if (tag === 'style' && (!cssType() || !plainCss(node.childNodes.map(child => 'value' in child ? child.value : '').join('')))) return false;
 if (!plainCss(attr('style') ?? '')) return false;
 // Presentation attributes can also carry SVG paint-server URLs.
 return node.namespaceURI !== svgNamespace || node.attrs.every(a => a.name === 'style' || !/url\s*\(/i.test(a.value.replace(/url\(\s*['"]?#[\w:.-]+['"]?\s*\)/gi, '')));
}

function passiveMarkup(source: string, standardPublicScreen: boolean): boolean {
 const pending: Tree.Node[] = [parse(source)];
 while (pending.length) {
  const node = pending.pop();
  if (!node) break;
  if ('attrs' in node && !passiveElement(node, standardPublicScreen)) return false;
  if ('content' in node) pending.push(node.content);
  if ('childNodes' in node) for (const child of node.childNodes) pending.push(child);
 }
 return true;
}

function passiveData(value: string): boolean {
 if (/^data:(?:image\/(?:png|apng|jpeg|gif|webp|avif|bmp|x-icon)|font\/(?:woff2?|ttf|otf)|application\/font-woff)(?:;[^,]*)?,/i.test(value)) return true;
 const svg = /^data:image\/svg\+xml(?:;charset=utf-8)?(;base64)?,(.*)$/is.exec(value);
 if (!svg) return false;
 try {
  const data = decodeURIComponent(svg[2] ?? '');
  if (svg[1] && !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) return false;
  const xml = svg[1] ? decoder.decode(Buffer.from(data, 'base64')) : data;
  return passiveSvg(xml);
 } catch { return false; }
}

function unchangedReference(owner: string, { value, member }: VerifiedReference): boolean {
 if (!value || value.startsWith('#')) return true;
 if (/^data:/i.test(value)) return passiveData(value);
 const authored = value.split('#')[0] ?? '';
 if (/%2f/i.test(authored)) return false;
 const pathname = decodeURIComponent(authored);
 return member !== undefined && path.posix.relative(path.posix.dirname(owner), member) === pathname.replace(/^\.\//, '') &&
  pathname === pathname.trim() && !/^(?:\/|[a-z][a-z0-9+.-]*:)|[?#%\\]/i.test(pathname);
}

/** The output graph starts at the entry. Fixtures and other preparation inputs are never bulk-copied. */
export function staticAssetFiles(input: BuildInput, references: ReadonlyMap<string, VerifiedReference[]>): string[] | undefined {
 const entry = input.artboard.entrypoint;
 if (entry.kind !== 'html' || /[?#%]/.test(entry.path) || !/\.html?$/i.test(entry.path)) return undefined;
 const files = new Set<string>(), pending = [entry.path];
 while (pending.length) {
  const file = pending.pop();
  if (!file || files.has(file)) continue;
  const bytes = input.inputs.get(file);
  if (!bytes || file === input.artboard.scenario.fixturePath || file !== entry.path && !passiveAsset.test(file)) return undefined;
  if (/\.(?:html?|svg|css)$/i.test(file)) {
   let source: string;
   try { source = decoder.decode(bytes); } catch { return undefined; }
   if (/\.css$/i.test(file)) {
    if (cssModulesAdapter.matches(legacyStyleSource(file, source)) || !plainCss(source)) return undefined;
   } else if (!(/\.svg$/i.test(file) ? passiveSvg(source) : passiveMarkup(source, file === entry.path && input.standardPublicScreen === true))) return undefined;
  }
  files.add(file);
  for (const ref of references.get(file) ?? []) {
   if (ref.kind === 'module' || !unchangedReference(file, ref)) return undefined;
   if (ref.kind === 'stylesheet' && !ref.member?.toLowerCase().endsWith('.css')) return undefined;
   if (ref.member) pending.push(ref.member);
  }
 }
 return [...files];
}

export async function emitStaticOutput(outDir: string, files: string[], entry: string, html: string, inputs: BuildInput['inputs'], signal?: AbortSignal): Promise<void> {
 const stage = outDir + previewOutputStagingSuffix;
 signal?.throwIfAborted();
 await mkdir(stage);
 const directories = new Set(files.map(file => path.dirname(path.join(stage, file))));
 for (const directory of directories) await mkdir(directory, { recursive: true });
 for (let offset = 0; offset < files.length; offset += 8) {
  const writes = await Promise.allSettled(files.slice(offset, offset + 8).map(async file => {
   const bytes = file === entry ? html : inputs.get(file);
   if (bytes === undefined) throw new Error('Verified static asset unavailable');
   await writeFile(path.join(stage, file), bytes, { flag: 'wx', signal });
  }));
  for (const result of writes) if (result.status === 'rejected') throw result.reason;
 }
 signal?.throwIfAborted();
 await rename(stage, outDir);
}
