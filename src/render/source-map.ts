import { parse, type DefaultTreeAdapterMap } from 'parse5';
import ts from 'typescript';
import type { SourceLocation } from '../contracts/render.js';
import { hashBytes } from '../project/paths.js';

/** Only literal HTML/JSX attributes establish a precise source location. */
export function sourceMap(inputs: ReadonlyMap<string, Uint8Array>): Record<string, SourceLocation> {
 const found = new Map<string, SourceLocation[]>();
 const add = (id: string, location: SourceLocation): void => { found.set(id, [...found.get(id) ?? [], location]); };
 for (const [filename, bytes] of inputs) {
  if (!/\.(html?|jsx|tsx)$/.test(filename)) continue;
  const file = { path: filename, hash: hashBytes(bytes) };
  const content = new TextDecoder().decode(bytes);
  if (/\.html?$/.test(file.path)) {
   const visit = (node: DefaultTreeAdapterMap['node']): void => {
    if ('attrs' in node) {
     const id = node.attrs.find((attr) => attr.name === 'data-design-id')?.value;
     if (id && node.sourceCodeLocation) add(id, { path: file.path, hash: file.hash, line: node.sourceCodeLocation.startLine });
    }
    if ('childNodes' in node) node.childNodes.forEach(visit);
    if ('content' in node) visit(node.content);
   };
   visit(parse(content, { sourceCodeLocationInfo: true }));
  } else {
   const source = ts.createSourceFile(file.path, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
   const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'data-design-id' && node.initializer && ts.isStringLiteral(node.initializer)) {
     add(node.initializer.text, { path: file.path, hash: file.hash, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    }
    ts.forEachChild(node, visit);
   };
   visit(source);
  }
 }
 return Object.fromEntries([...found].flatMap(([id, locations]) => {
  const location = locations.length === 1 ? locations[0] : undefined;
  return location ? [[id, location]] : [];
 }));
}
