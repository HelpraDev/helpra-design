import type { cssComponents } from './runtime-css-values.js';

/** Serialized into the preview. Resolve lengths on the element with its actual fonts and viewport. */
export function createLengthProbe() {
 const name = '--helpra-inspect-length-' + crypto.getRandomValues(new Uint32Array(2)).join('-');
 let registered = false;
 const measure = (context: Element, value: string) => {
  if (!registered) {
   CSS.registerProperty({name, syntax:'<length-percentage>', inherits:false, initialValue:'0px'});
   registered = true;
  }
  // A paused effect on a private typed property asks the browser to compute the
  // length without changing a rendered property, the DOM or an author stylesheet.
  const frame = { [name]:value };
  const animation = new Animation(new KeyframeEffect(context, [frame, frame], {duration:1, fill:'both'}));
  try {
   animation.currentTime = 0;
   const length = context.computedStyleMap().get(name);
   return length instanceof CSSNumericValue ? length.toString() : value;
  } finally { animation.cancel(); }
 };
 function forElement(element: Element, components: typeof cssComponents) {
  const cache = new Map<string, string>();
  function resolve(property: string, text: string) {
   const font = property === 'font-size' || property === 'line-height';
   const key = (property === 'font-size' ? 'parent:' : font ? 'font:' : 'self:') + text;
   const previous = cache.get(key);
   if (previous !== undefined) return previous;
   let result = text;
   try {
    let numeric = CSSNumericValue.parse(text);
    // Percent font-size uses the parent's font. Percent line-height uses the
    // element's own font. Other percentages keep their layout-dependent basis.
    if (font && numeric instanceof CSSUnitValue && numeric.unit === 'percent') numeric = CSS.em(numeric.value / 100);
    const type = numeric.type();
    if (type.length === 1 && Object.keys(type).every(key => key === 'length' || key === 'percentHint')) {
     const context = property === 'font-size' ? element.parentElement : element;
     if (context) result = measure(context, numeric.toString());
    }
   } catch { /* Non-length components retain their parsed CSS representation. */ }
   cache.set(key, result);
   return result;
  }
  return (property: string, css: string) => {
   if (!/^(?:padding|margin|border-.*radius|(?:row-|column-)?gap|font-size|line-height|box-shadow|grid-template-)/.test(property)) return css;
   let output = '', offset = 0;
   for (const part of components(css)) {
    if (/^[+-]?(?:\d*\.)?\d+px$/i.test(part.text)) continue;
    const length = resolve(property, part.text);
    if (length === part.text) continue;
    output += css.slice(offset, part.start) + length;
    offset = part.end;
   }
   return output + css.slice(offset);
  };
 }
 return {name, forElement};
}
