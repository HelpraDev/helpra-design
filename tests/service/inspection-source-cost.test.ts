import { afterEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { buildUsageIndex } from '../../src/system/usage-index.js';
import * as analysis from '../../src/system/source-analysis.js';
import { artboard, component } from '../system/fixtures.js';

function fixture() {
 const files = {
  'entry.html': '<script type="module" src="./components/button/button.js"></script><link rel="stylesheet" href="./override.css"><link rel="stylesheet" href="./safe.css"><design-button data-design-id="primary">Start</design-button>',
  'components/button/button.js': "import './button.css'; customElements.define('design-button', class Button extends HTMLElement {});",
  'components/button/button.css': '.shared { color:red; }',
  'override.css': '.shared { color:blue; }',
  'safe.css': '.ordinary { color:green; }',
 };
 return { files, components: [component('button', 'components/button/button.js', 'html')], artboards: Array.from({ length: 4 }, (_, i) => artboard(`board-${i}`, 'entry.html')), contentRevision: `sha256:${'a'.repeat(64)}` };
}

afterEach(() => vi.restoreAllMocks());

test('repeated inspection dependencies check CSS once per source while preserving every global index field', () => {
 const analyze = analysis.analyzeFiles;
 const checks: { file: string; calls: () => number }[] = [];
 vi.spyOn(analysis, 'analyzeFiles').mockImplementation(files => {
  const result = analyze(files);
  for (const [file, parsed] of result) if (file.endsWith('.css')) {
   const some = vi.spyOn(parsed.styleSelectors, 'some');
   checks.push({ file, calls: () => some.mock.calls.length });
  }
  return result;
 });
 const index = buildUsageIndex(fixture());
 // Frozen from 0c9a3a1 before the predicate memo: IDs, hashes, ordering,
 // source nodes, per-artboard warnings, dependencies and complete coverage shape.
 expect(createHash('sha256').update(JSON.stringify(index)).digest('hex')).toBe('1e9e9225256c4552a56136d1733ea36ea43e74173d85f50a8b01be82168868ca');
 expect(checks.map(check => [check.file, check.calls()])).toEqual([
  ['components/button/button.css', 0], ['override.css', 1], ['safe.css', 1],
 ]);
 expect(index.warnings.filter(item => item.code === 'local_component_override').map(item => item.targetId)).toEqual(['board-0', 'board-1', 'board-2', 'board-3']);
});

test('inspection cost memo never survives another request with changed source or component selectors', () => {
 const input = fixture();
 const overridden = buildUsageIndex(input);
 const safe = buildUsageIndex({ ...input, files: { ...input.files, 'override.css': '.different { color:blue; }' } });
 expect(overridden.warnings.filter(item => item.code === 'local_component_override')).toHaveLength(4);
 expect(safe.warnings.filter(item => item.code === 'local_component_override')).toHaveLength(0);
 const changedComponents = buildUsageIndex({ ...input, files: { ...input.files, 'components/button/button.css': '.different { color:red; }' } });
 expect(changedComponents.warnings.filter(item => item.code === 'local_component_override')).toHaveLength(0);
 const newSharedSelectors = buildUsageIndex({ ...input, files: { ...input.files, 'components/button/button.css': '.ordinary { color:red; }' } });
 expect(newSharedSelectors.warnings.filter(item => item.code === 'local_component_override')).toMatchObject(Array.from({ length: 4 }, () => ({ path: 'safe.css' })));
});
