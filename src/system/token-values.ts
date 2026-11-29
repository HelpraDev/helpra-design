import type { TokenType, TokenValue } from './token-values.types.js';

export { TOKEN_TYPES } from './token-values.constants.js';
export type { TokenType, TokenValue } from './token-values.types.js';

const FONT_WEIGHTS: Readonly<Record<string, number>> = {
  thin: 100, hairline: 100, 'extra-light': 200, 'ultra-light': 200, light: 300,
  normal: 400, regular: 400, book: 400, medium: 500, 'semi-bold': 600, 'demi-bold': 600,
  bold: 700, 'extra-bold': 800, 'ultra-bold': 800, black: 900, heavy: 900, 'extra-black': 950, 'ultra-black': 950,
};
const GENERIC_FONT_FAMILIES = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const range = (value: unknown, min: number, max: number): value is number => finite(value) && value >= min && value <= max;
const keysWithin = (value: Record<string, unknown>, keys: string[]): boolean => Object.keys(value).every(key => keys.includes(key));

/** The profile validates complete literal values; property references are intentionally unsupported. */
export function validTokenValue(type: TokenType, value: unknown): value is TokenValue {
  switch (type) {
    case 'number': return finite(value);
    case 'fontFamily': return typeof value === 'string' && value.trim().length > 0
      || Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item.trim().length > 0);
    case 'fontWeight': return range(value, 1, 1000) || typeof value === 'string' && Object.hasOwn(FONT_WEIGHTS, value);
    case 'dimension': return isRecord(value) && keysWithin(value, ['value', 'unit']) && finite(value.value) && ['px', 'rem'].includes(String(value.unit));
    case 'duration': return isRecord(value) && keysWithin(value, ['value', 'unit']) && finite(value.value) && value.value >= 0 && ['ms', 's'].includes(String(value.unit));
    case 'cubicBezier': return Array.isArray(value) && value.length === 4 && value.every(finite) && range(value[0], 0, 1) && range(value[2], 0, 1);
    case 'shadow': return Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every(layer =>
      isRecord(layer) && keysWithin(layer, ['offsetX', 'offsetY', 'blur', 'spread', 'color', 'inset'])
      && ['offsetX', 'offsetY', 'blur', 'spread'].every(key => validTokenValue('dimension', layer[key]))
      && isRecord(layer.blur) && (Number(layer.blur.value) >= 0) && validTokenValue('color', layer.color)
      && (layer.inset === undefined || typeof layer.inset === 'boolean'));
    case 'color': return isRecord(value) && keysWithin(value, ['colorSpace', 'components', 'alpha', 'hex'])
      && value.colorSpace === 'srgb' && Array.isArray(value.components) && value.components.length === 3
      && value.components.every(item => range(item, 0, 1)) && (value.alpha === undefined || range(value.alpha, 0, 1))
      && (value.hex === undefined || typeof value.hex === 'string' && /^#[0-9a-f]{6}$/i.test(value.hex));
  }
}

export function tokenCssName(path: string): string {
  return `--hd-${path.replace(/[._]/g, '-').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}`;
}

export function tokenCssValue(type: TokenType, value: TokenValue): string {
  if (type === 'fontFamily') return (Array.isArray(value) ? value : [value]).map(item => typeof item === 'string' && GENERIC_FONT_FAMILIES.has(item.toLowerCase()) ? item.toLowerCase() : JSON.stringify(item)).join(', ');
  if (type === 'fontWeight' && typeof value === 'string') return String(FONT_WEIGHTS[value]);
  if (type === 'shadow' && Array.isArray(value)) return value.flatMap(layer => {
    if (!isRecord(layer)) return [];
    const dim = (key: string) => `${String((layer[key] as Record<string, unknown>).value)}${String((layer[key] as Record<string, unknown>).unit)}`;
    const color = layer.color;
    return isRecord(color) ? [`${layer.inset ? 'inset ' : ''}${dim('offsetX')} ${dim('offsetY')} ${dim('blur')} ${dim('spread')} ${tokenCssValue('color', color)}`] : [];
  }).join(', ');
  if (type === 'cubicBezier' && Array.isArray(value)) return `cubic-bezier(${value.join(', ')})`;
  if (isRecord(value)) {
    if (type === 'color' && Array.isArray(value.components)) return `color(srgb ${value.components.join(' ')} / ${value.alpha ?? 1})`;
    return `${String(value.value)}${String(value.unit)}`;
  }
  return String(value);
}
