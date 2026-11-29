import { parse, type Declaration } from 'postcss';
import { describe, expect, it } from 'vitest';
import { cssValues, isColor, isDimension, type CssValue } from '../../scripts/screen-tokenize-values.mjs';
import { resolveScreenConstants } from '../../src/contracts/screen-constants.js';
import { defaultScreenConstants } from '../../src/contracts/screen-palette-constants.js';
import { screenPaletteCssTemplate } from '../../src/contracts/screen-palette-styles.js';
import { screenStylesId } from '../../src/contracts/screen-palette.js';
import { seededScreenPool } from '../../src/contracts/screen-palette-seed.js';

const reference = '--screen-constant';
const placeholders = Object.fromEntries(Object.keys(defaultScreenConstants).map(id => [id, `var(${reference})`]));
const sizeProperty = /(?:^|-)(?:width|height|size)$/u;
const gridProperty = /^grid(?:-|$)/u;
const typography = /^(?:font(?:-family|-size|-weight|-style)?|line-height|letter-spacing|word-spacing)$/u;
const cssKeyword = /^(?:inherit|initial|unset|revert(?:-layer)?|normal)$/u;

function technicalDimension({ prop, parent }: Declaration, dimension: string): boolean {
  if (parseFloat(dimension) === 0) return true;
  if (parent?.type === 'rule' && parent.selector === '.hd-screen-sr-only'
      && /^(?:inline-size|block-size|margin|clip-path)$/u.test(prop)) return /^(?:-?1px|50%)$/u.test(dimension);
  if (sizeProperty.test(prop) && /^(?:100vh|\d+%)$/u.test(dimension)) return true;
  if (prop === 'padding' && /^\d+(?:\.\d+)?vw$/u.test(dimension)) return true;
  return gridProperty.test(prop) && /^\d+(?:\.\d+)?fr$/u.test(dimension);
}

function inspectPalette(template: string): string[] {
  const css = parse(resolveScreenConstants(template, placeholders));
  const variables = new Set([reference]);
  const problems: string[] = [];
  css.walkDecls(/^--/u, ({ prop }) => { variables.add(prop); });
  css.walkDecls(decl => {
    if (typography.test(decl.prop) && !cssKeyword.test(decl.value) && !decl.value.includes('var(')) {
      problems.push(`${decl.prop}: ${decl.value}`);
      return;
    }
    if (decl.prop.startsWith('--') && !decl.value.includes('var(')) {
      problems.push(`${decl.prop}: ${decl.value}`);
      return;
    }
    function inspect(value: CssValue): void {
      const [first, ...rest] = value.args ?? [];
      if (value.name === 'var') {
        if (!first || !variables.has(first.text)) problems.push(`${decl.prop}: ${value.text}`);
        rest.forEach(inspect);
        return;
      }
      if ((isDimension(value.text) && !technicalDimension(decl, value.text))
          || (isColor(value) && value.text !== 'transparent')
          || ((decl.prop === 'font' || decl.prop === 'font-family') && value.text !== '/' && !cssKeyword.test(value.text))) {
        problems.push(`${decl.prop}: ${value.text}`);
        return;
      }
      if (value.name === 'repeat' && gridProperty.test(decl.prop) && first && /^\d+$/u.test(first.text)) rest.forEach(inspect);
      else value.args?.forEach(inspect);
    }
    cssValues(decl.value).forEach(inspect);
  });
  return problems;
}

describe('public screen palette CSS', () => {
  it('takes visual values from the seeded registry', () => {
    expect(inspectPalette(screenPaletteCssTemplate)).toEqual([]);
    expect(seededScreenPool[screenStylesId]).toEqual([`<style>${screenPaletteCssTemplate}</style>`]);
    expect(() => parse(resolveScreenConstants(screenPaletteCssTemplate, defaultScreenConstants))).not.toThrow();
  });

  it('uses the owner canon for chat, the desktop work area and embedded tables', () => {
    const css = resolveScreenConstants(screenPaletteCssTemplate, defaultScreenConstants);
    const parsed = parse(css);
    const declarations = (selector: string): Record<string, string> => {
      const values: Record<string, string> = {};
      parsed.walkRules(selector, rule => {
        if (rule.parent !== parsed) return;
        rule.walkDecls(({ prop, value }) => { values[prop] = value; });
      });
      return values;
    };
    expect(css).toContain('--hd-screen-bubble-out-bg:#ecd5c7;--hd-screen-bubble-out-ink:#4d3a30;');
    expect(css).toContain('--hd-screen-bubble-out-bg:#5a4035;--hd-screen-bubble-out-ink:#f4e7dc;');
    expect(css).toContain('--hd-screen-panel-strong:#fcfbf9;');
    expect(css).toContain('--hd-screen-panel-strong:#363636;');
    expect(declarations('.hd-screen-chat-message--outgoing')).toMatchObject({
      'border-radius': '13px 13px 4px 13px', color: 'var(--hd-screen-bubble-out-ink)', background: 'var(--hd-screen-bubble-out-bg)',
    });
    expect(resolveScreenConstants('[[hd-token:radius.chat-bubble]]', {
      ...defaultScreenConstants, 'radius.card': '11px', 'radius.tail': '3px',
    })).toBe('11px 11px 3px 11px');
    expect(declarations('.hd-screen-chat').background).toBe('var(--hd-screen-window)');
    expect(declarations('.hd-screen-composer__shell')).toMatchObject({
      'border-radius': 'var(--hd-screen-radius-composer)', background: 'var(--hd-screen-panel-strong)', 'box-shadow': 'var(--hd-screen-lift)',
    });
    expect(declarations('.hd-screen-sidebar-layout__content')).toMatchObject({
      'border-radius': '17px 0 0 17px', 'box-shadow': 'var(--hd-screen-panel-edge)', overflow: 'hidden',
    });
    expect(declarations('.hd-screen-table-scroll')).toMatchObject({
      'border-radius': 'var(--hd-screen-radius-card)', background: 'var(--hd-screen-card-bg)', 'box-shadow': 'var(--hd-screen-lift)',
    });
    const fullScreen = parsed.nodes.find(node => node.type === 'rule' && node.selector.endsWith(') > .hd-screen-table-scroll'));
    expect(fullScreen?.type === 'rule' && declarations(fullScreen.selector)).toMatchObject({
      'border-radius': '0', background: 'var(--hd-screen-window)', 'box-shadow': 'none',
    });
    parsed.walkRules(/^\.hd-screen-table tbody tr/u, rule => {
      expect(rule.nodes.some(node => node.type === 'decl' && node.prop.startsWith('background'))).toBe(false);
    });
  });

  it.each([
    ['box-shadow:0 2px 3px #1234', 'box-shadow: 2px'],
    ['border-radius:calc(5px + var(--screen-constant))', 'border-radius: 5px'],
    ['min-block-size:41px', 'min-block-size: 41px'],
    ['--some-control-width:32px', '--some-control-width: 32px'],
    ['font-family:Arial', 'font-family: Arial'],
    ['font:var(--screen-constant) Arial', 'font: Arial'],
    ['border-bottom:1px solid transparent', 'border-bottom: 1px'],
    ['gap:var(--missing)', 'gap: var(--missing)'],
  ])('rejects embedded visuals in %s', (declaration, diagnostic) => {
    expect(inspectPalette(`.sample{${declaration}}`)).toContain(diagnostic);
  });
});
