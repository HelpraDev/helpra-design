import type { SystemBrowserCatalog } from "../../../contracts/system-browser.types.js";
import { dsThemeIdSchema, dsTokenNameSchema } from "../../../contracts/design-system-tokens.js";
import {
  normalizeTokenSegment,
  parseRootThemeBlocks,
  resolveCssThemeId,
  resolveFoundationKey,
  rootBlocksForTheme,
  scanBlockCustomProperties,
  type CssRuleBlock,
} from "../../../system/css-token-blocks.js";
import type { StandaloneSystemSupplemental } from "../useSystemBrowser.js";
import { record, resolveTokenValue, tokenGroups } from "../systemTokens.js";
import {
  COLOR_GROUPS,
  FONT_SIZE_SPECS,
  FONT_WEIGHT_SPECS,
  LINE_HEIGHT_SPECS,
  RADIUS_SPECS,
  SPACING_SPECS,
  TRANSITION_SPECS,
  TYPOGRAPHY_SPECS,
  type FontFamilyTokenName,
} from "./openDsTokenSpecs.js";

export * from "./openDsTokenSpecs.js";

// The bundled palette and its earlier revisions both use the editor's calm focus defaults.
const bundledHelpraTokenHashes = new Set([
  "sha256:d7cdce6339097b4e3e37e8d3e38b1d9f964474756bc30232036eb33f8be6b124",
  "sha256:5307ef1c48f46c07f888216ac70763a78e6008c79a29720e93612ab4e2b7f260",
  "sha256:c7625c6c72bb70cd43bfb87555294ef64fc1d2b730f340707ba46426b2fdf74c",
  "sha256:bc645e174ce0f089fcbb544d330a8c8de7a8f0086b4fd6658e1212d98649d2c8",
]);

export interface OpenDsTheme {
  id: string;
  name?: string;
}

export interface OpenDsTokenState {
  themes: OpenDsTheme[];
  colors: Record<string, Record<string, string>>;
  fontFamilies: Record<FontFamilyTokenName, string>;
  spacing: Record<string, number>;
  radii: Record<string, number>;
  fontSizes: Record<string, number>;
  fontWeights: Record<string, number>;
  lineHeights: Record<string, number>;
  transitions: Record<string, { durationMs: number; suffix: string }>;
}

const toByteHex = (value: number): string =>
  Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0").toUpperCase();

export function normalizeCssColorToHex(raw: string): string | null {
  const trimmed = raw.trim();
  const hexMatch = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(trimmed);
  if (hexMatch) {
    const rgb = (hexMatch[1] ?? "").toUpperCase();
    const alpha = hexMatch[2]?.toUpperCase();
    return alpha && alpha !== "FF" ? `#${rgb}${alpha}` : `#${rgb}`;
  }
  const rgbaMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(trimmed);
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    const a = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
    const alphaByte = Math.max(0, Math.min(255, Math.round(a * 255)));
    const rgb = `${toByteHex(r)}${toByteHex(g)}${toByteHex(b)}`;
    return alphaByte === 255 ? `#${rgb}` : `#${rgb}${toByteHex(alphaByte)}`;
  }
  return null;
}

function dtcgColorToHex(node: unknown): string | null {
  const val = record(record(node).$value);
  if (val.colorSpace !== "srgb" || !Array.isArray(val.components) || val.components.length !== 3) {
    return null;
  }
  const [r, g, b] = val.components.map((item) => Number(item) * 255);
  if (![r, g, b].every((n) => Number.isFinite(n))) return null;
  const alpha = typeof val.alpha === "number" ? val.alpha : 1;
  const alphaByte = Math.max(0, Math.min(255, Math.round(alpha * 255)));
  const rgb = `${toByteHex(r ?? 0)}${toByteHex(g ?? 0)}${toByteHex(b ?? 0)}`;
  return alphaByte === 255 ? `#${rgb}` : `#${rgb}${toByteHex(alphaByte)}`;
}

