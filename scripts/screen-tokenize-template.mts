import {
  resolveScreenConstants, screenConstantSpelling, type ScreenConstants,
} from '../src/contracts/screen-constants.js';
import { screenConstantRef } from '../src/contracts/screen-palette-constants.js';
import { type Edit } from './screen-tokenize-css.mjs';

const prefix = '[[hd-token:';
const references = /\[\[hd-token:([A-Za-z0-9_.-]+)\]\]/gu;

export function rejectReservedMarker(source: string, name: string): void {
  if (source.includes(prefix)) throw new Error(`Reserved token marker in materialized source: ${name}`);
}

export function templateIds(template: string): string[] {
  return [...template.matchAll(references)].flatMap(match => match[1] ? [match[1]] : []);
}

export class ConstantTable {
  private readonly values: Record<string, string> = Object.create(null);

  constructor(input: ScreenConstants) {
    Object.assign(this.values, input);
  }

  expand(source: string): string {
    const result = resolveScreenConstants(source, this.values);
    rejectReservedMarker(result, 'generated output');
    return result;
  }

  private register({ id, raw, spellingOf }: Edit): void {
    const present = Object.hasOwn(this.values, id);
    if (present && this.expand(screenConstantRef(id)) !== raw) throw new Error(`Different values for constant ${id}`);
    if (!present) this.values[id] = raw;
    if (!spellingOf || this.values[id] !== raw) return;
    const { id: baseId, baseline } = spellingOf;
    if (!Object.hasOwn(this.values, baseId)) this.values[baseId] = baseline;
    if (this.expand(screenConstantRef(baseId)) === baseline) {
      this.values[id] = screenConstantSpelling(baseId, baseline, raw);
    }
  }

  write(template: string, source: string, edits: readonly Edit[]): string {
    const existing: Edit[] = [];
    let difference = 0;
    for (const reference of template.matchAll(references)) {
      const id = reference[1];
      if (!id) throw new Error('Invalid existing constant reference');
      const raw = this.expand(reference[0]);
      const start = reference.index + difference;
      existing.push({ start, end: start + raw.length, id, raw });
      difference += raw.length - reference[0].length;
    }
    const additions = edits.filter(edit => {
      const prior = existing.find(item => edit.start < item.end && item.start < edit.end);
      if (!prior) return true;
      // Upgrade a previously emitted raw spelling only if analysis independently found the
      // same exact declaration and ID. Authored aliases and overrides keep their stored value.
      if (prior.id === edit.id && prior.start === edit.start && prior.end === edit.end) this.register(edit);
      return false;
    });
    if (!additions.length) return template;
    const replacements = [...existing, ...additions].sort((left, right) => left.start - right.start);
    const chunks: string[] = [];
    let cursor = 0;
    for (const edit of replacements) {
      const { start, end, id, raw } = edit;
      if (start < cursor || source.slice(start, end) !== raw) throw new Error('Overlapping or stale CSS edit');
      this.register(edit);
      chunks.push(source.slice(cursor, start), screenConstantRef(id));
      cursor = end;
    }
    chunks.push(source.slice(cursor));
    const result = chunks.join('');
    if (this.expand(result) !== source) throw new Error('Tokenized template does not round-trip');
    return result;
  }

  sorted(): ScreenConstants {
    return Object.fromEntries(Object.entries(this.values).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  }
}
