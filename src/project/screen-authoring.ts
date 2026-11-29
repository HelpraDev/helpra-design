import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { ApplyChangesInput, Artboard, Manifest } from '../contracts/project.js';
import { screenDocumentId, screenFontStylesName, screenPalette, screenStylesId } from '../contracts/screen-palette.js';
import { parseScreenRecipe, renderScreen, screenComponentIds, type ScreenNode, type ScreenRecipe } from '../contracts/screen-recipe.js';
import { workspaceScreenId } from '../contracts/screen-workspace-template.js';
import { hashBytes, jsonText } from './paths.js';
import { publicScreenPoolPath, readScreenPool, screenRecipePath } from './screen-definitions.js';
import { screenFontStyles } from './screen-fonts.js';
import { rebaseScreenHtml } from './artboard-source.js';
import { ProjectScreenPool, usesScreenPool } from './screen-pool.js';

type Change = ApplyChangesInput['changes'][number];
interface AuthoringContext { manifest: Manifest; reader: SnapshotReader }

function assertScreenAuthoring({ manifest, reader }: AuthoringContext): void {
  if (!usesScreenPool(manifest, reader)) {
    throw new DesignError('invalid_screen_composition', 'Для проекта требуется миграция на пул компонентов.');
  }
}

function isComponent(node: ScreenNode | undefined, id: string): boolean {
  return typeof node === 'object' && node.use === id;
}

function isCompleteDocument(recipe: ScreenRecipe): boolean {
  return recipe.body.length === 1 && isComponent(recipe.body[0], screenDocumentId);
}

const paletteItems = new Map(screenPalette.map(item => [item.id, item]));
function validatePaletteSlots(nodes: ScreenNode[]): void {
  for (const node of nodes) {
    if (typeof node === 'string') continue;
    const item = paletteItems.get(node.use);
    if (node.use === screenStylesId && node.slots?.length) {
      throw new DesignError('invalid_screen_composition', 'У блока стилей нет слотов.');
    }
    node.slots?.forEach((slot, index) => {
      if (item?.slots[index]?.defaultText !== undefined && slot.some(child => typeof child !== 'string')) {
        throw new DesignError('invalid_screen_composition', 'Для текстового слота нужна подпись.', { id: node.use, slot: index });
      }
      validatePaletteSlots(slot);
    });
  }
}

function prepareRecipe(input: ScreenRecipe, publicIds: Set<string>, createDocument: boolean): ScreenRecipe {
  validatePaletteSlots(input.body);
  const body = input.body.filter(node => !isComponent(node, screenStylesId));
  const recipe = { schemaVersion: 1 as const, body };
  const ids = screenComponentIds(recipe);
  if (ids.has(screenStylesId) || (ids.has(screenDocumentId) && !isCompleteDocument(recipe))) {
    throw new DesignError('invalid_screen_composition', 'Служебные блоки оформления поддерживаются только на уровне экрана.');
  }
  if (isCompleteDocument(recipe)) return recipe;
  if (createDocument) return { schemaVersion: 1, body: [{ use: screenDocumentId, slots: [body] }] };
  if ([...ids].some(id => id !== workspaceScreenId && publicIds.has(id))) body.push({ use: screenStylesId });
  return recipe;
}

function writePair(reader: SnapshotReader, filename: string, recipe: ScreenRecipe, html: string, replacing: boolean): Change[] {
  const recipeFile = screenRecipePath(filename);
  const hash = (file: string) => replacing ? reader.members.get(file)?.hash ?? null : null;
  return [
    { path: recipeFile, content: jsonText(recipe), expectedHash: hash(recipeFile) },
    { path: filename, content: html, expectedHash: hash(filename) },
  ];
}

