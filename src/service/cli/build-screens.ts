import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parse as parseCss } from 'postcss';
import type { SnapshotReader } from '../../contracts/project-read.types.js';
import type { DesignSystemRef } from '../../contracts/project.js';
import { CSS_TEMPLATE_SUFFIX, parseScreenStylesheet, resolveScreenConstants, SCREEN_CONSTANTS_PATH } from '../../contracts/screen-constants.js';
import { validatePublicScreenLayout } from '../../contracts/screen-layout.js';
import { screenDocumentId } from '../../contracts/screen-palette.js';
import { BuildFiles, buildErrorMessage, scanTemplateInventory, isArchive, isRecipe, validatePaletteStylesheets } from '../../project/component-screen-inputs.js';
import { assertScreenOutputsReadable, type OutputChange, prepareScreenPlanCheck, writeScreenOutputs } from '../../project/component-screen-writes.js';
import { rebaseScreenHtml } from '../../project/artboard-source.js';
import { DesignSystemsRegistry, validateDesignSystemRoot } from '../../project/design-systems.js';
import { designWorkspace } from '../../project/design-workspace.js';
import { hashBytes } from '../../project/paths.js';
import { archivedScreenPoolPath, publicScreenPoolPath, readScreenConstants, readScreenJson, readScreenPool, screenRecipePath } from '../../project/screen-definitions.js';
import { isScreenPoolPath, ProjectScreenPool, usesScreenPool } from '../../project/screen-pool.js';
import { readSnapshotTopology } from '../../project/snapshot-topology.js';

const recipeSuffix = screenRecipePath('');
const htmlPath = /\.html?$/iu;
const usage = 'Usage: helpra-design build-screens [--check] [--overwrite-preserved] [--state-dir DIR] [--design-system-root DIR] <portable-project-directory>\n' +
  '  --overwrite-preserved  Replace protected outputs where the current templates generate different bytes.';

interface DesignSystemOptions {
  stateDir?: string;
  designSystemRoot?: string;
}

async function resolveDesignSystemRoot(ref: DesignSystemRef | undefined, options: DesignSystemOptions): Promise<string | undefined> {
  if (!ref) return undefined;
  if (options.designSystemRoot !== undefined) {
    return (await validateDesignSystemRoot(options.designSystemRoot, ref.systemId)).rootPath;
  }
  const registry = new DesignSystemsRegistry(designWorkspace(options.stateDir).root);
  await registry.load();
  return (await registry.resolveForProject(ref)).rootPath;
}

async function withSource<T>(file: string, read: () => Promise<T>): Promise<T> {
  try { return await read(); } catch (error) { throw new Error(`${file}: ${buildErrorMessage(error)}`, { cause: error }); }
}

function isInRoots(file: string, roots: readonly string[]): boolean {
  return roots.some(root => file === root || file.startsWith(`${root}/`));
}

async function validatePools(reader: SnapshotReader, shards: readonly string[]): Promise<void> {
  const official = await withSource(publicScreenPoolPath, () => readScreenPool(reader, publicScreenPoolPath));
  for (const shard of shards) {
    if (!isScreenPoolPath(shard)) throw new Error(`${shard}: Invalid archive shard name`);
    await withSource(shard, async () => {
      for (const id of Object.keys(await readScreenPool(reader, shard))) {
        if (Object.hasOwn(official, id) || archivedScreenPoolPath(id) !== shard) {
          throw new Error(`Duplicate or misplaced archive component: ${id}`);
        }
      }
    });
  }
}

