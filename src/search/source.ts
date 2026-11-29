import { caseFold } from 'unicode-case-folding';
import type { SearchBudget } from './budget.js';
import { hashBytes } from '../project/paths.js';
import { normalizeText, structureVersion, tokens, type SearchQuery } from './query.js';

export interface ElementSource {
 tag: string;
 attrs: Map<string, string>;
 children: SourceNode[];
}
export type SourceNode = string | ElementSource;
export interface ParsedSource { roots: SourceNode[]; partial: boolean }
export type ElementRow = { structuralHash: string; textSnippet: string; selectorHint: string };

function hint(tag: string, classes: string[]) {
 let value = tag.length <= 512 && /^[a-z][a-z0-9-]*$/u.test(tag) ? tag : '';
 for (const name of classes) {
  if (/^[A-Za-z_][\w-]*$/u.test(name) && value.length + name.length < 512) value += '.' + name;
 }
 return value || '*';
}

/** One postorder hash per included element. Read its text range from the shared
 * descendant-text buffer and retain matching occurrences in document preorder. */
export function matchSource(roots: SourceNode[], query: SearchQuery, budget: SearchBudget): ElementRow[] {
 const chunks: string[] = [];
 const entries: { node: ElementSource; start: number; end: number; hash: string; classes: string[] }[] = [];
 let length = 0;
 function visit(node: SourceNode, depth: number): string | undefined {
  budget.nodes(1, depth);
  if (typeof node === 'string') { chunks.push(node); length += node.length; return; }
  const classes = [...new Set(tokens(node.attrs.get('class')))].sort();
  const entry = { node, start: length, end: length, hash: '', classes };
  entries.push(entry);
  const hashes: string[] = [];
  for (const child of node.children) {
   const hash = visit(child, depth + 1);
   if (hash) hashes.push(hash);
  }
  entry.hash = hashBytes(JSON.stringify([structureVersion, node.tag, tokens(node.attrs.get('role')), classes, hashes]));
  entry.end = length;
  return entry.hash;
 }
 for (const node of roots) visit(node, 0);
 const text = chunks.join(''), rows: ElementRow[] = [];
 for (const { node, start, end, hash, classes } of entries) {
  budget.check();
  if (query.structuralHash && hash !== query.structuralHash || !query.accepts(node.tag, node.attrs, classes)) continue;
  budget.text(end - start);
  const normalized = normalizeText(text.slice(start, end));
  if (query.text && !caseFold(normalized).includes(query.text)) continue;
  const textSnippet = normalized.slice(0, 240).replace(/[\uD800-\uDBFF]$/u, '');
  rows.push({ structuralHash: hash, textSnippet, selectorHint: hint(node.tag, classes) });
 }
 budget.check();
 return rows;
}
