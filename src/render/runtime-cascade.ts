import type { observeStylesheets } from './runtime-cssom.js';
import type { cssComponents } from './runtime-css-values.js';

type Specificity = [number, number, number];
interface MatchedStyle {
 style: CSSStyleDeclaration;
 layer: number[];
 specificity: Specificity | null;
 inline?: boolean;
 uncertain?: boolean;
}

/** Read only declarations that can affect this element. Serialized into the preview SDK. */
export function readAuthoredStyles(element: Element, components: typeof cssComponents, {sources, shorthands}: ReturnType<typeof observeStylesheets>, linkedStyles?: Record<string, string>) {
 const matches: MatchedStyle[] = [];
 let opaque = false;
 const compare = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
   // Within a layer, declarations outside its sublayers have the last position.
   const diff = (a[i] ?? Infinity) - (b[i] ?? Infinity);
   if (diff) return diff;
  }
  return 0;
 };
 // A selector list on a rule uses its strongest matching branch. Inside :is,
 // :not and :has even an unmatched ID contributes to the argument list's maximum.
 const specificity = (selector: string, topLevel = true): Specificity | null => {
  const tokens = components(selector);
  let best: Specificity = [0, 0, 0], begin = 0;
  for (let end = 0; end <= tokens.length; end++) {
   if (end !== tokens.length && tokens[end]?.text !== ',') continue;
   const branch = tokens.slice(begin, end);
   begin = end + 1;
   if (topLevel && !element.matches(selector.slice(branch[0]?.start, branch.at(-1)?.end))) continue;
   const weight: Specificity = [0, 0, 0];
   for (let i = 0; i < branch.length; i++) {
    const token = branch[i]?.text ?? '';
    if (token === '.' || token === '#') { weight[token === '#' ? 0 : 1]++; i++; }
    else if (token.startsWith('[')) weight[1]++;
    else if (token === ':') {
     const pseudo = branch[++i]?.text ?? '';
     if (pseudo === ':') { weight[2]++; i++; continue; }
     const fn = pseudo.indexOf('(');
     if (fn < 0) {
      weight[/^(before|after|first-line|first-letter)$/i.test(pseudo) ? 2 : 1]++;
      continue;
     }
     const name = pseudo.slice(0, fn).toLowerCase();
     if (name === 'where') continue;
     let argument = pseudo.slice(fn + 1, -1);
     if (!['is','not','has'].includes(name)) {
      weight[1]++;
      if (name === 'nth-child' || name === 'nth-last-child') {
       const of = components(argument).find(part => part.text.toLowerCase() === 'of');
       if (!of) continue;
       argument = argument.slice(of.end);
      } else if (name !== 'host' && name !== 'host-context') {
       if (name.includes('\\')) return null;
       continue;
      }
     }
     const inner = specificity(argument, false);
     if (!inner) return null;
     weight[0] += inner[0]; weight[1] += inner[1]; weight[2] += inner[2];
    } else if (/^[\w\u0080-\uFFFF-]/.test(token)) weight[2]++;
    else if (!['*','+','>','~'].includes(token)) return null;
   }
   if (compare(weight, best) > 0) best = weight;
  }
  return best;
 };
 const layers = new Map<string, Map<string, number>>();
 let anonymous = 0;
 const register = (parent: number[], name: string) => {
  const path = [...parent];
  for (const part of name.split('.')) {
   const key = path.join('/');
   const children = layers.get(key) ?? new Map<string, number>();
   layers.set(key, children);
   const id = children.get(part) ?? children.size;
   children.set(part, id);
   path.push(id);
  }
  return path;
 };
 const mediaMatches = (media: MediaList) => !media.mediaText || matchMedia(media.mediaText).matches;
 function visitSheet(sheet: CSSStyleSheet | null, layer: number[]) {
  try {
   if (!sheet) { opaque = true; return; }
   if (!sheet.disabled && mediaMatches(sheet.media)) visit(sheet.cssRules, layer);
  } catch { opaque = true; } // A cross-origin sheet can style the element while hiding its rules.
 }
 function visit(rules: CSSRuleList, layer: number[], uncertain = false) {
  for (const rule of rules) {
   if (rule instanceof CSSStyleRule) {
    if (uncertain || element.matches(rule.selectorText)) {
     matches.push({ style: rule.style, layer, specificity: uncertain ? null : specificity(rule.selectorText), uncertain });
    }
    // Nested selectors are relative to their parent. Never treat them as standalone selectors.
    if (rule.cssRules.length) visit(rule.cssRules, layer, true);
   } else if (rule instanceof CSSMediaRule) {
    if (mediaMatches(rule.media)) visit(rule.cssRules, layer, uncertain);
   } else if (rule instanceof CSSSupportsRule) {
    if (CSS.supports(rule.conditionText)) visit(rule.cssRules, layer, uncertain);
   } else if (rule instanceof CSSLayerStatementRule) {
    for (const name of rule.nameList) register(layer, name);
   } else if (rule instanceof CSSLayerBlockRule) {
    visit(rule.cssRules, register(layer, rule.name || '@' + anonymous++), uncertain);
   } else if (rule instanceof CSSImportRule) {
    if (mediaMatches(rule.media) && (!rule.supportsText || CSS.supports(rule.supportsText))) {
     visitSheet(rule.styleSheet, rule.layerName === null ? layer : register(layer, rule.layerName || '@' + anonymous++));
    }
   } else if (rule instanceof CSSGroupingRule) {
    // The scope or container condition is unknown. Its declarations may compete.
    visit(rule.cssRules, layer, true);
   } else if ('style' in rule && rule.constructor.name === 'CSSNestedDeclarations') {
    matches.push({ style: rule.style as CSSStyleDeclaration, layer, specificity: null, uncertain: true });
   }
  }
 }
 try {
  for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) visitSheet(sheet, []);
 } catch { opaque = true; }
 if (element instanceof HTMLElement || element instanceof SVGElement || element instanceof MathMLElement) {
  matches.push({ style: element.style, layer: [], specificity: [0, 0, 0], inline: true });
 }

 // Chromium serializes surviving longhands of a partly overwritten var()
 // shorthand as empty strings. When the declaration source is available, let
 // its parser read a copy with the explicit longhand overrides suppressed.
 let inert: Document | undefined;
 const copies = new Map<CSSRule | CSSStyleSheet, Map<string, CSSStyleSheet | null>>();
 function withoutOverrides(source: string, overrides: string[]): string {
  const parts = components(source);
  let result = '', offset = 0;
  for (const [i, part] of parts.entries()) {
   let replacement: string;
   if (part.text.startsWith('{')) replacement = '{' + withoutOverrides(part.text.slice(1,-1), overrides) + '}';
   else if (overrides.includes(part.text.toLowerCase()) && parts[i + 1]?.text === ':' &&
    (!i || parts[i - 1]?.text === ';' || parts[i - 1]?.text.startsWith('{'))) replacement = '--ignored-' + part.text;
   else continue;
   result += source.slice(offset, part.start) + replacement;
   offset = part.end;
  }
  return result + source.slice(offset);
 }
 function recover(style: CSSStyleDeclaration, shorthand: string) {
  inert ??= document.implementation.createHTMLDocument('');
  const parser = inert.createElement('span').style;
  parser.setProperty(shorthand, 'initial');
  const overrides = Array.from(parser);
  const rule = style.parentRule;
  function fromBlock(source: string | null | undefined) {
   if (!source) return '';
   parser.cssText = source;
   // Replay the visible longhands over a snapshot taken before an override.
   if (parser.cssText !== style.cssText) {
    for (const key of overrides) {
     const raw = style.getPropertyValue(key);
     if (raw) parser.setProperty(key, raw, style.getPropertyPriority(key));
    }
   }
   if (parser.cssText !== style.cssText) return '';
   parser.cssText = withoutOverrides(source, overrides);
   return parser.getPropertyValue(shorthand);
  }
  // The current inline attribute can replace previous CSSOM assignments.
  // Otherwise use the last accepted shorthand before the older block source.
  const raw = (!rule && fromBlock(element.getAttributeNS(null, 'style'))) ||
   shorthands.get(style)?.get(shorthand) || fromBlock(sources.get(style));
  if (raw) return raw;
  const sheet = rule?.parentStyleSheet;
  if (!sheet || !rule) return '';
  const path: number[] = [];
  let owner: CSSRule | CSSStyleSheet = sheet;
  let current: CSSRule | null = rule;
  while (current) {
   if (sources.has(current)) { owner = current; path.unshift(0); break; }
   const parent: CSSRule | null = current.parentRule;
   const siblings = parent instanceof CSSGroupingRule ? parent.cssRules : sheet.cssRules;
   path.unshift(Array.prototype.indexOf.call(siblings, current));
   current = parent;
  }
  const url = sheet.href && new URL(sheet.href);
  const linked = url && url.origin === location.origin && linkedStyles?.[decodeURIComponent(url.pathname)];
  const source = sources.get(owner) ?? (sheet.ownerNode instanceof HTMLStyleElement ? sheet.ownerNode.textContent : linked);
  if (!source) return '';
  const cache = copies.get(owner) ?? new Map<string, CSSStyleSheet | null>();
  copies.set(owner, cache);
  const parserDocument = inert;
  const ruleAt = (key: string): CSSRule | undefined => {
   if (!cache.has(key)) {
    const copy = parserDocument.createElement('style');
    copy.textContent = key ? withoutOverrides(source, overrides) : source;
    parserDocument.head.append(copy); cache.set(key, copy.sheet);
   }
   let rules = cache.get(key)?.cssRules;
   let found: CSSRule | undefined;
   for (const index of path) {
    found = rules?.[index];
    rules = found instanceof CSSGroupingRule ? found.cssRules : undefined;
   }
   return found;
  };
  if (ruleAt('')?.cssText !== rule.cssText) return '';
  const copy = ruleAt(shorthand);
  return copy instanceof CSSStyleRule ? copy.style.getPropertyValue(shorthand) : '';
 }
 const declarations = matches.map(rule => ({ rule, names: Array.from(rule.style), recovered:new Map<string,string>() }));
 return (property: string, shorthand: string | undefined) => {
  type Value = { name:string; raw:string };
  type Candidate = { rule: MatchedStyle; important: boolean; value: Value | null };
  const candidates: Candidate[] = [];
  for (const { rule, names, recovered } of declarations) {
   const logical = shorthand === 'padding' || shorthand === 'margin'
    ? names.filter(key => key.startsWith(shorthand + '-block') || key.startsWith(shorthand + '-inline'))
    : shorthand === 'border-radius' ? names.filter(key => /^border-(start|end)-.+-radius$/.test(key)) : [];
   const competing = [...logical, ...(names.includes('all') ? ['all'] : [])];
   if (!competing.length && !names.includes(property)) continue;
   const important = [property, ...competing].some(key => rule.style.getPropertyPriority(key) === 'important');
   const ambiguous = competing.some(key => (rule.style.getPropertyPriority(key) === 'important') === important);
   let name = property, raw = rule.style.getPropertyValue(property);
   if (!raw && shorthand && !ambiguous && !rule.uncertain) {
    name = shorthand;
    raw = rule.style.getPropertyValue(name);
    if (!raw) {
     if (!recovered.has(name)) recovered.set(name, recover(rule.style, name));
     raw = recovered.get(name) ?? '';
    }
   }
   candidates.push({ rule, important, value: raw && !ambiguous && !rule.uncertain ? {name,raw} : null });
  }
  const important = candidates.some(candidate => candidate.important);
  let contenders = candidates.filter(candidate => candidate.important === important);
  const inline = contenders.find(candidate => candidate.rule.inline);
  if (opaque && !(inline && important)) return null;
  if (inline) return inline.value;
  if (!contenders.length) return null;
  const byLayer = (a: Candidate, b: Candidate) => compare(a.rule.layer, b.rule.layer) * (important ? -1 : 1);
  const top = contenders.reduce((a, b) => byLayer(a, b) > 0 ? a : b);
  contenders = contenders.filter(candidate => byLayer(candidate, top) === 0);
  // Source order breaks specificity ties. If a matched selector's specificity is
  // unknown, either it or the best known contender could win.
  let best: Candidate | undefined;
  const possible: Candidate[] = [];
  for (const candidate of contenders) {
   const weight = candidate.rule.specificity;
   if (!weight || candidate.rule.uncertain) possible.push(candidate);
   else if (!best?.rule.specificity || compare(weight, best.rule.specificity) >= 0) best = candidate;
  }
  if (best) possible.push(best);
  const first = possible[0]?.value;
  return first && possible.every(({value}) => value?.name === first.name && value.raw === first.raw) ? first : null;
 };
}
