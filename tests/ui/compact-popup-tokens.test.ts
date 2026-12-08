import { readdirSync, readFileSync } from 'node:fs';
import postcss from 'postcss';
import { expect, test } from 'vitest';
import { compactShadows, hairlineExpressions } from '../fixtures/compact-popup-shadows.js';
import { runtimeTooltipTokens } from '../../src/render/runtime-tooltip-tokens.js';

const tokensCss = readFileSync(new URL(import.meta.resolve('@helpra/ui/tokens.css')), 'utf8');

test('keeps the packaged popup token declarations canonical', () => {
  const declarations = postcss.parse(tokensCss);
  for (const elevation of ['tight', 'overlay', 'modal', 'fab'] as const) {
    const values = new Set<string>();
    declarations.walkDecls(`--shadow-${elevation}`, declaration => { values.add(declaration.value); });
    expect(values).toEqual(new Set([compactShadows.dark[elevation], compactShadows.light[elevation]]));
  }
  const hairlines = new Set<string>();
  declarations.walkDecls('--hairline-subtle', declaration => { hairlines.add(declaration.value); });
  expect(hairlines).toEqual(new Set(Object.values(hairlineExpressions)));
});

const onePixelRing = /(?:^|[\s,])0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+1px(?=\s|,|$)/;

function isFocusSelector(selector: string): boolean {
  const negation = /:not\((?:[^()]|\([^()]*\))*\)/g;
  return /:focus(?:-visible|-within)?(?![\w-])/.test(selector.replace(negation, ''));
}

test.each([
  ['.surface:not(:focus-visible)', false],
  ['.surface:not(:has(input:focus-within))', false],
  ['.surface:not(:disabled):focus-visible', true],
  ['.surface:has(input:focus)', true],
] as const)('identifies positive focus in %s as %s', (selector, focused) => {
  expect(isFocusSelector(selector)).toBe(focused);
});

test('uses shadow tokens without inset shadows or outline rings', () => {
  for (const css of [tokensCss, runtimeTooltipTokens]) {
    postcss.parse(css).walkDecls(/^--shadow-/, ({ prop, value }) => {
      expect(value, prop).not.toMatch(/\binset\b/);
      expect(value, prop).not.toMatch(onePixelRing);
    });
  }
});

test('keeps perimeter hairlines out of editor and site styles while allowing focus and dividers', () => {
  const frames: string[] = [];
  for (const directory of ['../../src/ui/', '../../site/']) {
    const root = new URL(directory, import.meta.url);
    for (const filename of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!filename.endsWith('.css')) continue;
      const stylesheet = postcss.parse(readFileSync(new URL(filename, root), 'utf8'));
      stylesheet.walkRules(rule => {
        if (rule.selectors.every(isFocusSelector)) return;
        rule.walkDecls(/^(?:border|outline|box-shadow)$/, ({ prop, value }) => {
          const perimeter = prop === 'box-shadow' ? onePixelRing.test(value) : /var\(--hairline(?:-subtle)?\)/.test(value);
          if (perimeter) {
            frames.push(`${filename} ${rule.selector} { ${prop}: ${value} }`);
          }
        });
      });
    }
  }
  expect(frames).toEqual([]);
});
