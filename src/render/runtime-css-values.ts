/** Top-level CSS component values, retaining source offsets for var() provenance. */
export function cssComponents(source: string) {
 const parts: {text:string; start:number; end:number}[] = [];
 // Tokenize strings, escapes, comments, numbers/dimensions and names atomically.
 // In particular, punctuation inside a function or attribute is not a list separator.
 const tokens = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?(?:%|[-\w\u0080-\uFFFF]+)?)|(?:[-\w\u0080-\uFFFF]|\\(?:[\da-f]{1,6}\s?|[^\r\n\f]))+\(?|\s+|./giy;
 let match: RegExpExecArray | null;
 let start = 0, depth = 0;
 while ((match = tokens.exec(source))) {
  const token = match[0];
  if (!depth) {
   if (/^\s|^\/\*/.test(token)) continue;
   start = match.index;
  }
  if (token.endsWith('(') || token === '[' || token === '{') depth++;
  else if (depth && [')',']','}'].includes(token)) depth--;
  if (!depth) parts.push({text:source.slice(start, tokens.lastIndex), start, end:tokens.lastIndex});
 }
 return parts;
}
