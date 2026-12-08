import tokens from '../../design-system/helpra/tokens.json' with { type: 'json' };
import { resolveScreenConstants, type ScreenConstants } from './screen-constants.js';
import { screenPaletteFallbacks } from './screen-palette-fallbacks.js';
import { helpraFocus } from './helpra-focus.js';

export type ScreenPaletteTheme = 'light' | 'dark';

export const screenConstantRef = (id: string): string => `[[hd-token:${id}]]`;

/** The same identity is used in the public palette and in migrated CSS. */
export function canonicalScreenTokenId(category: string, name: string, theme?: ScreenPaletteTheme): string {
  const group = category === 'box-shadow' ? 'shadow' : category === 'control-size' ? 'size' : category;
  const prefix = (group === 'font-family' ? 'font' : group) + '-';
  const token = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  return theme ? `${group}.${token}.${theme}` : `${group}.${token}`;
}

type ThemedToken = { name: string; value: Record<ScreenPaletteTheme, string> };
function themeConstants(group: 'color' | 'shadow', entries: readonly ThemedToken[]): ScreenConstants {
  const templates = Object.fromEntries(entries.flatMap(({ name, value }) =>
    (['light', 'dark'] as const).map((theme): [string, string] => {
      const alias = /^\{([^{}]+)\}$/u.exec(value[theme])?.[1];
      return [
        canonicalScreenTokenId(group, name, theme),
        alias ? screenConstantRef(canonicalScreenTokenId(group, alias, theme)) : value[theme],
      ];
    })));
  const resolved: Record<string, string> = Object.create(null);
  for (const { name, value } of entries) {
    const light = canonicalScreenTokenId(group, name, 'light');
    const dark = canonicalScreenTokenId(group, name, 'dark');
    resolved[light] = resolveScreenConstants(screenConstantRef(light), templates);
    resolved[dark] = resolveScreenConstants(screenConstantRef(dark), templates);
    // A theme-specific alias can currently equal the other theme's literal yet change independently.
    if (resolved[light] === resolved[dark] && value.light === value.dark) resolved[canonicalScreenTokenId(group, name)] = resolved[light];
  }
  return resolved;
}

function namedConstants(group: string, entries: readonly { name: string; value: string }[]): ScreenConstants {
  return Object.fromEntries(entries.map(({ name, value }) => [canonicalScreenTokenId(group, name), value]));
}

const typography = new Map(tokens.type.groups.flatMap(({ styles }) => styles.map(style => [style.name, style] as const)));
function typeStyle(name: string, property: 'fontSize' | 'fontWeight' | 'lineHeight'): string {
  const value = typography.get(name)?.[property];
  if (value === undefined) throw new Error(`Missing Helpra typography value: ${name}.${property}`);
  return String(value);
}

export const pinnedScreenConstants: ScreenConstants = {
  ...themeConstants('color', tokens.color.tokens),
  'color.focus-ring.light': helpraFocus.light.control,
  'color.focus-ring.dark': helpraFocus.dark.control,
  'color.field-focus-ring.light': helpraFocus.light.field,
  'color.field-focus-ring.dark': helpraFocus.dark.field,
  ...themeConstants('shadow', tokens.shadow.tokens),
  ...namedConstants('spacing', tokens.spacing.tokens.filter(({ name }) => !name.endsWith('-height'))),
  ...namedConstants('size', [
    ...tokens.spacing.tokens.filter(({ name }) => name.endsWith('-height')),
    ...tokens.composer.tokens.filter(({ name }) => name.endsWith('-width')),
  ]),
  ...namedConstants('radius', tokens.radius.tokens),
  ...namedConstants('font-size', tokens.fontSize.tokens),
  ...namedConstants('font-weight', tokens.fontWeight.tokens),
  ...namedConstants('line-height', tokens.lineHeight.tokens),
  ...namedConstants('font-family', Object.entries(tokens.type.families).map(([name, value]) => ({ name, value }))),
  'font-size.row-title': typeStyle('row-title', 'fontSize'),
  'font-size.hint': typeStyle('hint', 'fontSize'),
  'font-weight.medium': typeStyle('description', 'fontWeight'),
  'font-weight.semibold': typeStyle('row-title', 'fontWeight'),
  'line-height.section-title': typeStyle('section-title', 'lineHeight'),
};

export function screenPaletteThemedRef(group: 'color' | 'shadow', name: string, theme: ScreenPaletteTheme): string {
  const shared = canonicalScreenTokenId(group, name);
  const id = Object.hasOwn(pinnedScreenConstants, shared) ? shared : canonicalScreenTokenId(group, name, theme);
  return screenConstantRef(id);
}

function paletteAliases(group: 'color' | 'shadow', entries: readonly ThemedToken[]): ScreenConstants {
  const aliases: Record<string, string> = {};
  for (const { name, value } of entries) {
    const shared = canonicalScreenTokenId(group, name);
    for (const theme of ['light', 'dark'] as const) {
      const id = canonicalScreenTokenId(group, name, theme);
      const parent = /^\{([^{}]+)\}$/u.exec(value[theme])?.[1];
      if (Object.hasOwn(pinnedScreenConstants, shared)) {
        aliases[id] = screenConstantRef(shared);
        if (parent) aliases[shared] = screenPaletteThemedRef(group, parent, theme);
      } else if (parent) {
        aliases[id] = screenPaletteThemedRef(group, parent, theme);
      }
    }
  }
  return aliases;
}

export const defaultScreenConstants: ScreenConstants = {
  ...pinnedScreenConstants,
  ...paletteAliases('color', tokens.color.tokens),
  ...paletteAliases('shadow', tokens.shadow.tokens),
  ...screenPaletteFallbacks,
};