export async function createAuthoredScreen(
  context: AuthoringContext,
  id: string,
  composition: unknown,
): Promise<{ entrypoint: Artboard['entrypoint']; changes: Change[] }> {
  assertScreenAuthoring(context);
  const { manifest, reader } = context;
  const input = parseScreenRecipe(composition);
  const pool = await readScreenPool(reader, publicScreenPoolPath);
  const recipe = prepareRecipe(input, new Set(Object.keys(pool)), true);
  const html = renderScreen(recipe, id => pool[id]);
  const sourceRoot = manifest.sourceRoots.find(root => !reader.members.has(root));
  if (!sourceRoot) throw new DesignError('missing_reference', 'В проекте нужен каталог исходных файлов.');
  const directory = path.posix.join(sourceRoot, 'screens');
  const filename = path.posix.join(directory, `${id}.html`);
  const changes = writePair(reader, filename, recipe, html, false);
  const fonts = path.posix.join(directory, screenFontStylesName);
  if (!reader.members.has(fonts)) {
    changes.push({ path: fonts, content: await screenFontStyles(), expectedHash: null });
  }
  return { entrypoint: { kind: 'html', path: filename }, changes };
}

export async function editAuthoredScreen(
  context: AuthoringContext,
  artboard: Artboard,
  composition: unknown,
  entrypointShared: boolean,
): Promise<{ artboard: Artboard; changes: Change[] }> {
  assertScreenAuthoring(context);
  const { reader } = context;
  if (artboard.entrypoint.kind !== 'html') throw new DesignError('invalid_screen_composition', 'Для редактирования нужен HTML-макет с авторским источником.');
  const input = parseScreenRecipe(composition);
  const { path: original } = artboard.entrypoint;
  const pools = new ProjectScreenPool(reader);
  const [originalRecipe, current, pool, { archiveIds }] = await Promise.all([
    reader.readFile(screenRecipePath(original)),
    pools.recipe(original),
    readScreenPool(reader, publicScreenPoolPath),
    pools.verify(artboard),
  ]);
  const publicIds = new Set(Object.keys(pool));
  const permittedIds = new Set([...publicIds, ...archiveIds]);
  for (const id of screenComponentIds(input)) {
    if (!permittedIds.has(id)) throw new DesignError('invalid_screen_composition', 'Выберите компонент из палитры или текущего макета.', { id });
  }
  const authoredDocument = isCompleteDocument(current) || current.body.length === 0;
  const recipe = prepareRecipe(input, publicIds, authoredDocument);
  if (!authoredDocument && isCompleteDocument(recipe)) {
    throw new DesignError('invalid_screen_composition', 'Архивный макет уже содержит собственную обёртку документа.');
  }
  const { html } = await pools.assemble(recipe);
  if (jsonText(recipe) === jsonText(current)) {
    return { artboard, changes: [{ path: originalRecipe.path, content: originalRecipe.content, expectedHash: originalRecipe.hash }] };
  }
  return planScreenSourceChange(context, artboard, recipe, html, entrypointShared);
}

export function planScreenSourceChange(
  { manifest, reader }: AuthoringContext,
  artboard: Artboard,
  recipe: ScreenRecipe,
  html: string,
  entrypointShared: boolean,
): { artboard: Artboard; changes: Change[] } {
  const { path: original } = artboard.entrypoint;
  if (artboard.recipeSourceDirectory) html = rebaseScreenHtml(html, artboard.recipeSourceDirectory, path.posix.dirname(original));
  if (!entrypointShared) {
    return { artboard, changes: writePair(reader, original, recipe, html, true) };
  }
  if (!manifest.sourceRoots.some(root => original.startsWith(`${root}/`))) {
    throw new DesignError('invalid_screen_composition', 'Общий HTML должен лежать в каталоге исходных файлов проекта.', { path: original });
  }
  // A siblings-only fork preserves CSS, script, image and link paths relative to the old entrypoint.
  const sibling = path.posix.join(path.posix.dirname(original), `screen-${hashBytes(JSON.stringify([artboard.id, original])).slice(7, 39)}.html`);
  return {
    artboard: {
      ...artboard,
      entrypoint: { ...artboard.entrypoint, path: sibling },
    },
    changes: writePair(reader, sibling, recipe, html, false),
  };
}
