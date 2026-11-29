import { DesignError } from '../contracts/common.js';
import {
  formatCssFontFamilyStack,
  parseCssFontFamilyStack,
  type DesignSystemTokenPatch,
} from '../contracts/design-system-tokens.js';
import {
  normalizeTokenSegment,
  parseRootThemeBlocks,
  resolveCssThemeId,
  resolveFoundationKey,
  rootBlocksForTheme,
  scanBlockCustomProperties,
  type CssDeclMatch,
  type CssRuleBlock,
} from '../system/css-token-blocks.js';
import { isRecord, tokenCssValue } from '../system/token-values.js';

export { formatCssFontFamilyStack, parseCssFontFamilyStack };

function ensureObjectGroup(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = Object.hasOwn(parent, key) ? parent[key] : undefined;
  if (isRecord(existing) && !Object.hasOwn(existing, '$value')) {
    return existing;
  }
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

export function dtcgColor(rawHex: string): Record<string, unknown> {
  const normalized = rawHex.trim().toUpperCase();
  const match = /^#([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})?$/.exec(normalized);
  if (!match) {
    throw new DesignError('invalid_input', `Invalid hex color: ${rawHex}`);
  }
  const components = [match[1], match[2], match[3]].map((part) => parseInt(part ?? '00', 16) / 255);
  const alpha = match[4] !== undefined ? parseInt(match[4], 16) / 255 : 1;
  return {
    $type: 'color',
    $value: { colorSpace: 'srgb', components, alpha },
  };
}

export type FoundationPatch = Exclude<DesignSystemTokenPatch, { kind: 'semanticRole' | 'renameToken' | 'deleteToken' }>;

const dimension = (value: number) => ({ value, unit: 'px' });
function shadowValue(patch: Extract<FoundationPatch, { kind: 'shadow' }>) {
  return patch.value.map(layer => ({ offsetX: dimension(layer.x), offsetY: dimension(layer.y), blur: dimension(layer.blur),
    spread: dimension(layer.spread), color: dtcgColor(layer.color).$value, ...(layer.inset ? { inset: true } : {}) }));
}

export function applyPatchToFoundation(
  foundation: Record<string, unknown>,
  patch: FoundationPatch,
): void {
  switch (patch.kind) {
    case 'color': {
      const colors = ensureObjectGroup(foundation, 'color');
      const themeGroup = ensureObjectGroup(colors, resolveFoundationKey(colors, patch.theme));
      const key = resolveFoundationKey(themeGroup, patch.name);
      themeGroup[key] = dtcgColor(patch.value);
      return;
    }
    case 'fontFamily': {
      const fonts = ensureObjectGroup(foundation, 'font');
      const shortName = patch.name.replace(/^font-/, '');
      const key = resolveFoundationKey(fonts, shortName);
      fonts[key] = { $type: 'fontFamily', $value: parseCssFontFamilyStack(patch.value) };
      return;
    }
    case 'spacing': {
      const spacing = ensureObjectGroup(foundation, 'spacing');
      const key = resolveFoundationKey(spacing, patch.name, 'space-');
      spacing[key] = { $type: 'dimension', $value: { value: patch.value, unit: 'px' } };
      return;
    }
    case 'radius': {
      const radius = ensureObjectGroup(foundation, 'radius');
      const key = resolveFoundationKey(radius, patch.name, 'radius-');
      radius[key] = { $type: 'dimension', $value: { value: patch.value, unit: 'px' } };
      return;
    }
    case 'fontSize': {
      const fontSize = ensureObjectGroup(foundation, 'fontSize');
      const key = resolveFoundationKey(fontSize, patch.name, 'font-size-');
      fontSize[key] = { $type: 'dimension', $value: { value: patch.value, unit: 'px' } };
      return;
    }
    case 'fontWeight': {
      const fontWeight = ensureObjectGroup(foundation, 'fontWeight');
      const key = resolveFoundationKey(fontWeight, patch.name, 'font-weight-');
      fontWeight[key] = { $type: 'fontWeight', $value: patch.value };
      return;
    }
    case 'lineHeight': {
      const lineHeight = ensureObjectGroup(foundation, 'lineHeight');
      const key = resolveFoundationKey(lineHeight, patch.name, 'line-height-');
      lineHeight[key] = { $type: 'number', $value: patch.value };
      return;
    }
    case 'shadow': {
      const group = ensureObjectGroup(foundation, 'shadow');
      const existing = resolveFoundationKey(group, patch.name, 'shadow-');
      const key = Object.hasOwn(group, existing) ? existing : patch.name.replace(/^shadow-/, '');
      group[key] = { $type: 'shadow', $value: shadowValue(patch) };
      return;
    }
    case 'letterSpacing':
    case 'borderWidth':
    case 'opacity':
    case 'zIndex': {
      const group = ensureObjectGroup(foundation, patch.kind);
      const isDimension = patch.kind === 'letterSpacing' || patch.kind === 'borderWidth';
      group[resolveFoundationKey(group, patch.name)] = {
        $type: isDimension ? 'dimension' : 'number', $value: isDimension ? dimension(patch.value) : patch.value,
      };
      return;
    }
    case 'transition': {
      const motion = ensureObjectGroup(foundation, 'motion');
      const key = resolveFoundationKey(motion, patch.name, 'motion-');
      const entry = ensureObjectGroup(motion, key);
      entry.duration = { $type: 'duration', $value: { value: patch.value, unit: 'ms' } };
      return;
    }
  }
}

function upsertNamedToken(
  doc: Record<string, unknown>,
  sectionKey: string,
  tokenName: string,
  mutate: (current: unknown) => unknown,
): void {
  const section = isRecord(doc[sectionKey]) ? doc[sectionKey] : (doc[sectionKey] = { tokens: [] });
  const list = Array.isArray(section.tokens) ? section.tokens : (section.tokens = []);
  const existing = list.find((item): item is Record<string, unknown> =>
    isRecord(item) && typeof item.name === 'string' && normalizeTokenSegment(item.name) === tokenName);
  if (existing) {
    existing.value = mutate(existing.value);
  } else {
    list.push({ name: tokenName, value: mutate(undefined) });
  }
}

export function applyPatchToTokensJson(
  doc: Record<string, unknown>,
  patch: FoundationPatch,
): void {
  switch (patch.kind) {
    case 'color': {
      const upper = patch.value.toUpperCase();
      upsertNamedToken(doc, 'color', patch.name, (prev) => {
        if (isRecord(prev)) return { ...prev, [resolveFoundationKey(prev, patch.theme)]: upper };
        const fallback = typeof prev === 'string' ? { light: prev, dark: prev } : {};
        return { ...fallback, [patch.theme]: upper };
      });
      return;
    }
    case 'fontFamily': {
      const typeSection = isRecord(doc.type) ? doc.type : (doc.type = {});
      const families = isRecord(typeSection.families) ? typeSection.families : (typeSection.families = {});
      families[patch.name.replace(/^font-/, '')] = formatCssFontFamilyStack(
        parseCssFontFamilyStack(patch.value),
      );
      return;
    }
    case 'spacing':
    case 'radius':
    case 'letterSpacing':
    case 'borderWidth':
    case 'fontSize': {
      const formatted = patch.kind === 'spacing' && patch.value === 0 ? '0' : `${patch.value}px`;
      upsertNamedToken(doc, patch.kind, patch.name, () => formatted);
      return;
    }
    case 'shadow': {
      upsertNamedToken(doc, 'shadow', patch.name, () => tokenCssValue('shadow', shadowValue(patch)));
      return;
    }
    case 'opacity':
    case 'zIndex':
    case 'fontWeight':
    case 'lineHeight': {
      upsertNamedToken(doc, patch.kind, patch.name, () => String(patch.value));
      return;
    }
    case 'transition': {
      upsertNamedToken(doc, 'transition', patch.name, (prev) => {
        if (typeof prev === 'string' && /^\d+(?:\.\d+)?ms/.test(prev)) {
          return prev.replace(/^\d+(?:\.\d+)?ms/, `${patch.value}ms`);
        }
        return `${patch.value}ms`;
      });
      return;
    }
  }
}

function findColorDeclaration(
  cssText: string,
  blocks: CssRuleBlock[],
  name: string,
): { block: CssRuleBlock; declaration: CssDeclMatch } | undefined {
  for (const block of blocks.toReversed()) {
    const declaration = scanBlockCustomProperties(cssText.slice(block.bodyStart, block.bodyEnd))
      .findLast((decl) => normalizeTokenSegment(decl.name) === name);
    if (declaration) return { block, declaration };
  }
  return undefined;
}

export function applyPatchToTokensCss(cssText: string, patch: FoundationPatch): string {
  const blocks = parseRootThemeBlocks(cssText);
  if (patch.kind === 'color') {
    const theme = resolveCssThemeId(blocks, patch.theme);
    const target = findColorDeclaration(cssText, rootBlocksForTheme(blocks, theme), patch.name);
    if (!target) return `${cssText.trimEnd()}\n\n:root[data-theme="${theme}"] {\n  --${patch.name}: ${patch.value.toUpperCase()};\n}\n`;
    const { block, declaration } = target;
    const value = patch.value.toUpperCase();
    if (block.selectorCount !== 1 || !block.themes.has(theme)) {
      return `${cssText.trimEnd()}\n\n:root[data-theme="${theme}"] {\n  --${declaration.name}: ${value};\n}\n`;
    }
    return cssText.slice(0, block.bodyStart + declaration.valueStart)
      + value + cssText.slice(block.bodyStart + declaration.valueEnd);
  }
  const formattedFontStack =
    patch.kind === 'fontFamily'
      ? formatCssFontFamilyStack(parseCssFontFamilyStack(patch.value))
      : undefined;

  const computeValue = (previous: string): string => {
    switch (patch.kind) {
      case 'fontFamily':
        return formattedFontStack ?? '';
      case 'spacing':
        return patch.value === 0 ? '0' : `${patch.value}px`;
      case 'radius':
      case 'letterSpacing':
      case 'borderWidth':
      case 'fontSize':
        return `${patch.value}px`;
      case 'shadow':
        return tokenCssValue('shadow', shadowValue(patch));
      case 'opacity':
      case 'zIndex':
      case 'fontWeight':
      case 'lineHeight':
        return String(patch.value);
      case 'transition':
        return /^\d+(?:\.\d+)?ms/.test(previous)
          ? previous.replace(/^\d+(?:\.\d+)?ms/, `${patch.value}ms`)
          : `${patch.value}ms`;
    }
  };

  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  for (const block of blocks) {
    const body = cssText.slice(block.bodyStart, block.bodyEnd);
    for (const decl of scanBlockCustomProperties(body)) {
      if (normalizeTokenSegment(decl.name) !== patch.name) continue;
      edits.push({
        start: block.bodyStart + decl.valueStart,
        end: block.bodyStart + decl.valueEnd,
        replacement: computeValue(decl.value),
      });
    }
  }

  if (edits.length === 0) return `${cssText.trimEnd()}\n\n:root {\n  --${patch.name}: ${computeValue('')};\n}\n`;
  edits.sort((a, b) => b.start - a.start);
  let output = cssText;
  for (const edit of edits) {
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  return output;
}
