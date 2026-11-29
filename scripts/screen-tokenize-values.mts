export interface CssValue {
  text: string;
  start: number;
  end: number;
  name?: string;
  args?: CssValue[];
}

const space = /[\t\n\f\r ]/u;
const separator = new Set([',', '/', '(', ')']);
const dimension = /^[+-]?(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?(?:[a-z]+|%)?$/iu;
const numberOnly = /^[+-]?(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?$/iu;
const hex = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const colorFunctions = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color']);
const colorNames = new Set((
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan ' +
  'darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
  'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki ' +
  'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow ' +
  'lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy ' +
  'oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhipp peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown ' +
  'seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato transparent turquoise violet wheat white whitesmoke yellow yellowgreen'
).split(' '));

function escapedEnd(source: string, start: number): number {
  const hexEscape = /^[0-9a-f]{1,6}[\t\r\n\f ]?/iu.exec(source.slice(start + 1))?.[0];
  return Math.min(source.length, start + 1 + (hexEscape?.length ?? 1));
}

/** Split parsed declaration values without crossing CSS strings, comments or function boundaries. */
export function cssValues(source: string): CssValue[] {
  let cursor = 0;
  function list(nested: boolean, depth: number): CssValue[] {
    if (depth > 64) throw new Error('CSS value nesting exceeds 64');
    const result: CssValue[] = [];
    while (cursor < source.length) {
      const start = cursor;
      const char = source.charAt(cursor++);
      if (nested && char === ')') return result;
      if (space.test(char)) continue;
      if (char === '/' && source[cursor] === '*') {
        const end = source.indexOf('*/', cursor + 1);
        cursor = end < 0 ? source.length : end + 2;
        continue;
      }
      let name: string | undefined;
      let args: CssValue[] | undefined;
      if (char === '"' || char === "'") {
        while (cursor < source.length && source[cursor] !== char) {
          cursor = source[cursor] === '\\' ? escapedEnd(source, cursor) : cursor + 1;
        }
        if (cursor < source.length) cursor++;
      } else if (char === '(') {
        args = list(true, depth + 1);
      } else if (!separator.has(char)) {
        if (char === '\\') cursor = escapedEnd(source, start);
        while (cursor < source.length) {
          const next = source.charAt(cursor);
          if (space.test(next) || separator.has(next) || next === '"' || next === "'") break;
          cursor = next === '\\' ? escapedEnd(source, cursor) : cursor + 1;
        }
        if (source[cursor] === '(') {
          name = source.slice(start, cursor++).toLowerCase();
          args = list(true, depth + 1);
        }
      }
      result.push({ start, end: cursor, text: source.slice(start, cursor), name, args });
    }
    return result;
  }
  return list(false, 0);
}

export function isDimension(value: string): boolean {
  return dimension.test(value);
}

export function isNumber(value: string): boolean {
  return numberOnly.test(value);
}

export function dimensionKey(value: string): string {
  const unit = /([a-z]+|%)$/iu.exec(value)?.[0] ?? '';
  const number = Number(value.slice(0, value.length - unit.length));
  return number === 0 && (unit === '' || unit.toLowerCase() === 'px') ? '0' : `${number}${unit.toLowerCase()}`;
}

export function isColor(value: CssValue): boolean {
  return value.name !== undefined ? colorFunctions.has(value.name) : hex.test(value.text) || colorNames.has(value.text.toLowerCase());
}

function colorChannels(value: CssValue): number[] | undefined {
  const channels = value.args?.filter(arg => arg.text !== ',' && arg.text !== '/');
  if (!channels || channels.length < 3 || channels.length > 4 || channels.some(arg => !isDimension(arg.text))) return;
  const result = channels.map((arg, index) => arg.text.endsWith('%')
    ? Math.min(index === 3 ? 1 : 255, Math.max(0, Number(arg.text.slice(0, -1)) / 100 * (index === 3 ? 1 : 255)))
    : Math.min(index === 3 ? 1 : 255, Math.max(0, Number(arg.text))));
  if (result.every(Number.isFinite)) return result;
}

/** CSS color spelling can differ while all channels still match the source token. */
export function colorKey(value: CssValue): string {
  const lower = value.text.toLowerCase();
  if (lower === 'white') return '255,255,255,1';
  if (lower === 'black') return '0,0,0,1';
  if (lower === 'transparent') return '0,0,0,0';
  if (hex.test(lower)) {
    const digits = lower.slice(1);
    const bytes = digits.length <= 4 ? [...digits].map(digit => digit + digit) : digits.match(/../gu) ?? [];
    const [r, g, b, alpha = 255] = bytes.map(byte => Number.parseInt(byte, 16));
    return [r, g, b, alpha / 255].join(',');
  }
  if (value.name === 'rgba' || value.name === 'rgb') {
    const channels = colorChannels(value);
    if (channels) return [channels[0], channels[1], channels[2], channels[3] ?? 1].join(',');
  }
  return lower.replace(/\s*([(),/])\s*/gu, '$1').replace(/\s+/gu, ' ');
}

export function layers(values: CssValue[]): CssValue[][] {
  const result: CssValue[][] = [[]];
  let layer = result[0];
  for (const value of values) {
    if (value.text === ',') {
      layer = [];
      result.push(layer);
    } else layer?.push(value);
  }
  return result;
}

export function shadowKey(values: CssValue[], textShadow = false): string | undefined {
  const result = layers(values).map(layer => {
    const colors = layer.filter(isColor);
    const dimensions = layer.filter(value => isDimension(value.text)).map(value => dimensionKey(value.text));
    const inset = layer.some(value => value.text.toLowerCase() === 'inset');
    const max = textShadow ? 3 : 4;
    if (colors.length > 1 || dimensions.length < 2 || dimensions.length > max || (inset && textShadow) ||
        colors.length + dimensions.length + Number(inset) !== layer.length) return;
    while (dimensions.length < max) dimensions.push('0');
    return [inset ? 'inset' : 'outset', ...dimensions, colors[0] ? colorKey(colors[0]) : 'currentcolor'].join(' ');
  });
  if (result.every(Boolean)) return result.join(';');
}

export function fontFamilyKey(values: CssValue[]): string {
  return layers(values).map(group => group.map(value => value.text.replace(/^(["'])(.*)\1$/su, '$2').toLowerCase()).join(' ')).join(',');
}
