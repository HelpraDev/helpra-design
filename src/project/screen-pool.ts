import path from 'node:path';
import { emptySketchHtml, isEmptySketch, isEmptySketchRecipe, rebaseScreenHtml } from './artboard-source.js';
import { validatePublicScreenLayout } from '../contracts/screen-layout.js';
import { DesignError } from '../contracts/design-error.js';
import { parseScreenRecipe, renderScreen, screenComponentIds, traceScreenText, type ScreenRecipe } from '../contracts/screen-recipe.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { Artboard, Manifest } from '../contracts/project.js';
import { hashBytes } from './paths.js';
import { SCREEN_CONSTANTS_PATH } from '../contracts/screen-constants.js';
import { archivedScreenPoolPath, publicScreenPoolPath, readScreenJson, readScreenPool, screenRecipePath } from './screen-definitions.js';

export const isScreenPoolPath = (file: string): boolean => file === publicScreenPoolPath || /^components\/archive-pool-[a-f0-9]{2}\.json$/.test(file);

export function usesScreenPool(manifest: Manifest, reader: SnapshotReader): boolean {
  const mode = manifest.extensions?.componentScreens;
  if (mode === 1 && reader.members.has(publicScreenPoolPath)) return true;
  if (mode !== undefined || reader.members.has(publicScreenPoolPath)) {
    throw new DesignError('invalid_screen_composition', 'Для проекта требуется общий пул компонентов версии 1.');
  }
  return false;
}

/** One instance per revision read. Bulk validation decodes each shared pool shard once. */
export class ProjectScreenPool {
  private readonly tables = new Map<string, Promise<Map<string, string[]>>>();
  constructor(private readonly reader: SnapshotReader) {}

  private table(path: string): Promise<Map<string, string[]>> {
    let table = this.tables.get(path);
    if (!table) {
      table = readScreenPool(this.reader, path).then(value => new Map(Object.entries(value)));
      this.tables.set(path, table);
    }
    return table;
  }

  async recipe(entrypoint: string): Promise<ScreenRecipe> {
    if (isEmptySketchRecipe(this.reader, entrypoint)) return { schemaVersion: 1, body: [] };
    return parseScreenRecipe(await readScreenJson(this.reader, screenRecipePath(entrypoint)));
  }

  private async definitions(recipe: ScreenRecipe) {
    const publicPool = await this.table(publicScreenPoolPath);
    const ids = screenComponentIds(recipe);
    const archiveIds = [...ids].filter(id => !publicPool.has(id));
    const byShard = new Map<string, string[]>();
    for (const id of archiveIds) {
      const path = archivedScreenPoolPath(id);
      const ids = byShard.get(path);
      if (ids) ids.push(id);
      else byShard.set(path, [id]);
    }
    const archived = new Map<string, string[]>();
    for (const [file, ids] of byShard) {
      const table = await this.table(file);
      for (const id of ids) {
        const parts = table.get(id);
        if (parts) archived.set(id, parts);
      }
    }
    const dependencies = [publicScreenPoolPath, ...byShard.keys()];
    if (this.reader.members.has(SCREEN_CONSTANTS_PATH)) dependencies.push(SCREEN_CONSTANTS_PATH);
    return { definition: (id: string) => publicPool.get(id) ?? archived.get(id), archiveIds, dependencies };
  }

  async assemble(recipe: ScreenRecipe) {
    if (!recipe.body.length) return { html: emptySketchHtml, archiveIds: [], dependencies: [] };
    const { definition, archiveIds, dependencies } = await this.definitions(recipe);
    return { html: renderScreen(recipe, definition), archiveIds, dependencies };
  }

  async verify(board: Artboard, { traceText = false } = {}) {
    const { path: filename, kind } = board.entrypoint;
    if (kind !== 'html') throw new DesignError('invalid_screen_composition', 'Макет должен собираться из общего пула.', { targetId: board.id });
    const recipe = await this.recipe(filename);
    if (recipe.body.length === 0) {
      if (!isEmptySketch(this.reader, filename)) throw new DesignError('screen_output_mismatch', 'Empty sketch HTML differs from its generated source', { path: filename });
      return { dependencies: [screenRecipePath(filename)], archiveIds: [], textSource: undefined };
    }
    const { definition, archiveIds, dependencies } = await this.definitions(recipe);
    const textSource = traceText ? traceScreenText(recipe, definition) : undefined;
    const html = textSource?.html ?? renderScreen(recipe, definition);
    if (!archiveIds.length) validatePublicScreenLayout(recipe);
    const output = board.recipeSourceDirectory
      ? rebaseScreenHtml(html, board.recipeSourceDirectory, path.posix.dirname(filename)) : html;
    if (this.reader.members.get(filename)?.hash !== hashBytes(output)) {
      throw new DesignError('screen_output_mismatch', 'HTML макета расходится с композицией. Пересоберите макет из общего пула.', { path: filename, targetId: board.id });
    }
    return { dependencies: [...dependencies, screenRecipePath(filename)], archiveIds, textSource: textSource && { ...textSource, html: output } };
  }
}
