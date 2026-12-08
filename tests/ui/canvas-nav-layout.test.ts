import { readFile } from 'node:fs/promises';
import { parse } from 'postcss';
import { expect, test } from 'vitest';

test('anchors the breadcrumb and navigation in one column with room to scroll above canvas controls', async () => {
  const css = parse(await readFile(new URL('../../src/ui/navigation.css', import.meta.url), 'utf8'));
  const declarations = (selector: string) => {
    const result = new Map<string, string>();
    css.walkRules(selector, rule => {
      rule.walkDecls(declaration => { result.set(declaration.prop, declaration.value); });
    });
    return result;
  };
  expect(Object.fromEntries(declarations('.canvas-nav-anchor'))).toMatchObject({
    display: 'flex', 'flex-direction': 'column', gap: 'var(--space-2)',
  });
  expect(declarations('.canvas-nav-anchor').get('--canvas-nav-bottom'))
    .toContain('var(--canvas-nav-tools-height, 0px) + var(--canvas-toolbar-bottom) + var(--space-2)');
  expect(declarations('.canvas-nav-panel').get('min-height')).toBe('0');
  expect(declarations('.canvas-nav-scroll').get('overflow')).toBe('auto');
});
