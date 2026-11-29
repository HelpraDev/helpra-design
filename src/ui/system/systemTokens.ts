import { localized } from "../localizedCopy.js";
import type { SystemResult } from "../models.js";
import { resolveFoundationKey } from "../../system/css-token-blocks.js";
import type { IconName } from "../primitives.js";
import type { SystemToken, SystemTokenGroup } from "./systemBrowser.types.js";

const groupPresentation: Record<string, { label: string; icon: IconName }> = {
  color: { get label() { return localized("Цвета"); }, icon: "sun" },
  type: { get label() { return localized("Типографика"); }, icon: "text" },
  spacing: { get label() { return localized("Отступы"); }, icon: "region" },
  radius: { get label() { return localized("Скругления"); }, icon: "region" },
  shadow: { get label() { return localized("Тени"); }, icon: "layers" },
  fontSize: { get label() { return localized("Размер шрифта"); }, icon: "text" },
  fontWeight: { get label() { return localized("Насыщенность"); }, icon: "text" },
  lineHeight: { get label() { return localized("Межстрочный интервал"); }, icon: "text" },
  transition: { get label() { return localized("Движение"); }, icon: "play" },
  composer: { get label() { return localized("Композер и панели"); }, icon: "settings" },
};
const metadataKeys = new Set([
  "name",
  "label",
  "note",
  "description",
  "themes",
]);

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function token(value: unknown, name: string): SystemToken {
  const data = record(value);
  return {
    name: text(data.name) ?? name,
    value: Object.hasOwn(data, "value")
      ? data.value
      : Object.hasOwn(data, "$value")
        ? data.$value
        : value,
    usage: text(data.usage) ?? text(data.description),
  };
}

function tokensIn(value: unknown, key: string): SystemToken[] {
  const data = record(value);
  if (Array.isArray(data.tokens))
    return data.tokens.map((item, index) => token(item, `${key}.${index + 1}`));
  if (Array.isArray(value))
    return value.map((item, index) => token(item, `${key}.${index + 1}`));
  if (Object.hasOwn(data, "value") || Object.hasOwn(data, "$value"))
    return [token(value, key)];
  if (Object.keys(data).length)
    return Object.entries(data)
      .filter(
        ([name, item]) =>
          !metadataKeys.has(name) &&
          item !== null &&
          (!Array.isArray(item) || item.length > 0),
      )
      .map(([name, item]) => token(item, name));
  return value !== null &&
    value !== undefined &&
    value !== "" &&
    typeof value !== "object"
    ? [{ name: key, value }]
    : [];
}

function typographyCount(data: Record<string, unknown>): number {
  if (!Array.isArray(data.groups)) return 0;
  return data.groups.reduce((count, group: unknown) => {
    const styles = record(group).styles;
    return count + (Array.isArray(styles) ? styles.length : 0);
  }, 0);
}

export function tokenGroups(
  source: unknown,
  native: SystemResult | null,
): SystemTokenGroup[] {
  const original = record(source);
  if (Object.keys(original).length)
    return Object.entries(original).flatMap(([key, value]) => {
      if (["name", "version", "meta"].includes(key) || value === null)
        return [];
      const data = record(value);
      const styles = key === "type" ? typographyCount(data) : 0;
      const tokens = styles ? [] : tokensIn(value, key);
      if (!styles && !tokens.length) return [];
      const presentation = groupPresentation[key];
      const label =
        text(data.label) ?? text(data.name) ?? presentation?.label ?? key;
      return [
        {
          key,
          label,
          icon: presentation?.icon ?? "component",
          view: styles ? ("typography" as const) : ("tokens" as const),
          tokens,
          data: value,
          note: text(data.note) ?? text(data.description),
          count: styles || tokens.length,
          searchText: `${key} ${label} ${JSON.stringify(value)}`.toLowerCase(),
        },
      ];
    });
  if (!native) return [];
  const themes = Object.values(native.tokenBuild.byTheme);
  const catalog = themes.map(theme => [theme.theme, new Map(theme.catalog.map(item => [item.path, item]))] as const);
  const groups = new Map<string, SystemToken[]>();
  const seen = new Set<string>();
  for (const theme of themes) for (const item of theme.catalog) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    const key = item.path.split(".")[0] ?? item.type;
    const group = groups.get(key) ?? [];
    group.push({
      name: item.path,
      value: Object.fromEntries(catalog.map(([id, tokens]) => [id, tokens.get(item.path)?.cssValue ?? item.cssValue])),
      usage: item.alias ? `↳ ${item.alias}` : undefined,
    });
    groups.set(key, group);
  }
  return [...groups].map(([key, tokens]) => ({
    key,
    tokens,
    data: {},
    label: groupPresentation[key]?.label ?? key,
    icon: groupPresentation[key]?.icon ?? "component",
    view: "tokens",
    count: tokens.length,
    searchText: `${key} ${JSON.stringify(tokens)}`.toLowerCase(),
  }));
}

export function themedValue(value: unknown, theme: string): unknown {
  const data = record(value);
  const key = resolveFoundationKey(data, theme);
  return Object.hasOwn(data, key) ? data[key] : value;
}

export function resolveTokenValue(
  value: unknown,
  theme: string,
  tokens: ReadonlyMap<string, SystemToken>,
  visited = new Set<string>(),
): unknown {
  const themed = themedValue(value, theme);
  if (typeof themed !== "string") return themed;
  return themed.replace(/\{([^{}]+)\}/g, (match: string, name: string) => {
    const target = tokens.get(name);
    if (!target || visited.has(name) || visited.size >= 20) return match;
    const resolved = resolveTokenValue(
      target.value,
      theme,
      tokens,
      new Set([...visited, name]),
    );
    return typeof resolved === "string" || typeof resolved === "number"
      ? String(resolved)
      : match;
  });
}
