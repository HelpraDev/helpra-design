import { describe, expect, it } from 'vitest';
import { parseScreenConstants, parseScreenStylesheet, resolveScreenConstants, screenConstantSpelling } from '../../src/contracts/screen-constants.js';

import { defaultScreenConstants } from '../../src/contracts/screen-palette-constants.js';

describe('portable screen constants', () => {
  it('resolves both message width names without changing the stored keys or values', () => {
    const current = 'size.message-column-max-width';
    const legacy = ['size.works', 'chat', 'max-width'].join('-');
    const read = (id: string, constants: Record<string, string>) => resolveScreenConstants(`[[hd-token:${id}]]`, parseScreenConstants(constants));
    expect(read(current, { [legacy]: '720px' })).toBe('720px');
    expect(read(legacy, { [current]: '760px' })).toBe('760px');
    const both = { [current]: '760px', [legacy]: '720px' };
    expect(read(legacy, both)).toBe('720px');
    expect(read(current, both)).toBe('760px');
    expect(Object.keys(parseScreenConstants({ [legacy]: '720px' }))).toEqual([legacy]);
    expect(() => read(current, { [legacy]: `[[hd-token:${current}]]` })).toThrow(/Цикл/);
  });
  it('substitutes an alias and keeps literal CSS formatting', () => {
    const tokens = parseScreenConstants({ 'shadow.tight.light': '0 1px 2px #0001', 'shadow.card.light': '[[hd-token:shadow.tight.light]]' });
    expect(resolveScreenConstants('.card { box-shadow: [[hd-token:shadow.card.light]]; }', tokens)).toBe('.card { box-shadow: 0 1px 2px #0001; }');
  });
  it('keeps the pinned theme aliases linked to their semantic parent', () => {
    const registry = { ...defaultScreenConstants, 'color.panel-strong.light': '#f0efe9', 'color.logo-copper': '#a76e59' };
    const read = (id: string) => resolveScreenConstants('[[hd-token:' + id + ']]', registry);
    expect(read('color.field-bg.light')).toBe('#f0efe9');
    expect(read('color.field-bg.dark')).toBe(read('color.panel-strong.dark'));
    expect(read('color.resize-line')).toBe('#a76e59');
    expect(read('color.resize-line.dark')).toBe('#a76e59');
  });
  it('retains original CSS notation until a shared constant changes', () => {
    const variant = screenConstantSpelling('shadow.light', '0 1px 2px rgba(0,0,0,.1)', '0 1px 2px rgb(0 0 0 / 10%)');
    const raw = { 'shadow.light': '0 1px 2px rgba(0,0,0,.1)', 'shadow.variant': variant };
    const css = 'box-shadow:[[hd-token:shadow.variant]]';
    expect(resolveScreenConstants(css, parseScreenConstants(raw))).toBe('box-shadow:0 1px 2px rgb(0 0 0 / 10%)');
    expect(resolveScreenConstants(css, parseScreenConstants({ ...raw, 'shadow.light': 'none' }))).toBe('box-shadow:none');
    expect(() => parseScreenConstants({ 'shadow.variant': variant })).toThrow();
    expect(() => parseScreenConstants({ ...raw, 'shadow.light': '[[hd-token:shadow.variant]]' })).toThrow();
  });
  it('requires well-formed defined references and rejects cycles', () => {
    for (const marker of ['[[hd-token:missing]]', '[[hd-token:incomplete', '[[hd-token:constructor]]', '[[hd-token:loop]]']) {
      expect(() => resolveScreenConstants(marker, { loop: '[[hd-token:loop]]' })).toThrow();
    }
  });
  it('validates the formats for CSS sources and token dictionaries', () => {
    expect(parseScreenStylesheet({ schemaVersion: 1, template: 'a{color:red}' })).toBe('a{color:red}');
    expect(() => parseScreenStylesheet({ template: 'a{}' })).toThrow();
    expect(() => parseScreenConstants({ size: 7 })).toThrow();
  });
});
