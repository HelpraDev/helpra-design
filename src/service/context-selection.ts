import postcss from 'postcss';
import { compoundSelectorSchema } from '../contracts/find-elements.js';
import { DesignError } from '../contracts/common.js';
import type { ContextResult, OperationInput } from '../contracts/operations.js';
import { htmlElements } from '../project/html-fragments.js';
import { compoundSelectors, matchesCompound, tokens } from '../search/query.js';
import { fitsContext } from './context-source.js';

function findRanges(source: string, path: string, input: OperationInput<'design_get_context'>) {
  const ranges: [number, number][] = [];
  if (input.section) {
    const { startLine, endLine } = input.section;
    let offset = 0, line = 1, start: number | undefined;
    while (offset <= source.length) {
      if (line === startLine) start = offset;
      const newline = source.indexOf('\n', offset);
      if (line === endLine || newline < 0) {
        if (start !== undefined) ranges.push([start, newline < 0 ? source.length : newline + 1]);
        break;
      }
      offset = newline + 1;
      line++;
    }
  } else if (input.selector && /\.css$/i.test(path)) {
    const selector = input.selector.trim();
    postcss.parse(source).walkRules(rule => {
      if (!rule.selectors.includes(selector) && rule.selector !== selector) return;
      const start = rule.source?.start?.offset, end = rule.source?.end?.offset;
      if (start !== undefined && end !== undefined) ranges.push([start, end]);
    });
  } else if (input.selector && /\.html?$/i.test(path)) {
    const selector = compoundSelectorSchema.safeParse(input.selector);
    if (!selector.success) throw new DesignError('invalid_input', 'HTML source selection uses compound selectors',
      { field: 'selector', expected: 'tag, ID, class or exact attribute predicates, separated by commas' });
    const parsed = compoundSelectors(selector.data);
    for (const node of htmlElements(source)) {
      const attrs = new Map(node.attrs.map(attr => [attr.name, attr.value]));
      const loc = node.sourceCodeLocation;
      if (loc && matchesCompound(parsed, node.tagName, attrs, tokens(attrs.get('class')))) ranges.push([loc.startOffset, loc.endOffset]);
    }
  }
  return ranges;
}

export function selectContext(base: ContextResult, input: OperationInput<'design_get_context'>, path: string, bytes: Uint8Array): ContextResult {
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new DesignError('invalid_input', 'Source selection requires a UTF-8 text file', { field: 'paths[0]', expected: 'UTF-8 source path' }); }
  if (input.selector && !/\.(?:css|html?)$/i.test(path)) {
    throw new DesignError('invalid_input', 'Selector excerpts require HTML or CSS', { field: 'paths[0]', expected: ['.html', '.htm', '.css'] });
  }
  const ranges = findRanges(source, path, input);
  const matches: NonNullable<ContextResult['sourceMatches']> = [];
  const result: ContextResult = { ...base, sourceMatches: matches, total: ranges.length };
  for (const [start, end] of ranges.slice(0, input.limit ?? 8)) {
    const cutoff = Math.min(end, start + 3000);
    const safeEnd = /[\uD800-\uDBFF]/.test(source[cutoff - 1] ?? '') ? cutoff - 1 : cutoff;
    matches.push({ path, start, end, content: source.slice(start, safeEnd), truncated: safeEnd < end });
    if (!fitsContext(result, 12 * 1024)) { matches.pop(); break; }
  }
  return result;
}
