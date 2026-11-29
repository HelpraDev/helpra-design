import { expect, test } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { analyzeSource } from '../../src/system/source-analysis.js';

// Freeze the previous extraction semantics, including incomplete/nested CSS.
const previous = (text: string) => [...text.matchAll(/([^{}]+)\{/g)].flatMap(match => match[1]?.trim().startsWith('@') ? [] : (match[1] ?? '').split(',').map(selector => selector.trim()));
const examples = [
 '', '{}', '{{}}', '   {x}', 'before}after{', '.a,.b:hover{color:red}.c{',
 '@media screen{.a{color:red}.b{}}@font-face{font-family:Inter}',
 '.a{content:"{ literal }"} /* comment */ .b{', '.a{a}unfinished text',
 '@supports (display:grid){@media screen{.a,.b{}}}.c{',
 '/* comment */ @media screen{.a{}}', '.a{a}\n\t{ whitespace }',
 ...Array.from({ length: 40 }, (_, index) => `${'}'.repeat(index % 3)} .текст-${index},[data-x=",a"] { color:red; ${'{'.repeat(index % 2)}} ${'tail'.repeat(index)}`),
];

test('CSS and inline-style selectors retain every previous value and ordering', () => {
 for (const text of examples) {
  expect(analyzeSource('saved.css', text).styleSelectors).toEqual(previous(text));
  expect(analyzeSource('saved.html', `<style>${text}</style>`).styleSelectors).toEqual(previous(text));
 }
});

test('large selector lists retain legacy trim, order and empty values without an argument-count limit', () => {
 const values = Array.from({ length: 180000 }, (_, index) => index % 13 === 0 ? ' ' : ` .selector-${index} `);
 const text = values.join(',') + '{';
 const expected = previous(text);
 expect(expected).toHaveLength(180000);
 expect(analyzeSource('large-list.css', text).styleSelectors).toEqual(expected);
});

test('a large unmatched CSS tail cannot monopolize the source-analysis process', async () => {
 const run = promisify(execFile);
 // An external timeout bounds the regression even while the child JS thread is
 // blocked. This is a test guard, not a product deadline or a latency assertion.
 const result = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
  import { strict as assert } from 'node:assert';
  import { analyzeSource } from './src/system/source-analysis.ts';
  const text = '.before,button{color:red}.after{color:blue}' + 'x'.repeat(2 * 1024 * 1024);
  assert.deepEqual(analyzeSource('tail.css', text).styleSelectors, ['.before','button','.after']);
  assert.deepEqual(analyzeSource('tail.html', '<style>' + text + '</style>').styleSelectors, ['.before','button','.after']);
 `], { cwd: process.cwd(), timeout: 10000 });
 expect(result.stderr).toBe('');
});
