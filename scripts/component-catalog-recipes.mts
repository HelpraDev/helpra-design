import { isDeepStrictEqual } from 'node:util';
import type { Artboard } from '../src/contracts/project.js';
import { renderScreen, type ScreenNode, type ScreenRecipe } from '../src/contracts/screen-recipe.js';
import { workspaceScreenId } from '../src/contracts/screen-workspace-template.js';
import { readProjectBytes } from '../src/project/paths.js';
import { composeWorkspaceShell, type UnfoldedShell } from './screen-workspace-recipe.mjs';
import type { WorkspaceProject, WorkspaceShell } from './screen-workspace-shells.mjs';

export interface Definition { parts: string[]; name?: string; domain: boolean }
export interface RecipeEntry { recipe: ScreenRecipe; uses: ReadonlyMap<string, number>; sha256: string; bytes: number }

interface CatalogRecipes {
  project: WorkspaceProject;
  root: string;
  boards: ReadonlyMap<string, { value: Artboard }>;
  recipes: Map<string, RecipeEntry>;
  definitions: Map<string, Definition>;
}

interface WorkspaceMatch {
  id: string;
  entrypoint: string;
  family: WorkspaceShell['family'];
  theme: Artboard['theme'];
  unfolded?: { original: string; restored: string[] };
}

export interface WorkspaceReport {
  boards: number;
  htmlEntrypoints: number;
  unfoldedHtmlEntrypoints: number;
  matches: WorkspaceMatch[];
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function collectUses(nodes: ScreenNode[], uses = new Map<string, number>()): Map<string, number> {
  for (const node of nodes) {
    if (typeof node === 'string') continue;
    uses.set(node.use, (uses.get(node.use) ?? 0) + 1);
    node.slots?.forEach(slot => collectUses(slot, uses));
  }
  return uses;
}

export function mergeDefinition(pool: Map<string, Definition>, id: string, definition: Definition): void {
  const existing = pool.get(id);
  if (existing && !isDeepStrictEqual(existing.parts, definition.parts)) throw new Error(`Conflicting parts for component: ${id}`);
  if (existing?.name && definition.name && existing.name !== definition.name) throw new Error(`Conflicting names for component: ${id}`);
  pool.set(id, {
    parts: definition.parts, name: existing?.name ?? definition.name, domain: Boolean(existing?.domain || definition.domain),
  });
}

function boardsByEntrypoint(boards: CatalogRecipes['boards']): Map<string, Artboard[]> {
  const byEntrypoint = new Map<string, Artboard[]>();
  for (const { value } of boards.values()) {
    const entrypoint = value.entrypoint.path;
    const siblings = byEntrypoint.get(entrypoint) ?? [];
    siblings.push(value);
    byEntrypoint.set(entrypoint, siblings);
  }
  return byEntrypoint;
}

function installRestored(catalog: CatalogRecipes, global: Map<string, Definition>, unfolded: UnfoldedShell): string[] {
  const original = catalog.definitions.get(unfolded.original);
  if (!original) throw new Error(`Missing unfolded archive definition: ${unfolded.original}`);
  return unfolded.definitions.map(({ id, role, parts }) => {
    const definition = role === 'shell' ? { ...original, parts } : { parts, domain: false };
    mergeDefinition(catalog.definitions, id, definition);
    mergeDefinition(global, id, definition);
    return id;
  });
}

export async function applyWorkspaceScreens(catalog: CatalogRecipes, publicDefinition: Definition | undefined, global: Map<string, Definition>): Promise<WorkspaceReport> {
  const report: WorkspaceReport = { boards: 0, htmlEntrypoints: 0, unfoldedHtmlEntrypoints: 0, matches: [] };
  if (catalog.project === 'Workshop') return report;
  if (catalog.definitions.has(workspaceScreenId)) throw new Error(`Unit recipes must precede ${workspaceScreenId} composition`);
  const boards = boardsByEntrypoint(catalog.boards);
  const retired = new Set<string>();
  const resolve = (id: string) => catalog.definitions.get(id)?.parts;
  for (const [entrypoint, source] of catalog.recipes) {
    const artboards = boards.get(entrypoint);
    if (!artboards?.length) throw new Error(`Missing artboard for ${catalog.project}/${entrypoint}`);
    const bytes = await readProjectBytes(catalog.root, entrypoint);
    try {
      const width = Math.max(...artboards.map(board => board.viewport.width));
      const composed = composeWorkspaceShell(catalog.project, width, utf8.decode(bytes), source.recipe, resolve);
      if (!composed) continue;
      if (!publicDefinition || !isDeepStrictEqual(publicDefinition.parts, ['', '', ''])) {
        throw new Error(`${workspaceScreenId} must be public with two transparent slots`);
      }
      mergeDefinition(catalog.definitions, workspaceScreenId, publicDefinition);
      let unfolded: WorkspaceMatch['unfolded'];
      if (composed.unfolded) {
        const { original } = composed.unfolded;
        unfolded = { original, restored: installRestored(catalog, global, composed.unfolded) };
        retired.add(original);
        report.unfoldedHtmlEntrypoints++;
      }
      const uses = collectUses(composed.recipe.body);
      for (const [id, occurrences] of source.uses) {
        const retained = id === unfolded?.original ? occurrences - 1 : occurrences;
        if ((uses.get(id) ?? 0) !== retained) throw new Error(`Workspace composition changed references to ${id}`);
      }
      if (uses.get(workspaceScreenId) !== 1 || !Buffer.from(renderScreen(composed.recipe, resolve)).equals(bytes)) {
        throw new Error('Workspace composition failed byte-for-byte verification');
      }
      catalog.recipes.set(entrypoint, { ...source, recipe: composed.recipe, uses });
      report.htmlEntrypoints++;
      for (const { id, theme } of artboards) report.matches.push({ id, entrypoint, family: composed.family, theme, unfolded });
    } catch (error) {
      throw new Error(`${catalog.project}/${entrypoint}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  for (const { uses } of catalog.recipes.values()) {
    for (const id of retired) if (uses.has(id)) retired.delete(id);
  }
  for (const id of retired) catalog.definitions.delete(id);
  report.matches.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  report.boards = report.matches.length;
  return report;
}
