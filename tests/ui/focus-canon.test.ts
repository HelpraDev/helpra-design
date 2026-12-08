import { readFileSync, readdirSync } from 'node:fs';
import postcss from 'postcss';
import { expect, test } from 'vitest';
import { defaultScreenConstants } from '../../src/contracts/screen-palette-constants.js';

const tokensCss = new URL(import.meta.resolve('@helpra/ui/tokens.css'));
const sharedStyles = new URL(import.meta.resolve('@helpra/ui/styles.css'));
const nativeStyles = new URL('../../templates/native-components/components/styles.css', import.meta.url);
const colors = {
  light: { control: '#827873', field: 'rgba(147, 108, 88, 0.38)' },
  dark: { control: '#9e928b', field: 'rgba(208, 167, 143, 0.38)' },
};

test('uses the packaged Helpra focus colors in both themes', () => {
  const tokens = postcss.parse(readFileSync(tokensCss, 'utf8'));
  const themes = new Set<string>();
  tokens.walkRules(rule => {
    const scheme = rule.nodes.find(node => node.type === 'decl' && node.prop === 'color-scheme');
    if (scheme?.type !== 'decl' || (scheme.value !== 'light' && scheme.value !== 'dark')) return;
    if (!rule.nodes.some(node => node.type === 'decl' && node.prop === '--focus-ring')) return;
    const color = colors[scheme.value];
    const declarations = new Map(rule.nodes.flatMap(node => node.type === 'decl' ? [[node.prop, node.value]] : []));
    expect(declarations.get('--focus-ring'), rule.selector).toBe(color.control);
    expect(declarations.get('--field-focus-ring'), rule.selector).toBe(color.field);
    themes.add(scheme.value);
  });
  expect(themes).toEqual(new Set(['light', 'dark']));
});

test('seeds new screen projects with the same focus colors and width', () => {
  for (const theme of ['light', 'dark'] as const) {
    expect(defaultScreenConstants[`color.focus-ring.${theme}`]).toBe(colors[theme].control);
    expect(defaultScreenConstants[`color.field-focus-ring.${theme}`]).toBe(colors[theme].field);
  }
  expect(defaultScreenConstants['size.focus-ring-width']).toBe('1px');
});

test('uses the same focus colors in portable native components', () => {
  const styles = postcss.parse(readFileSync(nativeStyles, 'utf8'));
  for (const theme of ['light', 'dark'] as const) {
    const declarations = new Map<string, string>();
    styles.walkRules(rule => {
      if (rule.selectors.includes(`[data-theme="${theme}"]`)) {
        rule.walkDecls(declaration => { declarations.set(declaration.prop, declaration.value); });
      }
    });
    expect(declarations.get('--focus-ring')).toBe(colors[theme].control);
    expect(declarations.get('--field-focus-ring')).toBe(colors[theme].field);
  }
});

test.each([
  [sharedStyles, '.helpra-input:focus-visible', 'box-shadow', 'inset 0 0 0 1px var(--field-focus-ring)'],
  [sharedStyles, '.helpra-select__control:focus-visible', 'box-shadow', 'var(--shadow-lift), 0 0 0 1px var(--field-focus-ring)'],
  [sharedStyles, '.helpra-switch:focus-visible', 'outline', '1px solid var(--focus-ring)'],
  [sharedStyles, '.helpra-tabs__tab:focus-visible', 'outline', '1px solid var(--focus-ring)'],
  [new URL('../../src/ui/drawing/drawing.css', import.meta.url), '.drawing-text-input:focus', 'box-shadow', 'none'],
] as const)('keeps the focus treatment in %s for %s', (file, selector, property, value) => {
  const styles = postcss.parse(readFileSync(file, 'utf8'));
  const declarations: string[] = [];
  styles.walkRules(rule => {
    if (rule.selectors.includes(selector)) rule.walkDecls(property, decl => { declarations.push(decl.value); });
  });
  expect(declarations).toContain(value);
});

test('keeps focus rings on editor, external, sandbox and site controls at one pixel', () => {
  const roots = ['../../src/ui/', '../../src/sandbox/', '../../site/', '../../templates/native-components/'];
  const violations: string[] = [];
  for (const root of roots) {
    const dir = new URL(root, import.meta.url);
    const paths = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.css'));
    for (const path of paths) {
      postcss.parse(readFileSync(new URL(path, dir), 'utf8')).walkRules(rule => {
        if (!/:focus(?:-visible|-within)?\b/.test(rule.selector)) return;
        rule.walkDecls(/^(?:box-shadow|outline(?:-width|-color)?|border-color)$/, declaration => {
          const { prop, value } = declaration;
          const ring = /var\(--(?:field-|selectable-)?focus-ring\)/.test(value);
          const hardcoded = /var\(--[\w-]*copper\)|#[\da-f]{3,8}\b|rgba?\(/i.test(value);
          const visibleOutline = prop === 'outline' && /\bsolid\b/.test(value) && !/\b(?:transparent|Highlight)\b/i.test(value);
          const wideShadow = prop === 'box-shadow' && /\b0\s+0\s+0\s+(?!1px\b)[\d.]+px\b/.test(value);
          const wideRing = (ring || visibleOutline) && /\b(?!1px\b)[\d.]+px\b/.test(value);
          if (hardcoded || (visibleOutline && !ring) || wideRing || wideShadow) {
            violations.push(`${path}:${declaration.source?.start?.line} ${rule.selector} { ${prop}: ${value} }`);
          }
        });
      });
    }
  }
  expect(violations).toEqual([]);
});
