import { defaultTreeAdapter, parse, parseFragment, type DefaultTreeAdapterTypes, type Token } from 'parse5';
import { cssEdits, type Edit, type SyntaxDiagnostic } from './screen-tokenize-css.mjs';
import { styleTheme } from './screen-tokenize-roles.mjs';

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;
const attributeStart = /^[^\t\n\f\r =]+[\t\n\f\r ]*=[\t\n\f\r ]*(["']?)/u;
const specialAttributeChar = /&(?:#(?:[xX][0-9a-fA-F]+|\d+);?|[a-zA-Z][a-zA-Z0-9]*;?)|\r\n?|\0/gu;
const entities = new Map<string, string>();

function decodeEntity(text: string, next: string): string {
  const key = text + (next === '=' ? '=' : '');
  const cached = entities.get(key);
  if (cached !== undefined) return cached;
  const node = parseFragment(`<b title="${key}"></b>`).childNodes[0];
  const attribute = node && defaultTreeAdapter.isElementNode(node) ? node.attrs[0]?.value : undefined;
  if (attribute === undefined) throw new Error('Unable to decode CSS attribute character reference');
  const decoded = next === '=' ? attribute.slice(0, -1) : attribute;
  entities.set(key, decoded);
  return decoded;
}

function attributeOffsets(encoded: string, expected: string): Map<number, number> | undefined {
  let cursor = 0;
  let decoded = '';
  const offsets = new Map([[0, 0]]);
  function append(text: string, end: number): void {
    decoded += text;
    offsets.set(decoded.length, end);
  }
  function plain(end: number): void {
    while (cursor < end) append(encoded.charAt(cursor++), cursor);
  }
  for (const match of encoded.matchAll(specialAttributeChar)) {
    plain(match.index);
    const original = match[0];
    cursor += original.length;
    const text = original.startsWith('&') ? decodeEntity(original, encoded.charAt(cursor)) :
      original === '\0' ? '\uFFFD' : '\n';
    if (text === original) {
      cursor -= text.length;
      plain(cursor + text.length);
    } else append(text, cursor);
  }
  plain(encoded.length);
  if (decoded === expected) return offsets;
}

function styleAttribute(html: string, value: string, location: Token.Location, selector: string, theme: ReturnType<typeof styleTheme>, report: SyntaxDiagnostic): Edit[] {
  const lexeme = html.slice(location.startOffset, location.endOffset);
  const opening = attributeStart.exec(lexeme);
  if (!opening) return [];
  const start = location.startOffset + opening[0].length;
  const end = location.endOffset - (opening[1] ? 1 : 0);
  const encoded = html.slice(start, end);
  const offsets = encoded === value ? undefined : attributeOffsets(encoded, value);
  if (encoded !== value && !offsets) {
    report('Inline CSS entity offsets do not match the HTML parse');
    return [];
  }
  return cssEdits(value, report, { selector, theme, map: (left, right) => {
    const rawStart = offsets ? offsets.get(left) : left;
    const rawEnd = offsets ? offsets.get(right) : right;
    if (rawStart === undefined || rawEnd === undefined) return;
    return { start: start + rawStart, end: start + rawEnd, raw: encoded.slice(rawStart, rawEnd) };
  } });
}

function elementSelector(node: Element): string {
  const attr = (name: string) => node.attrs.find(item => item.name === name)?.value;
  const classes = (attr('class') ?? '').split(/\s+/u).filter(Boolean);
  return [node.tagName, ...classes.map(name => `.${name}`), `#${attr('id') ?? ''}`, `[role=${attr('role') ?? ''}]`].join('');
}

/** Find declarations in browser-parsed markup. Script source, comments and text stay opaque. */
export function htmlEdits(html: string, report: SyntaxDiagnostic): Edit[] {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const edits: Edit[] = [];
  const visited = new Set<number>();
  function visit(node: Node): void {
    if (defaultTreeAdapter.isElementNode(node)) {
      const location = node.sourceCodeLocation;
      const selector = elementSelector(node);
      const ownTheme = node.attrs.find(attr => attr.name === 'data-theme' || attr.name === 'data-color-scheme')?.value;
      const theme = ownTheme === 'light' || ownTheme === 'dark' ? ownTheme : styleTheme(selector);
      const attribute = location?.attrs?.style;
      if (attribute && !visited.has(attribute.startOffset)) {
        visited.add(attribute.startOffset);
        const value = node.attrs.find(attr => attr.name === 'style')?.value;
        if (value !== undefined) edits.push(...styleAttribute(html, value, attribute, selector, theme, report));
      }
      if (node.tagName === 'style' && location?.startTag &&
          !node.attrs.some(attr => attr.name === 'type' && attr.value.trim() && attr.value.trim().toLowerCase() !== 'text/css')) {
        const start = location.startTag.endOffset, end = location.endTag?.startOffset ?? location.endOffset;
        if (!visited.has(start)) {
          visited.add(start);
          edits.push(...cssEdits(html.slice(start, end), report).map(edit => ({ ...edit, start: edit.start + start, end: edit.end + start })));
        }
      }
      if ('content' in node) visit(node.content);
    }
    if ('childNodes' in node) node.childNodes.forEach(visit);
  }
  visit(document);
  return edits.sort((left, right) => left.start - right.start);
}