async function buildPlan(root: string, designSystemOptions: DesignSystemOptions) {
  const files = new BuildFiles(root);
  const { manifest, topology } = await readSnapshotTopology(files);
  const roots = [...new Set([manifest.components, ...manifest.sourceRoots, ...manifest.assetRoots])];
  const { templates: discovered } = await scanTemplateInventory(root, roots);
  const recipes = new Set(discovered.filter(isRecipe));
  const sourceDirectories = new Map<string, string>();
  const templates = discovered.filter(file => !isRecipe(file) && !isArchive(file));
  for (const { path: descriptor, value: { entrypoint, recipeSourceDirectory } } of topology.artboards) {
    const recipe = screenRecipePath(entrypoint.path);
    if (entrypoint.kind !== 'html' || !htmlPath.test(entrypoint.path) || !isInRoots(recipe, roots)) {
      throw new Error(`${descriptor}: Expected an HTML entrypoint with a recipe in a declared source root`);
    }
    if (recipeSourceDirectory) {
      const previous = sourceDirectories.get(entrypoint.path);
      if (previous && previous !== recipeSourceDirectory) throw new Error(`${descriptor}: Inconsistent fork source directory`);
      sourceDirectories.set(entrypoint.path, recipeSourceDirectory);
    }
    recipes.add(recipe);
  }

  const reader = await files.reader([...new Set([publicScreenPoolPath, SCREEN_CONSTANTS_PATH, ...discovered, ...recipes])].sort());
  if (!await withSource(publicScreenPoolPath, async () => usesScreenPool(manifest, reader))) {
    throw new Error('This project does not use the screen component pool');
  }
  const constants = await withSource(SCREEN_CONSTANTS_PATH, async () => {
    const constants = await readScreenConstants(reader);
    for (const id of Object.keys(constants)) resolveScreenConstants(`[[hd-token:${id}]]`, constants);
    return constants;
  });
  await validatePools(reader, discovered.filter(isArchive));

  const pool = new ProjectScreenPool(reader);
  const changes: OutputChange[] = [];
  async function output(file: string, content: string): Promise<void> {
    if (isInRoots(file, ['.system', 'design-system', 'exports'])) {
      throw new Error(`${file}: Cannot materialize a screen output in a protected project directory`);
    }
    const before = await files.captureOutput(file);
    if (before?.hash !== hashBytes(content)) changes.push({ path: file, before, content });
  }
  for (const recipeFile of [...recipes].sort()) {
    const file = recipeFile.slice(0, -recipeSuffix.length);
    if (!htmlPath.test(file)) throw new Error(`${recipeFile}: Expected a sibling HTML entrypoint`);
    await withSource(recipeFile, async () => {
      const recipe = await pool.recipe(file);
      const { html, archiveIds } = await pool.assemble(recipe);
      const wrapper = recipe.body[0];
      if (typeof wrapper === 'object' && wrapper.use === screenDocumentId && archiveIds.length) {
        throw new Error(`A new palette screen cannot use archive components: ${archiveIds.join(', ')}`);
      }
      if (!archiveIds.length && recipe.body.length) validatePublicScreenLayout(recipe);
      const source = sourceDirectories.get(file);
      await output(file, source ? rebaseScreenHtml(html, source, path.posix.dirname(file)) : html);
    });
  }
  const generatedStylesheets = new Set<string>();
  for (const template of templates) {
    await withSource(template, async () => {
      const css = resolveScreenConstants(parseScreenStylesheet(await readScreenJson(reader, template)), constants);
      parseCss(css, { from: template });
      const file = template.slice(0, -CSS_TEMPLATE_SUFFIX.length);
      await output(file, css);
      generatedStylesheets.add(file);
    });
  }
  const palettePath = `${manifest.components}/screen-palette.json`;
  await withSource(palettePath, () => validatePaletteStylesheets(files, palettePath, generatedStylesheets,
    () => resolveDesignSystemRoot(manifest.designSystemRef, designSystemOptions)));
  async function verifyInventory(): Promise<() => void> {
    const { templates: current, assertUnchanged } = await scanTemplateInventory(root, roots);
    if (current.length !== discovered.length || current.some((file, index) => file !== discovered[index])) {
      throw new Error('Project template inventory changed while preparing the build. Run again.');
    }
    return assertUnchanged;
  }
  return { files, changes, templates: recipes.size + templates.length, verifyInventory };
}

async function buildScreens(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      'overwrite-preserved': { type: 'boolean' },
      'state-dir': { type: 'string' }, 'design-system-root': { type: 'string' },
    },
    allowPositionals: true,
  });
  if (values.help) { console.log(usage); return; }
  const [project] = positionals;
  if (positionals.length !== 1 || !project) throw new Error(usage);
  const location = path.resolve(project);
  if (!(await lstat(location)).isDirectory()) throw new Error('Expected a portable project directory');
  const root = await realpath(location);
  const plan = () => buildPlan(root, {
    stateDir: values['state-dir'], designSystemRoot: values['design-system-root'],
  });
  if (values.check) {
    await assertScreenOutputsReadable(root);
    const prepared = await plan();
    const { changes, templates } = prepared;
    const verify = await prepareScreenPlanCheck(prepared);
    await assertScreenOutputsReadable(root);
    verify();
    for (const { path } of changes) console.log(path);
    console.log(changes.length ? `${changes.length} stale output(s)` : `${templates} current output(s)`);
    if (changes.length) process.exitCode = 1;
    return;
  }
  const { changes } = await writeScreenOutputs(root, plan, { overwritePreserved: values['overwrite-preserved'] });
  for (const { path } of changes) console.log(path);
  console.log(`${changes.length} rebuilt output(s)`);
}

export async function buildScreensCommand(args: string[]): Promise<void> {
  try {
    await buildScreens(args);
  } catch (error) {
    console.error(buildErrorMessage(error));
    process.exitCode = 1;
  }
}
