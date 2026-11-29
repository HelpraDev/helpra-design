import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalScreenTokenId, defaultScreenConstants, pinnedScreenConstants } from '../src/contracts/screen-palette-constants.js';
import source from '../design-system/helpra/tokens.json' with { type: 'json' };
import { colorKey, cssValues, dimensionKey, fontFamilyKey, shadowKey } from './screen-tokenize-values.mjs';

export type Theme = 'light' | 'dark';
export type Category =
  | 'color' | 'box-shadow' | 'text-shadow' | 'radius' | 'spacing' | 'control-size'
  | 'font-size' | 'font-weight' | 'font-family' | 'line-height' | 'letter-spacing' | 'word-spacing';

const tokenName = z.string().regex(/^[a-z0-9-]+$/u);
const themed = z.object({ light: z.string(), dark: z.string() });
const tokens = z.object({ tokens: z.array(z.object({ name: tokenName, value: z.string() })) });
const themes = z.object({ tokens: z.array(z.object({ name: tokenName, value: themed })) });
const catalog = z.object({
  color: themes, shadow: themes, radius: tokens, spacing: tokens, fontSize: tokens, fontWeight: tokens,
  lineHeight: tokens, composer: tokens, type: z.object({ families: z.record(tokenName, z.string()) }),
}).parse(source);

interface Token { category: Category; name: string; value: string; theme?: Theme }
const byName = new Map<string, Token[]>();
const byValue = new Map<string, Token[]>();

function matchKey(category: Category, value: string): string | undefined {
  switch (category) {
    case 'box-shadow': return shadowKey(cssValues(value));
    case 'text-shadow': return shadowKey(cssValues(value), true);
    case 'font-family': return fontFamilyKey(cssValues(value));
    case 'color': {
      const values = cssValues(value);
      if (values.length === 1 && values[0]) return colorKey(values[0]);
      return value;
    }
    default: return dimensionKey(value);
  }
}

function add(token: Token): void {
  const key = matchKey(token.category, token.value);
  if (key === undefined) throw new Error(`Invalid Helpra token ${token.name}`);
  const names = byName.get(token.name) ?? [];
  names.push(token);
  byName.set(token.name, names);
  const valueKey = `${token.category}:${key}`;
  const values = byValue.get(valueKey) ?? [];
  values.push(token);
  byValue.set(valueKey, values);
}

function addThemed(category: Category, group: typeof catalog.color): void {
  const entries = new Map(group.tokens.map(token => [token.name, token.value]));
  function resolve(name: string, theme: Theme, seen: string[]): string {
    const value = entries.get(name)?.[theme];
    if (value === undefined || seen.includes(name)) throw new Error(`Invalid Helpra alias ${name}/${theme}`);
    const alias = /^\{([^{}]+)\}$/u.exec(value)?.[1];
    return alias ? resolve(alias, theme, [...seen, name]) : value;
  }
  for (const name of entries.keys()) {
    for (const theme of ['light', 'dark'] as const) add({ category, name, theme, value: resolve(name, theme, []) });
  }
}

function addFlat(category: Category, entries: typeof catalog.radius.tokens): void {
  for (const { name, value } of entries) add({ category, name, value });
}

// The same package supplies the public palette. Its identities stay stable across older catalog pins.
addThemed('color', catalog.color);
addThemed('box-shadow', catalog.shadow);
addFlat('radius', catalog.radius.tokens.filter(({ name }) => name.startsWith('radius-')));
addFlat('spacing', catalog.spacing.tokens.filter(({ name }) => !name.endsWith('-height')));
addFlat('control-size', [
  ...catalog.spacing.tokens.filter(({ name }) => name.endsWith('-height')),
  ...catalog.composer.tokens.filter(({ name }) => name.endsWith('-width')),
  ...Object.entries(defaultScreenConstants).flatMap(([id, value]) => id.startsWith('size.') && !Object.hasOwn(pinnedScreenConstants, id)
    ? [{ name: id.slice('size.'.length), value }] : []),
]);
addFlat('font-size', catalog.fontSize.tokens);
addFlat('font-weight', catalog.fontWeight.tokens);
addFlat('line-height', catalog.lineHeight.tokens);
addFlat('font-family', Object.entries(catalog.type.families).map(([family, value]) => ({ name: `font-${family}`, value })));

export function canonicalCategory(name: string): Category | undefined {
  return byName.get(name)?.[0]?.category;
}

export function canonicalMatches(category: Category, value: string, theme?: Theme): Token[] {
  const key = matchKey(category, value);
  if (key === undefined) return [];
  const candidates = byValue.get(`${category}:${key}`) ?? [];
  return theme === undefined ? candidates : candidates.filter(token => !token.theme || token.theme === theme);
}

function valueSuffix(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9.-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 48) || 'value';
  const hash = createHash('sha256').update(value).digest('hex').slice(0, 16);
  return `${slug}.${hash}`;
}

export interface ConstantChoice {
  id: string;
  spellingOf?: { id: string; baseline: string };
}

export function chooseConstant(
  category: Category, value: string, raw: string, role: string, names: readonly string[], theme?: Theme,
  unique = false,
): ConstantChoice {
  const candidates = canonicalMatches(category, value, theme);
  const matching = names.map(name => candidates.filter(token => token.name === name)).find(group => group.length > 0);
  const group = matching ?? (unique && new Set(candidates.map(token => token.name)).size === 1 ? candidates : []);
  const token = group[0];
  if (token) {
    const shared = canonicalScreenTokenId(category, token.name);
    const useShared = token.theme !== undefined && pinnedScreenConstants[shared] === token.value;
    const base = canonicalScreenTokenId(category, token.name, useShared ? undefined : token.theme);
    if (raw === token.value) return { id: base };
    const id = `${base}.variant.${valueSuffix(raw)}`;
    // CSS source spelling can follow its base token. An HTML entity spelling has an additional
    // quoting context and cannot safely expand to a new unescaped CSS value.
    return raw === value ? { id, spellingOf: { id: base, baseline: token.value } } : { id };
  }
  return { id: `historical.${category}.${role}.${valueSuffix(raw)}` };
}
