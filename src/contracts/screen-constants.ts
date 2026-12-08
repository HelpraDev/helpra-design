import { DesignError } from './design-error.js';

export const SCREEN_CONSTANTS_PATH = 'components/screen-constants.json';
export const CSS_TEMPLATE_SUFFIX = '.tokens.json';
export type ScreenConstants = Readonly<Record<string, string>>;
const prefix = '[[hd-token:';
const spellingPrefix = '[[hd-spelling]]';
const tokenId = /^[A-Za-z0-9_.-]+$/;
const messageWidthId = 'size.message-column-max-width';
const legacyMessageWidthId = 'size.' + ['works', 'chat', 'max-width'].join('-');

function storedConstantId(id: string, constants: ScreenConstants): string {
  if (Object.hasOwn(constants, id)) return id;
  if (id === messageWidthId) return legacyMessageWidthId;
  if (id === legacyMessageWidthId) return messageWidthId;
  return id;
}

function invalid(message: string): never {
  throw new DesignError('invalid_screen_composition', message);
}

export function parseScreenConstants(input: unknown): ScreenConstants {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return invalid('Ожидается таблица констант оформления.');
  const result: Record<string, string> = Object.create(null);
  for (const [id, value] of Object.entries(input)) {
    if (!tokenId.test(id) || id.length > 256 || typeof value !== 'string') return invalid('Некорректная константа оформления.');
    result[id] = value;
  }
  for (const [id, value] of Object.entries(result)) {
    if (value.includes(prefix) || value.startsWith(spellingPrefix)) resolveScreenConstants(prefix + id + ']]', result);
  }
  return result;
}

// Preserve an archival CSS spelling until its equivalent, shared value is edited.
export function screenConstantSpelling(baseId: string, baseline: string, spelling: string): string {
  return spellingPrefix + JSON.stringify([baseId, baseline, spelling]);
}

function spellingParts(raw: string): [string, string, string] {
  let data: unknown;
  try {
    data = JSON.parse(raw.slice(spellingPrefix.length));
  } catch {
    return invalid('Некорректная запись варианта оформления.');
  }
  if (!Array.isArray(data) || data.length !== 3 || data.some(v => typeof v !== 'string')
      || !tokenId.test(data[0]) || data.slice(1).some(v => v.includes(prefix) || v.includes(spellingPrefix))) {
    return invalid('Некорректная запись варианта оформления.');
  }
  return [data[0], data[1], data[2]];
}

/** Tokens are substituted only in trusted component or CSS templates, never in a designer's text. */
export function resolveScreenConstants(template: string, constants: ScreenConstants): string {
  if (!template.includes(prefix)) return template;
  const active = new Set<string>();
  const resolved = new Map<string, string>();
  function expand(source: string): string {
    const chunks: string[] = [];
    let start = 0;
    let size = 0;
    for (let marker = source.indexOf(prefix); marker !== -1; marker = source.indexOf(prefix, start)) {
      const end = source.indexOf(']]', marker + prefix.length);
      const reference = source.slice(marker + prefix.length, end);
      const id = storedConstantId(reference, constants);
      if (end < 0 || !tokenId.test(reference) || !Object.hasOwn(constants, id)) return invalid('Не найдена константа оформления: ' + reference.slice(0, 256));
      if (active.has(id) || active.size >= 64) return invalid('Цикл или слишком глубокая цепочка констант оформления: ' + id);
      const raw = constants[id];
      if (raw === undefined) return invalid('Не найдена константа оформления: ' + id);
      let value = resolved.get(id);
      if (value === undefined) {
        active.add(id);
        if (raw.startsWith(spellingPrefix)) {
          const [baseId, baseline, spelling] = spellingParts(raw);
          const current = expand(prefix + baseId + ']]');
          value = current === baseline ? spelling : current;
        } else {
          value = raw.includes(prefix) ? expand(raw) : raw;
        }
        active.delete(id);
        resolved.set(id, value);
      }
      size += marker - start + value.length;
      if (size > 8 * 1024 * 1024) return invalid('Шаблон оформления превышает допустимый размер.');
      chunks.push(source.slice(start, marker), value);
      start = end + 2;
    }
    if (size + source.length - start > 8 * 1024 * 1024) return invalid('Шаблон оформления превышает допустимый размер.');
    chunks.push(source.slice(start));
    return chunks.join('');
  }
  return expand(template);
}

export function parseScreenStylesheet(input: unknown): string {
  if (!input || typeof input !== 'object' || !('schemaVersion' in input) || input.schemaVersion !== 1
      || !('template' in input) || typeof input.template !== 'string' || Object.keys(input).length !== 2) {
    return invalid('Некорректный шаблон таблицы стилей.');
  }
  return input.template;
}
