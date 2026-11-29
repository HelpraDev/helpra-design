import { html } from 'parse5';

// Recognize a closed XML vocabulary for passive vector graphics. Names are bare,
// case-sensitive, and inherit the explicitly declared SVG default namespace.
const elements = new Set('svg g defs symbol use path rect circle ellipse line polyline polygon title desc text tspan clipPath mask linearGradient radialGradient stop pattern marker'.split(' '));
const attributes = new Set([
 'id class role version viewBox preserveAspectRatio x y x1 x2 y1 y2 cx cy r rx ry fx fy fr width height',
 'd points dx dy rotate pathLength transform opacity fill-opacity fill-rule stroke-opacity stroke-width',
 'stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset clip-rule vector-effect',
 'gradientUnits gradientTransform spreadMethod offset stop-opacity patternUnits patternContentUnits patternTransform',
 'maskUnits maskContentUnits clipPathUnits markerWidth markerHeight markerUnits orient refX refY',
 'text-anchor font-size font-family font-weight dominant-baseline',
].join(' ').split(' '));
const paint = new Set('fill stroke color stop-color clip-path mask marker-start marker-mid marker-end'.split(' '));

function passiveAttribute(name: string, value: string): boolean {
 if (name === 'xmlns') return value === html.NS.SVG;
 if (name === 'href') return /^#[\w.-]+$/.test(value);
 if (paint.has(name)) return /^(?:[a-z]+|#[\da-f]+|url\(\s*#[\w.-]+\s*\))$/i.test(value);
 return attributes.has(name) || name.startsWith('aria-') || name.startsWith('data-');
}

export function passiveSvg(xml: string): boolean {
 // DTDs, entities, processing instructions, CDATA and invalid XML characters
 // are outside this subset. Accept only a UTF-8 XML 1.0 declaration at byte zero.
 if (/[^\t\n\r -\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(xml) || xml.includes('&') || xml.includes(']]>')) return false;
 const declaration = /^<\?xml[ \t\r\n]+version=(["'])1\.0\1(?:[ \t\r\n]+encoding=(["'])[Uu][Tt][Ff]-8\2)?[ \t\r\n]*\?>/.exec(xml);
 const opening = /<([A-Za-z][A-Za-z0-9]*)/y;
 const closing = /<\/([A-Za-z][A-Za-z0-9]*)[ \t\r\n]*>/y;
 const attribute = /[ \t\r\n]+([A-Za-z][A-Za-z0-9-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
 const end = /[ \t\r\n]*(\/?)>/y;
 const stack: string[] = [];
 let i = declaration?.[0].length ?? 0;
 let root = false;
 while (i < xml.length) {
  if (xml[i] !== '<') {
   const next = xml.indexOf('<', i);
   const stop = next < 0 ? xml.length : next;
   if (!stack.length && /[^ \t\r\n]/.test(xml.slice(i, stop))) return false;
   i = stop;
   continue;
  }
  closing.lastIndex = i;
  const close = closing.exec(xml);
  if (close) {
   if (stack.pop() !== close[1]) return false;
   i = closing.lastIndex;
   continue;
  }
  opening.lastIndex = i;
  const tag = opening.exec(xml)?.[1];
  if (!tag || !elements.has(tag) || (!stack.length && (root || tag !== 'svg'))) return false;
  i = opening.lastIndex;
  const names = new Set<string>();
  attribute.lastIndex = i;
  for (let match = attribute.exec(xml); match; match = attribute.exec(xml)) {
   const name = match[1];
   if (!name || names.has(name) || !passiveAttribute(name, match[2] ?? match[3] ?? '')) return false;
   names.add(name);
   i = attribute.lastIndex;
  }
  if (!root && !names.has('xmlns')) return false;
  root = true;
  end.lastIndex = i;
  const finish = end.exec(xml);
  if (!finish) return false;
  if (!finish[1]) stack.push(tag);
  i = end.lastIndex;
 }
 return root && stack.length === 0;
}
