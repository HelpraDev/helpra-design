import postcss, { CssSyntaxError, type Node, type Declaration } from 'postcss';
import { chooseConstant, type ConstantChoice, type Theme } from './screen-tokenize-canonical.mjs';
import { styleContext, styleTheme, visualProperty, type VisualProperty } from './screen-tokenize-roles.mjs';
import { cssValues, isColor, isNumber, layers, shadowKey, type CssValue } from './screen-tokenize-values.mjs';

export interface Edit extends SourceRange, ConstantChoice { raw: string }
export interface SourceRange { start: number; end: number }
type ProjectRange = (start: number, end: number) => (SourceRange & { raw: string }) | undefined;
interface InlineStyle { selector: string; theme?: Theme; map?: ProjectRange }
export type SyntaxDiagnostic = (message: string) => void;

const arithmetic = new Set(['calc', 'clamp', 'min', 'max']);
const globalValues = new Set(['inherit', 'initial', 'revert', 'revert-layer', 'unset']);
const fontSystemValues = new Set(['caption', 'icon', 'menu', 'message-box', 'small-caption', 'status-bar']);
const fontPrefixes = /^(?:normal|italic|oblique|small-caps|bold|bolder|lighter|(?:ultra-|extra-|semi-)?(?:condensed|expanded)|\d+)$/iu;
const fontWeights = /^(?:bold|bolder|lighter|\d+)$/iu;
const fontSizes = /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger)$/iu;
const numericUnit = /^(?:[+-]?(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?)(?:px|em|rem|ex|ch|ic|cap|lh|rlh|vw|vh|vb|vi|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|cm|mm|in|pc|pt|q|%)$/iu;

function validNumeric(value: string, category: VisualProperty['category']): boolean {
  if (category === 'font-weight') return fontWeights.test(value);
  return numericUnit.test(value) || (isNumber(value) && (Number(value) === 0 || category === 'line-height')) ||
    (category === 'font-size' && fontSizes.test(value));
}

function cssTheme(node: Node | undefined): Theme | undefined {
  for (let parent = node; parent; parent = parent.parent) {
    const context = 'selector' in parent && typeof parent.selector === 'string' ? parent.selector :
      'name' in parent && parent.name === 'media' && 'params' in parent && typeof parent.params === 'string' ? parent.params : '';
    const theme = styleTheme(context);
    if (theme !== undefined) return theme;
    if (/data-(?:theme|color-scheme)\s*=|prefers-color-scheme\s*:/iu.test(context)) return undefined;
  }
}

function valueSource(css: string, decl: Declaration): { text: string; start: number } {
  const offset = decl.source?.start?.offset;
  if (offset === undefined) throw new Error('Expected a PostCSS declaration source offset');
  const start = offset + decl.prop.length + (decl.raws.between ?? ':').length;
  const text = (decl.raws.value?.raw ?? decl.value).trimEnd();
  if (css.slice(start, start + text.length) !== text) throw new Error('PostCSS declaration source slice differs from the original');
  return { text, start };
}

type ReplaceValue = (first: CssValue, last: CssValue, rule: VisualProperty) => void;

function pickValues(values: CssValue[], rule: VisualProperty, replace: ReplaceValue): void {
  for (const value of values) {
    const name = value.name;
    if (name === 'var' || name === 'env') {
      // Keep the live custom property and tokenize only its literal fallback.
      const fallback = value.args?.findIndex(part => part.text === ',') ?? -1;
      if (fallback >= 0 && value.args) declarationValues(value.args.slice(fallback + 1), rule, replace);
    } else if (name === 'light-dark' && rule.category === 'color' && value.args) {
      const [light, dark] = layers(value.args);
      if (light && dark) {
        pickValues(light, { ...rule, theme: 'light' }, replace);
        pickValues(dark, { ...rule, theme: 'dark' }, replace);
      }
    } else if (rule.category === 'color' && isColor(value) && !/\b(?:var|env|attr)\(/iu.test(value.text)) {
      replace(value, value, rule);
    } else if (value.args && (rule.category === 'color'
      ? name === 'color-mix' || Boolean(name?.endsWith('gradient'))
      : name !== undefined && arithmetic.has(name))) {
      pickValues(value.args, rule, replace);
    } else if (!value.args && rule.category !== 'color' && validNumeric(value.text, rule.category)) {
      replace(value, value, rule);
    }
  }
}

function declarationValues(values: CssValue[], rule: VisualProperty, replace: ReplaceValue): void {
  if (rule.category === 'box-shadow' || rule.category === 'text-shadow') {
    const isText = rule.category === 'text-shadow';
    const groups = shadowKey(values, isText) ? [values] : layers(values);
    for (const group of groups) {
      const first = group[0], last = group.at(-1);
      if (first && last && shadowKey(group, isText)) replace(first, last, rule);
      else if (group.length === 1 && first?.name === 'var') pickValues(group, rule, replace);
    }
  } else if (rule.category === 'font-family') {
    const first = values[0], last = values.at(-1);
    if (first && last && values.every(value => !value.args)) replace(first, last, rule);
    else if (first?.name === 'var' && values.length === 1) pickValues(values, rule, replace);
  } else pickValues(values, rule, replace);
}

function fontShorthand(values: CssValue[], context: ReturnType<typeof styleContext>, replace: ReplaceValue): void {
  const size = values.findIndex(value => !isNumber(value.text) && validNumeric(value.text, 'font-size'));
  if (size < 0 || !values.slice(0, size).every(value => fontPrefixes.test(value.text) || /^-?[\d.]+deg$/iu.test(value.text))) return;
  const weight = values.slice(0, size).find(value => fontWeights.test(value.text));
  const hasLine = values[size + 1]?.text === '/';
  const family = values.slice(size + (hasLine ? 3 : 1));
  if (!family.length) return;
  for (const [prop, parts] of [
    ['font-size', values.slice(size, size + 1)], ['font-weight', weight ? [weight] : []],
    ['line-height', hasLine ? values.slice(size + 2, size + 3) : []], ['font-family', family],
  ] as const) {
    const rule = visualProperty(prop, context);
    if (rule) declarationValues(parts, rule, replace);
  }
}

function declarationEdits(css: string, decl: Declaration, context: ReturnType<typeof styleContext>, project: ProjectRange): Edit[] {
  const prop = decl.prop.startsWith('--') ? decl.prop : decl.prop.toLowerCase();
  const shorthand = prop === 'font';
  const rule = visualProperty(prop, context);
  if (!rule && !shorthand) return [];
  const { start, text } = valueSource(css, decl);
  if (!text || globalValues.has(text.toLowerCase()) || (shorthand && fontSystemValues.has(text.toLowerCase()))) return [];
  const result: Edit[] = [];
  const replace: ReplaceValue = (first, last, property) => {
    const value = text.slice(first.start, last.end);
    // Leave comments and their positions visible in the authored CSS.
    if (value.includes('/*')) return;
    const range = project(start + first.start, start + last.end);
    if (!range) return;
    const { raw } = range;
    result.push({ ...range, ...chooseConstant(property.category, value, raw, property.role, property.names, property.theme, property.unique) });
  };
  const values = cssValues(text);
  if (shorthand) fontShorthand(values, context, replace);
  else if (rule) declarationValues(values, rule, replace);
  return result;
}

export function cssEdits(source: string, report: SyntaxDiagnostic, inline?: InlineStyle): Edit[] {
  const bom = source.startsWith('\uFEFF') ? 1 : 0;
  const wrap = inline ? 2 : 0;
  const text = source.slice(bom);
  const css = inline ? `x{${text}}` : text;
  let root;
  try {
    root = postcss.parse(css);
  } catch (error) {
    if (!(error instanceof CssSyntaxError)) throw error;
    report(`CSS syntax: ${error.reason}`);
    return [];
  }
  const edits: Edit[] = [];
  root.walkDecls(decl => {
    const parent = decl.parent;
    if (inline ? parent !== root.first : !parent || parent.type === 'root') return;
    if (parent?.type === 'atrule' && parent.name.toLowerCase() === 'font-face') return;
    const selector = inline?.selector ?? (parent?.type === 'rule' ? parent.selector : '');
    const theme = inline ? inline.theme : cssTheme(parent);
    const context = styleContext(selector, theme);
    edits.push(...declarationEdits(css, decl, context, (start, end) => {
      const left = start - wrap + bom, right = end - wrap + bom;
      if (left < 0 || right > source.length) return;
      return inline?.map ? inline.map(left, right) : { start: left, end: right, raw: source.slice(left, right) };
    }));
  });
  return edits;
}
