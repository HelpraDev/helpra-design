import type { ScreenNode } from '../src/contracts/screen-recipe.js';
import { parseScreenRecipe, type ScreenPool } from '../src/contracts/screen-recipe.js';
import type { Edit, SyntaxDiagnostic } from './screen-tokenize-css.mjs';
import { htmlEdits } from './screen-tokenize-html.mjs';
import { ConstantTable, rejectReservedMarker, templateIds } from './screen-tokenize-template.mjs';

export interface PoolFile { path: string; entries: ScreenPool }
interface Candidate { edit: Edit; hits: number }
interface DefinitionPart { template: string; source: string; uses: number; candidates: Map<number, Candidate> }
interface Placement { part: DefinitionPart; start: number; end: number }
interface Definition { parts: DefinitionPart[]; entries: Set<string> }

function definitionPart(template: string, table: ConstantTable): DefinitionPart {
  return { template, source: table.expand(template), uses: 0, candidates: new Map() };
}

export class CatalogPools {
  private readonly definitions = new Map<string, Definition>();
  private readonly publicIds = new Set<string>();
  constructor(private readonly poolFiles: PoolFile[], private readonly table: ConstantTable) {
    for (const { path, entries } of poolFiles) {
      for (const [id, parts] of Object.entries(entries)) {
        if (this.definitions.has(id)) throw new Error(`Duplicate component ID: ${id}`);
        this.definitions.set(id, { parts: parts.map(part => definitionPart(part, table)), entries: new Set() });
        if (path === 'components/screen-pool.json') this.publicIds.add(id);
      }
    }
  }

  private locate(edits: Edit[], placements: Placement[]): void {
    let index = 0;
    for (const edit of edits) {
      while (placements[index] && edit.start >= (placements[index]?.end ?? 0)) index++;
      const range = placements[index];
      // Values spanning component slots cannot be assigned to a single reusable definition.
      if (!range || edit.start < range.start || edit.end > range.end) continue;
      const part = range.part;
      const start = edit.start - range.start;
      const existing = part.candidates.get(start);
      if (existing) {
        if (existing.edit.id === edit.id && existing.edit.end === edit.end - range.start) existing.hits++;
      } else part.candidates.set(start, { edit: { ...edit, start, end: edit.end - range.start }, hits: 1 });
    }
  }

  private expand(parts: readonly DefinitionPart[], putSlot: (index: number) => void, append: (value: string, part?: DefinitionPart) => void): void {
    parts.forEach((part, index) => {
      append(part.source, part);
      putSlot(index);
    });
  }

  private analyze(source: string, placements: Placement[], report: SyntaxDiagnostic): void {
    this.locate(htmlEdits(source, report), placements);
  }

  inspect(entrypoint: string, recipeInput: unknown, activeHtml: string, report: SyntaxDiagnostic): void {
    rejectReservedMarker(activeHtml, entrypoint);
    const recipe = parseScreenRecipe(recipeInput);
    const chunks: string[] = [];
    const placements: Placement[] = [];
    let offset = 0;
    const append = (value: string, part?: DefinitionPart): void => {
      chunks.push(value);
      if (part && value) {
        part.uses++;
        placements.push({ part, start: offset, end: offset + value.length });
      }
      offset += value.length;
      if (offset > activeHtml.length) throw new Error(`Recipe exceeds materialized HTML: ${entrypoint}`);
    };
    const expand = (nodes: ScreenNode[]): void => {
      for (const node of nodes) {
        if (typeof node === 'string') {
          append(node);
          continue;
        }
        const definition = this.definitions.get(node.use);
        if (!definition || definition.parts.length !== (node.slots?.length ?? 0) + 1) {
          throw new Error(`Invalid component occurrence in ${entrypoint}: ${node.use}`);
        }
        definition.entries.add(entrypoint);
        this.expand(definition.parts, index => {
          const slot = node.slots?.[index];
          if (slot) expand(slot);
        }, append);
      }
    };
    expand(recipe.body);
    if (chunks.join('') !== activeHtml) throw new Error(`Recipe differs from materialized HTML: ${entrypoint}`);
    if (placements.length) this.analyze(activeHtml, placements, report);
  }

  private inspectPublic(id: string, definition: Definition, report: SyntaxDiagnostic): void {
    const placements: Placement[] = [];
    const chunks: string[] = [];
    let offset = 0;
    this.expand(definition.parts, () => {}, (value, part) => {
      chunks.push(value);
      if (part && value) {
        part.uses++;
        placements.push({ part, start: offset, end: offset + value.length });
      }
      offset += value.length;
    });
    this.analyze(chunks.join(''), placements, message => report(`${id}: ${message}`));
  }

  finish(report: SyntaxDiagnostic): PoolFile[] {
    for (const [id, definition] of this.definitions) {
      if (definition.entries.size) continue;
      if (!this.publicIds.has(id)) throw new Error(`Archive component is absent from every artboard recipe: ${id}`);
      this.inspectPublic(id, definition, report);
    }
    return this.poolFiles.map(({ path, entries }) => ({
      path,
      entries: Object.fromEntries(Object.keys(entries).map(id => {
        const definition = this.definitions.get(id);
        if (!definition) throw new Error(`Missing component definition: ${id}`);
        const templates = definition.parts.map(part => {
          const edits = [...part.candidates.values()].filter(candidate => candidate.hits === part.uses)
            .map(candidate => candidate.edit).sort((left, right) => left.start - right.start);
          return this.table.write(part.template, part.source, edits);
        });
        return [id, templates];
      })),
    }));
  }

  entrypointReferences(files: PoolFile[]): Map<string, Set<string>> {
    const references = new Map<string, Set<string>>();
    for (const { entries } of files) {
      for (const [id, parts] of Object.entries(entries)) {
        const sourceEntrypoints = this.definitions.get(id)?.entries;
        if (!sourceEntrypoints?.size) continue;
        for (const part of parts) {
          for (const token of templateIds(part)) {
            const entrypoints = references.get(token) ?? new Set<string>();
            for (const entrypoint of sourceEntrypoints) entrypoints.add(entrypoint);
            references.set(token, entrypoints);
          }
        }
      }
    }
    return references;
  }
}
