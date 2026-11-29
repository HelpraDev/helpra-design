import { caseFold } from 'unicode-case-folding';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DesignError, revisionSchema } from '../contracts/common.js';
import { compoundSelectorSchema, type FindElementsInput } from '../contracts/find-elements.js';
import { hashBytes } from '../project/paths.js';

export const structureVersion = 'helpra-structure-v1';
export const tokens = (value = '') => value.split(/[\t\n\f\r ]+/u).filter(Boolean);
export const normalizeText = (value: string) => value.replace(/\s+/gu, ' ').trim();
export const lexical = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

type Predicate = ['class' | 'attr', string, string?];

export function compoundSelectors(selector: string) {
 const parsed = compoundSelectorSchema.safeParse(selector);
 if (!parsed.success) throw new DesignError('invalid_input', 'Expected compound selectors separated by commas', { field: 'selector' });
 const alternatives = parsed.data.match(/(?:"[^"]*"|'[^']*'|[^,"'])+/gu) ?? [];
 return alternatives.map((alternative) => {
  const value = alternative.trim();
  const tag = /^[A-Za-z][A-Za-z0-9-]*/u.exec(value)?.[0].toLowerCase();
  const predicates: Predicate[] = [];
  const pattern = /[.#]([A-Za-z_][\w-]*)|\[([A-Za-z_][\w-]*)(?:=(?:"([^"]*)"|'([^']*)'|([A-Za-z_][\w-]*)))?\]/gu;
  for (const match of value.slice(tag?.length ?? 0).matchAll(pattern)) {
   if (match[1]) predicates.push(match[0].startsWith('#') ? ['attr', 'id', match[1]] : ['class', match[1]]);
   else if (match[2]) predicates.push(['attr', match[2].toLowerCase(), match[3] ?? match[4] ?? match[5]]);
  }
  return { tag, predicates };
 });
}

export function matchesCompound(selectors: ReturnType<typeof compoundSelectors>, name: string, attrs: ReadonlyMap<string, string>, classes: string[]) {
 return !selectors.length || selectors.some(({ tag, predicates }) => (!tag || tag === name) && predicates.every(([kind, key, value]) =>
  kind === 'class' ? classes.includes(key) : value === undefined ? attrs.has(key) : attrs.get(key) === value));
}

export function searchQuery(input: FindElementsInput) {
 const selectors = input.selector === undefined ? [] : compoundSelectors(input.selector);
 const canonicalSelectors = [...new Set(selectors.map(({ tag, predicates }) =>
  JSON.stringify([tag, [...new Set(predicates.map(predicate => JSON.stringify(predicate)))].sort()]),
 ))].sort();
 const text = caseFold(normalizeText(input.text ?? ''));
 const scope = input.scope;
 const binding = hashBytes(JSON.stringify(['design_find_elements', structureVersion, input.workingCopyId, canonicalSelectors,
  text, input.structuralHash, scope?.canvasId, scope?.pageId, scope?.artboardId]));
 return { text, structuralHash: input.structuralHash, binding,
  accepts(name: string, attrs: Map<string, string>, classes: string[]) {
   return matchesCompound(selectors, name, attrs, classes);
  },
 };
}
export type SearchQuery = ReturnType<typeof searchQuery>;

export function searchCursor(key: Uint8Array, binding: string) {
 function encode(revision: string, offset: number) {
  const body = Buffer.from(JSON.stringify([revision, offset])).toString('base64url');
  const mac = createHmac('sha256', key).update(binding).update(body).digest('base64url');
  return body + '.' + mac;
 }
 function decode(input: FindElementsInput) {
  if (!input.cursor) return undefined;
  try {
   const payload: unknown = JSON.parse(Buffer.from(input.cursor.split('.')[0] ?? '', 'base64url').toString('utf8'));
   if (Array.isArray(payload) && payload.length === 2) {
    const revision = revisionSchema.parse(payload[0]), offset: unknown = payload[1];
    if ((!input.contentRevision || revision === input.contentRevision) && typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0) {
     const expected = Buffer.from(encode(revision, offset)), actual = Buffer.from(input.cursor);
     if (expected.length === actual.length && timingSafeEqual(expected, actual)) return { revision, offset };
    }
   }
  } catch { /* Malformed and mismatched cursors have the same public error. */ }
  throw new DesignError('invalid_input', 'Search cursor differs from the saved search');
 }
 return { encode, decode };
}
