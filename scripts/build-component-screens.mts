import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parse as parseCss } from 'postcss';
import type { SnapshotReader } from '../src/contracts/project-read.types.js';
import type { DesignSystemRef } from '../src/contracts/project.js';
import { CSS_TEMPLATE_SUFFIX, parseScreenStylesheet, resolveScreenConstants, SCREEN_CONSTANTS_PATH } from '../src/contracts/screen-constants.js';
import { validatePublicScreenLayout } from '../src/contracts/screen-layout.js';
import { screenDocumentId } from '../src/contracts/screen-palette.js';
import { BuildFiles, buildErrorMessage, discoverTemplates, isArchive, isRecipe, validatePaletteStylesheets } from './component-screen-inputs.mjs';
import { type OutputChange, writeScreenOutputs } from './component-screen-writes.mjs';
import { rebaseScreenHtml } from '../src/project/artboard-source.js';
import { DesignSystemsRegistry, validateDesignSystemRoot } from '../src/project/design-systems.js';
import { designWorkspace } from '../src/project/design-workspace.js';
import { hashBytes } from '../src/project/paths.js';
import { archivedScreenPoolPath, publicScreenPoolPath, readScreenConstants, readScreenJson, readScreenPool, screenRecipePath } from '../src/project/screen-definitions.js';
import { isScreenPoolPath, ProjectScreenPool, usesScreenPool } from '../src/project/screen-pool.js';
import { readSnapshotTopology } from '../src/project/snapshot-topology.js';

const recipeSuffix = screenRecipePath('');
const htmlPath = /\.html?$/iu;
const usage = 'Usage: npm exec -- tsx scripts/build-component-screens.mts [--check] [--state-dir DIR] [--design-system-root DIR] <portable-project-directory>';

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
  const discovered = await discoverTemplates(root, roots);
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
    const before = await files.capture(file);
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
  return { files, changes, templates: recipes.size + templates.length, roots, discovered };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      'state-dir': { type: 'string' }, 'design-system-root': { type: 'string' },
    },
    allowPositionals: true,
  });
  if (values.help) { console.log(usage); return; }
  const [project] = positionals;
  if (positionals.length !== 1 || !project) throw new Error(usage);
  const root = await realpath(path.resolve(project));
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected a portable project directory');
  const { files, changes, templates, roots, discovered } = await buildPlan(root, {
    stateDir: values['state-dir'], designSystemRoot: values['design-system-root'],
  });
  if (values.check) {
    for (const { path } of changes) console.log(path);
    console.log(changes.length ? `${changes.length} stale output(s)` : `${templates} current output(s)`);
    if (changes.length) process.exitCode = 1;
    return;
  }
  await writeScreenOutputs(files, changes, async () => {
    const current = await discoverTemplates(root, roots);
    if (current.length !== discovered.length || current.some((file, index) => file !== discovered[index])) {
      throw new Error('Project template inventory changed while preparing the build. Run again.');
    }
  });
  for (const { path } of changes) console.log(path);
  console.log(`${changes.length} rebuilt output(s)`);
}

try {
  await main();
} catch (error) {
  console.error(buildErrorMessage(error));
  process.exitCode = 1;
}