function dtcgNumber(node: unknown): number | null {
  const raw = record(node).$value;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const val = record(raw).value;
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function collectCssDecls(cssText: string, blocks: ReturnType<typeof parseRootThemeBlocks>): Map<string, string> {
  const map = new Map<string, string>();
  for (const block of blocks) {
    const body = cssText.slice(block.bodyStart, block.bodyEnd);
    for (const decl of scanBlockCustomProperties(body)) {
      map.set(normalizeTokenSegment(decl.name), decl.value);
    }
  }
  return map;
}

function resolveThemes(
  rawThemes: unknown,
  foundationColors: Record<string, unknown>,
  colorValues: unknown[],
  cssBlocks: CssRuleBlock[],
): OpenDsTheme[] {
  const themes = new Map<string, OpenDsTheme>([["light", { id: "light" }], ["dark", { id: "dark" }]]);
  const add = (id: unknown, name?: unknown): void => {
    const parsed = dsThemeIdSchema.safeParse(id);
    if (!parsed.success) return;
    const key = normalizeTokenSegment(parsed.data);
    if (themes.has(key)) return;
    const label = typeof name === "string" ? name.trim() : "";
    themes.set(key, { id: parsed.data, ...(label ? { name: label } : {}) });
  };
  for (const value of Array.isArray(rawThemes) ? rawThemes : []) {
    const theme = record(value);
    add(typeof value === "string" ? value : theme.id, theme.name);
  }
  for (const [id, group] of Object.entries(foundationColors)) {
    // The foundation brand group contains shared colors.
    if (id !== "brand" && Object.entries(record(group)).some(([name, token]) =>
      dsTokenNameSchema.safeParse(normalizeTokenSegment(name)).success && Object.hasOwn(record(token), "$value"),
    )) add(id);
  }
  for (const value of colorValues) {
    for (const [id, color] of Object.entries(record(value))) {
      if (typeof color === "string") add(id);
    }
  }
  for (const block of cssBlocks) for (const id of block.themes.keys()) add(id);
  return [...themes.values()];
}

function setThemeColor(colors: OpenDsTokenState["colors"], name: string, theme: string, hex: string | null): void {
  if (!hex || !dsTokenNameSchema.safeParse(name).success) return;
  if (!Object.hasOwn(colors, name)) colors[name] = {};
  const entry = colors[name];
  if (entry) entry[theme] = hex;
}

export function resolveOpenDsTokenState(
  catalog: SystemBrowserCatalog,
  supplemental: StandaloneSystemSupplemental,
): OpenDsTokenState {
  const state: OpenDsTokenState = {
    themes: [],
    colors: Object.fromEntries(
      COLOR_GROUPS.flatMap((g) => g.tokens.map((t) => [t.name, { light: t.light, dark: t.dark }])),
    ),
    fontFamilies: Object.fromEntries(TYPOGRAPHY_SPECS.map((t) => [t.name, t.stack])) as Record<FontFamilyTokenName, string>,
    spacing: Object.fromEntries(SPACING_SPECS.map((t) => [t.name, t.defaultPx])),
    radii: Object.fromEntries(RADIUS_SPECS.map((t) => [t.name, t.defaultPx])),
    fontSizes: Object.fromEntries(FONT_SIZE_SPECS.map((t) => [t.name, t.defaultPx])),
    fontWeights: Object.fromEntries(FONT_WEIGHT_SPECS.map((t) => [t.name, t.defaultWeight])),
    lineHeights: Object.fromEntries(LINE_HEIGHT_SPECS.map((t) => [t.name, t.defaultValue])),
    transitions: Object.fromEntries(
      TRANSITION_SPECS.map((t) => [t.name, { durationMs: t.durationMs, suffix: t.suffix }]),
    ),
  };

  // Layer 1: DTCG foundation.tokens.json (supports both kebab-case and camelCase keys)
  const foundation = record(record(supplemental.foundation).foundation);
  const fColors = record(foundation.color);
  const rawJson = record(catalog.tokens?.data);
  const groups = tokenGroups(rawJson, null);
  const canonicalColors = groups.find((group) => group.key === "color")?.tokens ?? [];
  const cssBlocks = parseRootThemeBlocks(supplemental.tokensCss ?? "");
  state.themes = supplemental.themes?.map(theme => ({ id: theme.id, name: theme.label })) ?? resolveThemes(
    record(rawJson.color).themes, fColors, canonicalColors.map((token) => token.value), cssBlocks,
  );
  for (const { id } of state.themes) {
    const group = record(fColors[resolveFoundationKey(fColors, id)]);
    for (const [name, token] of Object.entries(group)) {
      setThemeColor(state.colors, normalizeTokenSegment(name), id, dtcgColorToHex(token));
    }
  }
  const fFont = record(foundation.font);
  for (const spec of TYPOGRAPHY_SPECS) {
    const fontKey = resolveFoundationKey(fFont, spec.name.slice(5));
    const raw = record(fFont[fontKey]).$value;
    if (Array.isArray(raw) && raw.length > 0) {
      state.fontFamilies[spec.name] = raw
        .map((item) => (typeof item === "string" && item.includes(" ") ? `"${item}"` : String(item)))
        .join(", ");
    } else if (typeof raw === "string" && raw.trim()) {
      state.fontFamilies[spec.name] = raw.trim();
    }
  }
  for (const [groupKey, target, prefix] of [
    ["spacing", state.spacing, "space-"],
    ["radius", state.radii, "radius-"],
    ["fontSize", state.fontSizes, "font-size-"],
    ["fontWeight", state.fontWeights, "font-weight-"],
    ["lineHeight", state.lineHeights, "line-height-"],
  ] as const) {
    const group = record(foundation[groupKey]);
    for (const name of Object.keys(target)) {
      const num = dtcgNumber(group[resolveFoundationKey(group, name, prefix)]);
      if (num !== null) target[name] = num;
    }
  }
  const fMotion = record(foundation.motion);
  for (const [name, current] of Object.entries(state.transitions)) {
    const motionKey = resolveFoundationKey(fMotion, name, "motion-");
    const dur = dtcgNumber(record(fMotion[motionKey]).duration);
    if (dur !== null) current.durationMs = dur;
  }

  // Layer 2: canonical tokens.json (if present)
  if (catalog.tokens?.data) {
    const bundledDefaults = bundledHelpraTokenHashes.has(catalog.tokens.hash);
    const allTokens = new Map(groups.flatMap((g) => g.tokens.map((t) => [t.name, t] as const)));
    for (const token of canonicalColors) {
      const name = normalizeTokenSegment(token.name);
      if (bundledDefaults && name === "focus-ring") continue;
      for (const { id } of state.themes) {
        const resolved = resolveTokenValue(token.value, id, allTokens);
        const hex = typeof resolved === "string" ? normalizeCssColorToHex(resolved) : null;
        setThemeColor(state.colors, name, id, hex);
      }
    }
    const families = record(record(rawJson.type).families);
    for (const spec of TYPOGRAPHY_SPECS) {
      const val = families[spec.name.slice(5)];
      if (typeof val === "string" && val.trim()) state.fontFamilies[spec.name] = val.trim();
    }
    for (const [key, target] of [
      ["spacing", state.spacing],
      ["radius", state.radii],
      ["fontSize", state.fontSizes],
      ["fontWeight", state.fontWeights],
      ["lineHeight", state.lineHeights],
    ] as const) {
      const group = groups.find((g) => g.key === key);
      for (const tok of group?.tokens ?? []) {
        if (Object.hasOwn(target, tok.name) && (typeof tok.value === "string" || typeof tok.value === "number")) {
          const parsed = parseFloat(String(tok.value));
          if (Number.isFinite(parsed)) target[tok.name] = parsed;
        }
      }
    }
    const transGroup = groups.find((g) => g.key === "transition");
    for (const tok of transGroup?.tokens ?? []) {
      const target = state.transitions[tok.name];
      if (target && typeof tok.value === "string") {
        const m = /^(\d+(?:\.\d+)?)ms(.*)$/.exec(tok.value.trim());
        if (m?.[1]) {
          target.durationMs = parseFloat(m[1]);
          target.suffix = m[2] ?? target.suffix;
        }
      }
    }
  }

  // Layer 3: tokens.css (if present — authoritative live CSS values, comment & theme-order aware)
  if (supplemental.tokensCss) {
    const sharedMap = collectCssDecls(supplemental.tokensCss, cssBlocks);
    const resolveVar = (map: Map<string, string>, key: string, depth = 0): string | undefined => {
      if (depth > 6) return undefined;
      const val = map.get(key);
      if (!val) return undefined;
      const alias = /^var\(\s*--([a-z0-9_-]+)\s*\)$/i.exec(val);
      return alias?.[1] ? resolveVar(map, normalizeTokenSegment(alias[1]), depth + 1) : val;
    };
    for (const { id } of state.themes) {
      const theme = resolveCssThemeId(cssBlocks, id);
      const map = collectCssDecls(supplemental.tokensCss, rootBlocksForTheme(cssBlocks, theme));
      for (const name of map.keys()) {
        const value = resolveVar(map, name);
        setThemeColor(state.colors, name, id, value ? normalizeCssColorToHex(value) : null);
      }
    }
    for (const spec of TYPOGRAPHY_SPECS) {
      const val = resolveVar(sharedMap, spec.name);
      if (val) state.fontFamilies[spec.name] = val;
    }
    for (const target of [state.spacing, state.radii, state.fontSizes, state.fontWeights, state.lineHeights]) {
      for (const name of Object.keys(target)) {
        const raw = sharedMap.get(name);
        if (raw !== undefined) {
          const parsed = parseFloat(raw);
          if (Number.isFinite(parsed)) target[name] = parsed;
        }
      }
    }
    for (const [name, target] of Object.entries(state.transitions)) {
      const raw = sharedMap.get(name);
      const m = raw ? /^(\d+(?:\.\d+)?)ms(.*)$/.exec(raw) : null;
      if (m?.[1]) {
        target.durationMs = parseFloat(m[1]);
        target.suffix = m[2] ?? target.suffix;
      }
    }
  }

  return state;
}
