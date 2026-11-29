import type { ApplyChangesInput, Artboard, Manifest, ProjectTopology } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { DesignError } from '../contracts/common.js';
import { screenComponentIds } from '../contracts/screen-recipe.js';
import { isScreenPoolPath, ProjectScreenPool, usesScreenPool } from './screen-pool.js';
import { publicScreenPoolPath, readScreenConstants, readScreenPool, screenRecipePath } from './screen-definitions.js';
import { changedStylesheets, isScreenStylesheetTemplate, verifyScreenStylesheet } from './screen-styles.js';
import { CSS_TEMPLATE_SUFFIX, SCREEN_CONSTANTS_PATH } from '../contracts/screen-constants.js';
import { readSnapshotTopology } from './snapshot-topology.js';

export async function verifyProjectScreens(reader: SnapshotReader, manifest: Manifest, topology: ProjectTopology): Promise<void> {
  if (!usesScreenPool(manifest, reader)) return;
  const pool = new ProjectScreenPool(reader);
  for (const { path } of reader.record.files) {
    if (isScreenStylesheetTemplate(path)) await verifyScreenStylesheet(reader, path.slice(0, -CSS_TEMPLATE_SUFFIX.length));
  }
  const checked = new Set<string>();
  for (const { value: board } of topology.artboards) {
    if (checked.has(board.entrypoint.path) && board.entrypoint.kind === 'html') continue;
    await pool.verify(board);
    checked.add(board.entrypoint.path);
  }
}

export async function checkScreenTransaction(
  previous: SnapshotReader, next: SnapshotReader, manifest: Manifest, topology: ProjectTopology, input: ApplyChangesInput,
): Promise<void> {
  const wasEnabled = previous.members.has(publicScreenPoolPath);
  if (!usesScreenPool(manifest, next)) {
    if (wasEnabled) throw new DesignError('invalid_screen_composition', 'Отключение общего пула при сохранении макета недоступно.');
    return;
  }
  const changed = new Set(input.changes.map(change => change.path));
  const poolChanged = [...changed].some(file => isScreenPoolPath(file) || file === SCREEN_CONSTANTS_PATH);
  if (wasEnabled && (poolChanged || [...changed].some(isScreenStylesheetTemplate)) && input.changeScope.kind !== 'project') {
    throw new DesignError('invalid_screen_composition', 'Общие компоненты и стили меняются на уровне проекта.');
  }
  if (poolChanged) {
    if (previous.members.has(SCREEN_CONSTANTS_PATH) && !next.members.has(SCREEN_CONSTANTS_PATH)) {
      throw new DesignError('invalid_screen_composition', 'Для проекта требуется реестр общих констант.');
    }
    await readScreenConstants(next);
    for (const file of changed) {
      if (isScreenPoolPath(file) && next.members.has(file)) await readScreenPool(next, file);
    }
  }
  const pool = new ProjectScreenPool(next);
  await changedStylesheets(previous, next, changed);
  const hierarchyChanged = changed.has('design.manifest.json')
    || [...topology.canvases, ...topology.pages].some(item => changed.has(item.path));
  const oldPool = new ProjectScreenPool(previous);
  let originals: Promise<Map<string, Artboard>> | undefined;
  const previousBoards = () => originals ??= readSnapshotTopology(previous).then(({ topology: old }) =>
    new Map(old.artboards.map(item => [item.value.id, item.value])));

  let oldRecipeHashes: Set<string | undefined> | undefined;
  for (const { path, value: board } of topology.artboards) {
    const entry = board.entrypoint.path;
    const boardChanged = changed.has(entry) || changed.has(screenRecipePath(entry)) || changed.has(path);
    if (wasEnabled && !poolChanged && !boardChanged) {
      if (!hierarchyChanged || (await previousBoards()).get(board.id)?.entrypoint.path === entry) continue;
    }
    const { archiveIds } = await pool.verify(board);
    if (!wasEnabled || !archiveIds.length) continue;
    // Unchanged archive sources may be placed twice, including paired dark/light frames.
    const oldBoards = await previousBoards();
    oldRecipeHashes ??= new Set([...oldBoards.values()].map(item => previous.members.get(screenRecipePath(item.entrypoint.path))?.hash));
    const recipeHash = next.members.get(screenRecipePath(entry))?.hash;
    if (recipeHash && oldRecipeHashes.has(recipeHash)) continue;
    const oldBoard = oldBoards.get(board.id);
    const inherited = oldBoard ? screenComponentIds(await oldPool.recipe(oldBoard.entrypoint.path)) : new Set<string>();
    if (archiveIds.some(id => !inherited.has(id))) {
      throw new DesignError('invalid_screen_composition', 'Для новых элементов выберите компонент из палитры.', { targetId: board.id });
    }
  }
}
