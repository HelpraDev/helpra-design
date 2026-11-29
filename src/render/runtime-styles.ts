import type { ComputedNodeStyles, TokenBinding } from '../contracts/render.js';
import type { cssComponents } from './runtime-css-values.js';
import type { createLengthProbe } from './runtime-lengths.js';
import type { readAuthoredStyles } from './runtime-cascade.js';

/** All live CSSOM reads are for the requested handle, including inherited custom properties. */
export function inspectNodeStyles(element: Element, properties: (keyof ComputedNodeStyles)[], tokenPaths: Record<string, string> | undefined,
 readAuthored: (target: Element) => ReturnType<typeof readAuthoredStyles>, components: typeof cssComponents, lengthProbe: ReturnType<typeof createLengthProbe>,
 computedOnly = false): ComputedNodeStyles | null {
 try {
  const computed = getComputedStyle(element);
  const cssName = (key: keyof ComputedNodeStyles) => key.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
  if (computedOnly) {
   const result: Partial<ComputedNodeStyles> = {};
   for (const key of properties) {
    const computedValue = computed.getPropertyValue(cssName(key));
    if (computedValue.length > 4096) return null;
    result[key] = { computedValue, bindings: [], isHardcoded: null };
   }
   return result as ComputedNodeStyles;
  }
  const tokens = new Map(Array.from(computed)
   .filter(name => name.startsWith('--') && name !== lengthProbe.name).map(name => [name, computed.getPropertyValue(name).trim()]));
  const declaration = readAuthored(element);
  const animated = element.getAnimations().length > 0;
  // A detached declaration invokes only the CSS parser. It never enters the cascade.
  const parser = document.createElement('span').style;
  const parse = (property: string, value: string, longhand = property) => {
   parser.removeProperty(property);
   parser.setProperty(property, value);
   return parser.getPropertyValue(longhand);
  };
  let canvas: OffscreenCanvasRenderingContext2D | null | undefined;
  const colorKey = (color: string) => {
   // The token compiler emits color(srgb ...), whereas a document literal may
   // serialize as rgb(...) or a named color. Compare absolute colors in sRGB.
   // System colors and contextual functions depend on the element's environment.
   if (!/^(?:[a-z]+|(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\([^()]*\))$/i.test(color) ||
    /^(?:accentcolor|active|appworkspace|background|button|canvas|caption|field|graytext|highlight|inactive|info|linktext|mark|menu|scrollbar|selecteditem|threed|visitedtext|window|currentcolor|inherit|initial|unset|revert)|\bfrom\b/i.test(color)) return color;
   if (canvas === undefined) canvas = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('2d');
   if (!canvas) return color;
   canvas.fillStyle = '#000'; // Invalid/unsupported assignments retain the previous value.
   canvas.fillStyle = 'color(from ' + color + ' srgb r g b)';
   return canvas.fillStyle.startsWith('color(srgb ') ? canvas.fillStyle : color;
  };
  const typed = element.computedStyleMap();
  const resolveLengths = lengthProbe.forElement(element, components);
  const normalize = (property: string, value: string) => {
   let css = parse(property, value);
   const absolute = resolveLengths(property, css);
   if (absolute !== css) css = parse(property, absolute);
   if (property === 'font-weight' && /^(normal|bold)$/.test(css)) return css === 'bold' ? '700' : '400';
   if (property === 'color' || property === 'background-color') return colorKey(css);
   if (property !== 'box-shadow' || !css || css === 'none') return css;
   // CSSOM resolved shadows include currentColor and all four lengths. The parser
   // canonicalizes colors and offsets but preserves omitted blur/spread lengths.
   return css.split(/,\s*(?![^()]*\))/).map(shadow => {
    const parts: string[] = shadow.match(/(?:[^\s(]+\([^)]*\)|[^\s]+)/g) ?? [];
    const lengths = parts.filter(part => /^[-+.\d]/.test(part));
    const colors = parts.filter(part => part !== 'inset' && !/^[-+.\d]/.test(part));
    if (lengths.length < 2 || lengths.length > 4 || colors.length > 1 || !lengths.every(length => /^[-+.\d]+px$/.test(length))) return shadow;
    while (lengths.length < 4) lengths.push('0px');
    const color = colors[0];
    return [colorKey(color && color !== 'currentcolor' ? color : computed.color), ...lengths, ...(parts.includes('inset') ? ['inset'] : [])].join(' ');
   }).join(', ');
  };
  const comparable = new Map<string, Set<string>>();
  const agrees = (name: string, value: string) => {
   let actual = comparable.get(name);
   if (!actual) {
    actual = new Set([normalize(name, computed.getPropertyValue(name))]);
    // Typed OM retains computed values such as unitless line-height and grid
    // tracks, where getComputedStyle exposes the used pixel value instead.
    const layoutValue = /^(line-height|grid-template-(columns|rows)|(?:margin|padding)(?:-(?:top|right|bottom|left))?)$/.test(name);
    const typedValue = layoutValue && typed.get(name);
    if (typedValue) actual.add(normalize(name, typedValue.toString()));
    actual.delete(''); comparable.set(name, actual);
   }
   return actual.has(normalize(name, value));
  };
  const groups: Record<string,string[]> = {
   padding:['padding-top','padding-right','padding-bottom','padding-left'],
   margin:['margin-top','margin-right','margin-bottom','margin-left'],
   'border-radius':['border-top-left-radius','border-top-right-radius','border-bottom-right-radius','border-bottom-left-radius'],
   gap:['row-gap','column-gap'],
   font:['font-family','font-size','font-weight','line-height'],
   background:['background-color'],
  };
  type Span = {start:number; end:number; ref:string};
  const substitute = (raw: string) => {
   if (typeof CSSStyleValue === 'undefined' || typeof CSSUnparsedValue === 'undefined') return null;
   const parts = CSSStyleValue.parse('--inspection', raw);
   if (!(parts instanceof CSSUnparsedValue)) return null;
   let value = '';
   const spans: Span[] = [];
   const append = (parts: CSSUnparsedValue): boolean => {
    for (const part of parts) {
     if (typeof part === 'string') { value += part; continue; }
     // CSS substitutions splice token streams. A comment maintains their
     // boundaries without adding a whitespace token (e.g. inside calc()).
     value += '/**/';
     const active = tokens.get(part.variable);
     if (active !== undefined) {
      if (!active) return false;
      spans.push({start:value.length, end:value.length + active.length, ref:part.variable});
      value += active;
     } else if (!part.fallback || !append(part.fallback)) return false;
     value += '/**/';
    }
    return true;
   };
   return append(parts) ? {value,spans} : null;
  };
  const substitutions = new Map<string, ReturnType<typeof substitute>>();
  const provenance = (property: string, shorthand: string | undefined, longhands: string[]) => {
   const authored = !animated && declaration(property, shorthand);
   if (!authored) return null;
   if (!substitutions.has(authored.raw)) substitutions.set(authored.raw, substitute(authored.raw));
   const resolved = substitutions.get(authored.raw);
   if (!resolved || /\b(?:attr|env|if|random|sibling-(?:count|index))\(/i.test(resolved.value)) return null;
   const {value, spans} = resolved;
   const projected = parse(authored.name, value, property);
   if (!projected || /^(inherit|initial|unset|revert(?:-layer)?|currentcolor)$/i.test(projected)) return null;
   if (spans.length && !agrees(property, projected)) return null;
   if (authored.name === property || !spans.length) return spans.map(span => span.ref);
   const parts = components(value);
   const first = parts[0], last = parts.at(-1);
   if (!first || !last) return null;
   if (spans.length === 1 && spans[0] && spans[0].start <= first.start && spans[0].end >= last.end) return [spans[0].ref];
   let used: typeof parts;
   if (shorthand === 'font') {
    const size = parse('font', value, 'font-size');
    const i = parts.findIndex(part => parse('font-size', part.text) === size);
    if (i < 0) return null;
    const slash = parts[i + 1]?.text === '/';
    if (property === 'font-size') used = parts.slice(i, i + 1);
    else if (property === 'line-height') used = slash ? parts.slice(i + 2, i + 3) : [];
    else if (property === 'font-family') used = parts.slice(i + (slash ? 3 : 1));
    else used = parts.slice(0, i).filter(part => parse(property,part.text) === projected);
   } else if (shorthand === 'background') return null;
   else {
    // Apply the CSS 1/2/3/4-value expansion independently to each radius axis.
    const side = longhands.indexOf(property), slash = parts.findIndex(part => part.text === '/');
    const axes = slash < 0 ? [parts] : [parts.slice(0, slash), parts.slice(slash + 1)];
    used = [];
    for (const axis of axes) {
     const indices = [[0,0,0,0],[0,1,0,1],[0,1,2,1],[0,1,2,3]][axis.length - 1];
     const component = axis[indices?.[side] ?? -1];
     if (!component) return null;
     used.push(component);
    }
   }
   return spans.filter(span => used.some(part => span.start < part.end && span.end > part.start)).map(span => span.ref);
  };
  const result: Partial<ComputedNodeStyles> = {};
  for (const key of properties) {
   const name = cssName(key);
   const computedValue = computed.getPropertyValue(name);
   if (computedValue.length > 4096) return null;
   const shorthand = groups[name] ? name : Object.keys(groups).find(group => groups[group]?.includes(name));
   const longhands = (shorthand && groups[shorthand]) || [name];
   const winners = (groups[name] ?? [name]).map(property => provenance(property, shorthand, longhands));
   const refs = new Set(winners.flatMap(winner => winner ?? []));
   const hardcoded = refs.size ? false : winners.every(winner => winner !== null) ? true : null;
   const bindings: TokenBinding[] = [];
   const add = (customProperty: string, match: TokenBinding['match']) => {
    const tokenPath = tokenPaths?.[customProperty];
    if (customProperty.length > 256 || (tokenPath?.length ?? 0) > 1024 || bindings.length === 16) return false;
    bindings.push({ customProperty, ...(tokenPath ? { tokenPath } : {}), match });
    return true;
   };
   for (const ref of refs) if (!add(ref, 'reference')) return null;
   const matching = new Map<string, boolean>();
   for (const [token, value] of tokens) {
    if (!value || refs.has(token)) continue;
    let equal = matching.get(value);
    if (equal === undefined) {
     equal = agrees(name, value);
     matching.set(value, equal);
    }
    if (equal && !add(token, 'computed-value')) return null;
   }
   result[key] = { computedValue, bindings, isHardcoded: hardcoded };
  }
  return result as ComputedNodeStyles;
 } catch { return null; }
}
