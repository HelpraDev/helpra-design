import { dsThemeIdSchema } from '../contracts/design-system-tokens.js';

export interface CssRuleBlock {
  selectorCount: number;
  bodyStart: number;
  bodyEnd: number;
  themes: Map<string, number>;
  rootSpecificity: number;
}

export interface CssDeclMatch {
  name: string;
  valueStart: number;
  valueEnd: number;
  value: string;
}

/** Normalizes a DTCG key into the same kebab-case space used by `tokenCssName`. */
export function normalizeTokenSegment(segment: string): string {
  return segment
    .replace(/[._]/g, '-')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();
}

/**
 * Resolves an existing key inside a DTCG foundation group so camelCase keys
 * (e.g. `cardBg`, `textMuted`, `bodyLarge`) or prefix-stripped keys (`card`)
 * are updated in place instead of creating colliding kebab-case duplicates.
 */
export function resolveFoundationKey(
  group: Record<string, unknown>,
  patchName: string,
  stripPrefix?: string,
): string {
  if (Object.hasOwn(group, patchName)) return patchName;
  const targets = [normalizeTokenSegment(patchName)];
  if (stripPrefix && patchName.startsWith(stripPrefix) && patchName.length > stripPrefix.length) {
    targets.push(normalizeTokenSegment(patchName.slice(stripPrefix.length)));
  }
  const keys = Object.keys(group);
  for (const target of targets) {
    const match = keys.find((key) => normalizeTokenSegment(key) === target);
    if (match) return match;
  }
  return patchName;
}

function stripCssComments(input: string): string {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | null = null;
  while (i < input.length) {
    const ch = input[i] ?? '';
    const next = input[i + 1] ?? '';
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < input.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end < 0) break;
      out += ' ';
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    out += ch;
    i += 1;
  }
  return out;
}

function splitSelectorList(selector: string): string[] {
  const cleaned = stripCssComments(selector);
  const items: string[] = [];
  let current = '';
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i] ?? '';
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < cleaned.length) {
        current += cleaned[i + 1] ?? '';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[' || ch === '(') {
      depth += 1;
      current += ch;
    } else if (ch === ']' || ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) items.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) items.push(tail);
  return items;
}

function themeFromSelector(selector: string): string | undefined {
  const match = /^(?::root|html)?\[\s*data-theme\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s\]]+))\s*\]$/i.exec(selector);
  const parsed = dsThemeIdSchema.safeParse(match?.[1] ?? match?.[2] ?? match?.[3]);
  return parsed.success ? parsed.data : undefined;
}

/** Parses top-level `:root` / `[data-theme=...]` blocks while skipping comments and strings. */
export function parseRootThemeBlocks(cssText: string): CssRuleBlock[] {
  const blocks: CssRuleBlock[] = [];
  let i = 0;
  let depth = 0;
  let selectorStart = 0;
  let currentSelector = '';
  let currentBodyStart = -1;
  let quote: '"' | "'" | null = null;

  while (i < cssText.length) {
    const ch = cssText[i] ?? '';
    const next = cssText[i + 1] ?? '';
    if (quote) {
      if (ch === '\\' && i + 1 < cssText.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = cssText.indexOf('*/', i + 2);
      i = end < 0 ? cssText.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) {
        currentSelector = cssText.slice(selectorStart, i);
        currentBodyStart = i + 1;
      }
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (depth === 1 && currentBodyStart >= 0) {
        const selectors = splitSelectorList(currentSelector);
        const themes = new Map<string, number>();
        let rootSpecificity = 0;
        for (const sel of selectors) {
          const theme = themeFromSelector(sel);
          // These simple selectors only contribute class/attribute and type specificity.
          const specificity = sel.startsWith(':') ? 10 : /^html/i.test(sel) ? 1 : 0;
          if (theme) themes.set(theme, Math.max(themes.get(theme) ?? 0, 10 + specificity));
          else if (/^(?::root|html)$/i.test(sel)) rootSpecificity = Math.max(rootSpecificity, specificity);
        }
        if (rootSpecificity || themes.size > 0) {
          blocks.push({
            selectorCount: selectors.length,
            bodyStart: currentBodyStart,
            bodyEnd: i,
            themes,
            rootSpecificity,
          });
        }
        currentBodyStart = -1;
      }
      depth = Math.max(0, depth - 1);
      if (depth === 0) selectorStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === ';' && depth === 0) {
      selectorStart = i + 1;
    }
    i += 1;
  }

  return blocks;
}

/** Scans live custom property declarations inside a CSS block body while skipping comments and strings. */
export function scanBlockCustomProperties(blockBody: string): CssDeclMatch[] {
  const matches: CssDeclMatch[] = [];
  let i = 0;
  const len = blockBody.length;

  const skipTrivia = (): void => {
    while (i < len) {
      const ch = blockBody[i] ?? '';
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === '/' && blockBody[i + 1] === '*') {
        const end = blockBody.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        continue;
      }
      break;
    }
  };

  while (i < len) {
    skipTrivia();
    if (i >= len) break;
    if (blockBody[i] === ';') {
      i += 1;
      continue;
    }
    const propStart = i;
    let colonPos = -1;
    let quote: '"' | "'" | null = null;
    while (i < len) {
      const ch = blockBody[i] ?? '';
      if (quote) {
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '/' && blockBody[i + 1] === '*') {
        const end = blockBody.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === ':' && colonPos < 0) {
        colonPos = i;
        i += 1;
        break;
      }
      if (ch === ';') {
        i += 1;
        break;
      }
      i += 1;
    }
    if (colonPos < 0) continue;

    const rawName = stripCssComments(blockBody.slice(propStart, colonPos)).trim();
    skipTrivia();
    const valStart = i;
    let valEnd = i;
    let parenDepth = 0;
    quote = null;
    while (i < len) {
      const ch = blockBody[i] ?? '';
      if (quote) {
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          valEnd = i;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        valEnd = i;
        continue;
      }
      if (ch === '/' && blockBody[i + 1] === '*') {
        const end = blockBody.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        valEnd = i;
        continue;
      }
      if (ch === '(') {
        parenDepth += 1;
        i += 1;
        valEnd = i;
        continue;
      }
      if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        i += 1;
        valEnd = i;
        continue;
      }
      if (ch === ';' && parenDepth === 0) {
        i += 1;
        break;
      }
      i += 1;
      if (!/\s/.test(ch)) valEnd = i;
    }

    if (rawName.startsWith('--') && valEnd >= valStart) {
      const name = rawName.slice(2);
      const value = stripCssComments(blockBody.slice(valStart, valEnd)).trim();
      if (name && value) {
        matches.push({ name, valueStart: valStart, valueEnd: valEnd, value });
      }
    }
  }

  return matches;
}

export function resolveCssThemeId(blocks: CssRuleBlock[], theme: string): string {
  if (blocks.some((block) => block.themes.has(theme))) return theme;
  const normalized = normalizeTokenSegment(theme);
  return blocks.flatMap((block) => [...block.themes.keys()])
    .find((id) => normalizeTokenSegment(id) === normalized) ?? theme;
}

/** Matching root rules in cascade order, from lowest to highest priority. */
export function rootBlocksForTheme(blocks: CssRuleBlock[], theme: string): CssRuleBlock[] {
  const specificity = (block: CssRuleBlock): number =>
    Math.max(block.rootSpecificity, block.themes.get(theme) ?? 0);
  return blocks.filter((block) => specificity(block) > 0)
    .sort((a, b) => specificity(a) - specificity(b));
}
