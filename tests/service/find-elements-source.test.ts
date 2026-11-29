import ts from 'typescript';
import { parseScript } from '../../src/project/parse-script.js';
import { expect, test, vi } from 'vitest';
import { findElementsInputSchema } from '../../src/contracts/find-elements.js';
import { parseHtml } from '../../src/search/html.js';
import { parseReact } from '../../src/search/jsx.js';
import { SearchBudget } from '../../src/search/budget.js';
import { matchSource } from '../../src/search/source.js';
import { searchQuery } from '../../src/search/query.js';

test('HTML skips foreign and inert subtrees and searches full decoded text past a safe snippet boundary', () => {
 const prefix = 'a'.repeat(239), budget = new SearchBudget();
 const source = parseHtml('<!doctype html><body><p>' + prefix + '😀<b> Find&nbsp;  Me </b></p>' +
  '<svg><foreignObject><p>Find me</p></foreignObject></svg><template><p>Find me</p></template>' +
  '<noscript><p>Find me</p></noscript><script>throw Error("Find me")</script></body>', budget);
 const matches = matchSource(source.roots, searchQuery({ workingCopyId: 'test', selector: 'p', text: 'find me' }), budget);
 expect(matches).toHaveLength(1);
 expect(matches[0]?.textSnippet).toBe(prefix);
 expect(source.partial).toBe(true);
});

test('JSX and HTM retain the selected export and static siblings around opaque expressions', () => {
 const source = [
  'export function Unselected() { return <p>Other export</p>; }',
  'const Board = () => html`<section><input/><p class="label">Static ${computed()} &amp; text</p></section>`;',
  'export { Board as default };',
 ].join('\n');
 const budget = new SearchBudget(), result = parseReact(source, 'board.jsx', 'default', budget);
 const rows = matchSource(result.roots, searchQuery({ workingCopyId: 'test' }), budget);
 expect(rows.map(row => [row.selectorHint, row.textSnippet])).toEqual([
  ['section', 'Static & text'], ['input', ''], ['p.label', 'Static & text'],
 ]);
 const invalid = parseReact('export default () => <p', 'board.tsx', 'default', budget);
 expect(invalid).toEqual({ roots: [], partial: true });
});

test('static traversal fails on depth or file-size exhaustion', () => {
 const budget = new SearchBudget();
 expect(() => parseHtml('<div>'.repeat(300), budget)).toThrow(expect.objectContaining({ code: 'resource_limit' }));
 expect(() => budget.file(5 * 1024 * 1024)).toThrow(expect.objectContaining({ code: 'resource_limit' }));
});

test('the schema and selector parser reject line breaks in either quoted value', () => {
 for (const quote of ["'", '"']) {
  for (const separator of ['\r', '\n', '\f', '\u2028', '\u2029']) {
   const input = { workingCopyId: 'test', selector: '[title=' + quote + 'a' + separator + 'b' + quote + '].ok' };
   expect(findElementsInputSchema.safeParse(input).success).toBe(false);
   expect(() => searchQuery(input)).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  }
 }
});

test('full Unicode case folding is symmetric and binds equivalent cursor filters', () => {
 for (const forms of [['Σ', 'σ', 'ς'], ['Straße', 'STRASSE', 'STRAẞE'], ['ﬀ', 'FF'], ['Ꭰ', 'ꭰ'], ['𐐀', '𐐨']]) {
  const queries = forms.map(text => searchQuery({ workingCopyId: 'test', text }));
  expect(new Set(queries.map(query => query.binding)).size).toBe(1);
  for (const form of forms) {
   const roots = [{ tag: 'p', attrs: new Map(), children: ['Ο' + form] }];
   for (const query of queries) expect(matchSource(roots, query, new SearchBudget())).toMatchObject([{ textSnippet: 'Ο' + form }]);
  }
 }
 expect(searchQuery({ workingCopyId: 'test', text: 'ı' }).binding).not.toBe(searchQuery({ workingCopyId: 'test', text: 'I' }).binding);
});

test('TSX setup rejects oversized or dense unselected source before invoking the parser', () => {
 const limit = expect.objectContaining({ code: 'resource_limit' });
 for (const source of [' '.repeat(4 * 1024 * 1024 + 1), '0;'.repeat(140_000) + 'export default () => <p/>']) {
  const budget = new SearchBudget(), parse = vi.spyOn(budget, 'runSync');
  expect(() => parseReact(source, 'board.tsx', 'default', budget)).toThrow(limit);
  expect(parse).not.toHaveBeenCalled();
 }
 const deep = 'const unused = ' + '['.repeat(260) + '0' + ']'.repeat(260) + '; export default () => <p/>';
 expect(() => parseReact(deep, 'board.tsx', 'default', new SearchBudget())).toThrow(limit);
 const budget = new SearchBudget();
 budget.nodes(999_999);
 expect(() => parseReact('0;', 'board.tsx', 'default', budget)).toThrow(limit);
});

test('expired and interrupted parser setup reports the search deadline', () => {
 const budget = new SearchBudget(), parse = vi.fn();
 const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 30_001);
 try {
  expect(() => budget.parseSource('0;', parse)).toThrow(expect.objectContaining({ code: 'resource_limit' }));
  expect(parse).not.toHaveBeenCalled();
 } finally { clock.mockRestore(); }
 vi.spyOn(budget, 'timeLeft').mockReturnValue(5);
 expect(() => budget.runSync(() => {
  const end = performance.now() + 100;
  while (performance.now() < end) { /* simulate an opaque synchronous parser */ }
  throw new Error('Parser exceeded deadline');
 })).toThrow(expect.objectContaining({ code: 'resource_limit' }));
});

test.each(['.ts', '.mts', '.cts'])('a %s entrypoint keeps its static HTM match after a type assertion', ext => {
 const source = 'export default () => <View>htm`<button>Save</button>`;';
 const budget = new SearchBudget();
 const { roots } = parseReact(source, 'board' + ext, 'default', budget);
 expect(matchSource(roots, searchQuery({ workingCopyId: 'test', selector: 'button' }), budget))
  .toMatchObject([{ textSnippet: 'Save' }]);
});

test('parser charges every allocation, including nodes outside the reachable syntax tree', () => {
 const source = '/** @param {string} name */ function hello(name) { return name; }';
 const budget = new SearchBudget(), charges = vi.spyOn(budget, 'nodes');
 const file = parseScript('board.js', source, budget);
 let reachable = 0;
 function visit(node: ts.Node) { reachable++; ts.forEachChild(node, visit); }
 visit(file);
 const allocations = (file as ts.SourceFile & { nodeCount: number }).nodeCount;
 expect(allocations).toBeGreaterThan(reachable);
 expect(charges).toHaveBeenCalledTimes(allocations);
});

test('exhaustion during TypeScript allocation aborts the parse and leaves the next search usable', () => {
 const budget = new SearchBudget();
 // Leave a single node after admission, as the first constructor is entered.
 vi.spyOn(budget, 'nodes').mockImplementationOnce(() => budget.nodes(999_999));
 expect(() => parseScript('board.tsx', '<main/>', budget)).toThrow(expect.objectContaining({ code: 'resource_limit' }));
 expect(parseReact('export default () => <main/>', 'board.tsx', 'default', new SearchBudget()).roots)
  .toMatchObject([{ tag: 'main' }]);
});
