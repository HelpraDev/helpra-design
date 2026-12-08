import { parse, type DefaultTreeAdapterMap } from 'parse5';
import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import type { SourceLocation } from '../contracts/render.js';
import { hashBytes } from '../project/paths.js';

const MAX_SOURCE_MAP_FILE_CACHE = 2_048;
type CachedFileLocations = readonly (readonly [string, number])[];
const fileLocationsCache = new Map<string, CachedFileLocations>();

export function clearSourceMapCache(): void {
 fileLocationsCache.clear();
}

function extractFileLocations(filename: string, bytes: Uint8Array): CachedFileLocations {
 const content = new TextDecoder().decode(bytes);
 const entries: (readonly [string, number])[] = [];
 if (/\.html?$/.test(filename)) {
  const visit = (node: DefaultTreeAdapterMap['node']): void => {
   if ('attrs' in node) {
    const id = node.attrs.find((attr) => attr.name === 'data-design-id')?.value;
    if (id && node.sourceCodeLocation) entries.push([id, node.sourceCodeLocation.startLine]);
   }
   if ('childNodes' in node) node.childNodes.forEach(visit);
   if ('content' in node) visit(node.content);
  };
  visit(parse(content, { sourceCodeLocationInfo: true }));
 } else {
  const ts = loadTypeScript();
  const source = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visit = (node: ts.Node): void => {
   if (ts.isJsxAttribute(node) && node.name.getText(source) === 'data-design-id' && node.initializer && ts.isStringLiteral(node.initializer)) {
    entries.push([node.initializer.text, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1]);
   }
   ts.forEachChild(node, visit);
  };
  visit(source);
 }
 return entries;
}

/** Only literal HTML/JSX attributes establish a precise source location. */
export function sourceMap(inputs: ReadonlyMap<string, Uint8Array>): Record<string, SourceLocation> {
 const found = new Map<string, SourceLocation[]>();
 const add = (id: string, location: SourceLocation): void => {
  const list = found.get(id);
  if (list) list.push(location);
  else found.set(id, [location]);
 };
 for (const [filename, bytes] of inputs) {
  if (!/\.(html?|jsx|tsx)$/.test(filename)) continue;
  const hash = hashBytes(bytes);
  const cacheKey = `${filename}\0${hash}`;
  let entries = fileLocationsCache.get(cacheKey);
  if (entries) {
   fileLocationsCache.delete(cacheKey);
   fileLocationsCache.set(cacheKey, entries);
  } else {
   entries = extractFileLocations(filename, bytes);
   fileLocationsCache.set(cacheKey, entries);
   if (fileLocationsCache.size > MAX_SOURCE_MAP_FILE_CACHE) {
    const oldest = fileLocationsCache.keys().next();
    if (!oldest.done) fileLocationsCache.delete(oldest.value);
   }
  }
  for (const [id, line] of entries) {
   add(id, { path: filename, hash, line });
  }
 }
 return Object.fromEntries([...found].flatMap(([id, locations]) => {
  const location = locations.length === 1 ? locations[0] : undefined;
  return location ? [[id, location]] : [];
 }));
}
