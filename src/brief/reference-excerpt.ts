import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';

function htmlExcerpt(source: string, limit: number): string {
  const document = parse(source, { sourceCodeLocationInfo: true });
  const collect = (node: DefaultTreeAdapterTypes.Node, available: number): string => {
    if (available <= 0 || 'tagName' in node && node.tagName === 'script') return '';
    const location = node.sourceCodeLocation;
    const opening = location && 'startTag' in location && location.startTag
      ? source.slice(location.startTag.startOffset, location.startTag.endOffset) : '';
    const closing = location && 'endTag' in location && location.endTag
      ? source.slice(location.endTag.startOffset, location.endTag.endOffset) : '';
    const wrapper = closing || 'tagName' in node && voidElements.has(node.tagName) ? opening : '';
    let remaining = available - Buffer.byteLength(wrapper + closing);
    if (remaining < 0) return '';
    if (node.nodeName === '#text' && location) {
      const text = source.slice(location.startOffset, location.endOffset).trim();
      return Buffer.byteLength(text) <= remaining ? text : '';
    }
    let children = '';
    if ('childNodes' in node) {
      for (const child of node.childNodes) {
        if (remaining <= 0) break;
        const piece = collect(child, remaining);
        children += piece;
        remaining -= Buffer.byteLength(piece);
      }
    }
    return wrapper + children + closing;
  };
  return collect(document, limit);
}

const voidElements = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function reactExcerpt(source: string, limit: number): string {
  const ts = loadTypeScript();
  const file = ts.createSourceFile('screen.tsx', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const fragments: string[] = [];
  let remaining = limit;
  const collect = (node: ts.Node): void => {
    if (remaining <= 0) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node) || ts.isImportDeclaration(node)) {
      const piece = source.slice(node.getStart(file), node.end) + '\n';
      const bytes = Buffer.byteLength(piece);
      if (bytes <= remaining) {
        remaining -= bytes;
        fragments.push(piece);
        return;
      }
    }
    ts.forEachChild(node, collect);
  };
  ts.forEachChild(file, collect);
  return fragments.join('');
}

export function referenceExcerpt(source: string, kind: 'html' | 'react', limit: number): string {
  if (limit <= 0) return '';
  if (Buffer.byteLength(source) <= limit) return source;
  return kind === 'html' ? htmlExcerpt(source, limit) : reactExcerpt(source, limit);
}
