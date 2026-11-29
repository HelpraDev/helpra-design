import { parse, defaultTreeAdapter, html, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { htmlFragmentAttr } from '../project/html-fragments.js';
import { exhausted, type SearchBudget } from './budget.js';
import type { ParsedSource, SourceNode } from './source.js';

const excluded = new Set(['script', 'style', 'noscript', 'template']);
export function excludedTag(tag: string) { return excluded.has(tag) || tag === 'svg' || tag === 'math'; }
const inertScript = /^(?:application\/(?:ld\+)?json|text\/plain)$/iu;

export function parseHtml(source: string, budget: SearchBudget, onStyle?: (text: string) => void): ParsedSource {
 let partial = false, depth = 0, count = 0;
 function allocate() {
  if (++count > 50_000) exhausted();
  budget.nodes();
 }
 const document = parse(source, {
  sourceCodeLocationInfo: true,
  treeAdapter: {
   ...defaultTreeAdapter,
   onItemPush() { budget.nodes(0, ++depth); },
   onItemPop(node) {
    depth--;
    if (onStyle && node.tagName === 'style') for (const child of node.childNodes) if ('value' in child) onStyle(child.value);
   },
   createCommentNode(data) { allocate(); return defaultTreeAdapter.createCommentNode(data); },
   createElement(tag, ns, attrs) {
    allocate();
    if (tag === 'script' && !inertScript.test(attrs.find(a => a.name === 'type')?.value.trim() ?? '')) partial = true;
    if (attrs.some(a => /^on[a-z]/u.test(a.name) || /^javascript:/iu.test(a.value.trim()))) partial = true;
    return defaultTreeAdapter.createElement(tag, ns, attrs);
   },
  },
  onParseError(error) { if (error.code !== 'missing-doctype') partial = true; },
 });
 const root = document.childNodes.find((node): node is Tree.Element => 'tagName' in node && node.tagName === 'html');
 const body = root?.childNodes.find((node): node is Tree.Element => 'tagName' in node && node.tagName === 'body');
 function children(nodes: Tree.ChildNode[], depth: number): SourceNode[] {
  const output: SourceNode[] = [];
  for (const node of nodes) {
   budget.nodes(1, depth);
   if (node.nodeName === '#text' && 'value' in node) output.push(node.value);
   if (!('tagName' in node)) continue;
   if (node.namespaceURI !== html.NS.HTML || excludedTag(node.tagName)) {
    if (node.namespaceURI !== html.NS.HTML || node.tagName === 'noscript' || node.tagName === 'template' && !node.attrs.some(attr => attr.name === htmlFragmentAttr)) partial = true;
    continue;
   }
   const nested = children(node.childNodes, depth + 1);
   if (!node.sourceCodeLocation?.startTag) {
    for (const child of nested) output.push(child);
   } else output.push({ tag: node.tagName, attrs: new Map(node.attrs.map(a => [a.name, a.value])), children: nested });
  }
  return output;
 }
 const roots = children(body?.childNodes ?? [], 0);
 return { roots, partial: partial || !body };
}
