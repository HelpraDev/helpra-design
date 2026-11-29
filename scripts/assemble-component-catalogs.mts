import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { z } from 'zod';
import { idSchema, relativePathSchema } from '../src/contracts/common.js';
import { artboardSchema, type Manifest } from '../src/contracts/project.js';
import { SCREEN_CONSTANTS_PATH } from '../src/contracts/screen-constants.js';
import { publicScreenPool, screenFontStylesName } from '../src/contracts/screen-palette.js';
import { defaultScreenConstants } from '../src/contracts/screen-palette-constants.js';
import { seededScreenPool } from '../src/contracts/screen-palette-seed.js';
import { parseScreenRecipe, renderScreen } from '../src/contracts/screen-recipe.js';
import { workspaceScreenId, workspaceScreenName } from '../src/contracts/screen-workspace-template.js';
import { loadProject } from '../src/project/format.js';
import { isMissing, jsonText, readProjectBytes } from '../src/project/paths.js';
import { scanRevision } from '../src/project/revisions.js';
import { archivedScreenPoolPath, publicScreenPoolPath, readScreenConstants, readScreenPool, screenRecipePath } from '../src/project/screen-definitions.js';
import { screenFontStyles } from '../src/project/screen-fonts.js';
import { verifyProjectScreens } from '../src/project/screen-policy.js';
import { isScreenStylesheetTemplate } from '../src/project/screen-styles.js';
import { createSnapshotReader } from '../src/project/snapshot-reader.js';
import { applyWorkspaceScreens, collectUses, mergeDefinition, type Definition, type RecipeEntry, type WorkspaceReport } from './component-catalog-recipes.mjs';
import { tokenizeComponentCatalog } from './tokenize-component-catalog.mjs';

const unitsByProject = {
  Business: ['accounts', 'admin', 'analytics', 'chats', 'home', 'inbox', 'knowledge', 'mail', 'motion', 'public', 'settings'],
  Works: ['works-mvp', 'works-sketch', 'works-v2'],
  Workshop: ['workshop'],
};
const projectName = z.enum(['Business', 'Works', 'Workshop']);
type ProjectName = z.infer<typeof projectName>;
const boardKey = z.object({ project: projectName, id: idSchema, entrypoint: relativePathSchema });
const boardList = z.array(boardKey.extend({ descriptor: relativePathSchema }));
const componentId = z.string().min(1).max(256);
const partsSchema = z.array(z.string()).min(1);
const componentReport = z.object({
  id: componentId, name: z.string().trim().min(1), slots: z.number().int().nonnegative(), occurrences: z.number().int().positive(),
});
const unitReport = z.object({
  schemaVersion: z.literal(1),
  boards: z.array(boardKey.extend({
    recipe: relativePathSchema, roundTrip: z.literal(true), bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u), components: z.number().int().positive(),
  })),
  skipped: z.tuple([]),
  components: z.array(componentReport),
});
const unitRules = z.array(z.object({ selector: z.string().min(1), name: z.string().trim().min(1) }));
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const manifestPath = 'design.manifest.json';
const reportPath = 'assembly-report.json';
const tokenReportPath = 'tokenization-report.json';
const htmlFile = /\.html?$/iu;

type BoardIndex = z.infer<typeof boardList>[number];
type Artboard = z.infer<typeof artboardSchema>;
interface TopologyBoard { descriptor: string; value: Artboard }
interface Catalog {
  project: ProjectName;
  root: string;
  manifest: Manifest;
  boards: Map<string, TopologyBoard>;
  covered: Set<string>;
  definitions: Map<string, Definition>;
  recipes: Map<string, RecipeEntry>;
  overlayFiles: string[];
}

function requireAssembly(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function digest(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sortedEntries<T>(entries: ReadonlyMap<string, T>): [string, T][] {
  return [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
}

function requireSameKeys(actual: ReadonlySet<string>, expected: ReadonlySet<string>, label: string): void {
  const missing = [...expected].filter(key => !actual.has(key));
  const extra = [...actual].filter(key => !expected.has(key));
  requireAssembly(!missing.length && !extra.length,
    `${label}: missing ${missing.length} [${missing.slice(0, 5)}], extra ${extra.length} [${extra.slice(0, 5)}]`);
}

function uniqueById<T extends { id: string }>(list: T[], label: string): Map<string, T> {
  const map = new Map<string, T>();
  for (const entry of list) {
    requireAssembly(!map.has(entry.id), `Duplicate ${label} ID: ${entry.id}`);
    map.set(entry.id, entry);
  }
  return map;
}

async function readJson<T>(root: string, relative: string, schema: z.ZodType<T>): Promise<T> {
  try {
    return schema.parse(JSON.parse(utf8.decode(await readProjectBytes(root, relative))));
  } catch (error) {
    throw new Error(`${relative}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

async function readPool(root: string): Promise<Map<string, string[]>> {
  const source = utf8.decode(await readProjectBytes(root, 'pool.json'));
  const pool: unknown = JSON.parse(source);
  requireAssembly(typeof pool === 'object' && pool !== null && !Array.isArray(pool), 'pool.json must contain a component map');
  const entries = new Map(Object.entries(pool).map(([id, parts]) => [componentId.parse(id), partsSchema.parse(parts)]));
  // A valid pool has keys only at its top level. Count them before JSON.parse can hide duplicates.
  const keys = [...source.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?/gsu)].filter(token => token[1]);
  requireAssembly(keys.length === entries.size, 'Duplicate component key in pool.json');
  return entries;
}

async function* tree(root: string, include: (relative: string) => boolean, prefix = ''): AsyncGenerator<{ relative: string; directory: boolean }> {
  for (const name of (await readdir(path.join(root, prefix))).sort()) {
    const relative = prefix ? `${prefix}/${name}` : name;
    if (!include(relative)) continue;
    const stat = await lstat(path.join(root, relative));
    requireAssembly(stat.isFile() || stat.isDirectory(), `Expected an ordinary file or directory: ${relative}`);
    const directory = stat.isDirectory();
    yield { relative, directory };
    if (directory) yield* tree(root, include, relative);
  }
}

async function directoryAt(root: string, relative: string): Promise<string> {
  const result = path.join(root, relative);
  requireAssembly(await realpath(result) === result && (await lstat(result)).isDirectory(), `Invalid directory: ${relative}`);
  return result;
}

async function copySnapshot(from: string, to: string): Promise<void> {
  await mkdir(to);
  const include = (file: string): boolean => file !== '.git' && (!file.startsWith('.system/') ||
    file === '.system/review' || file.startsWith('.system/review/'));
  for await (const { relative, directory } of tree(from, include)) {
    const target = path.join(to, relative);
    if (directory) await mkdir(target);
    else await copyFile(path.join(from, relative), target);
  }
}

async function writeJson(root: string, relative: string, value: unknown, flag = 'wx'): Promise<void> {
  await writeFile(path.join(root, relative), jsonText(value), { flag });
}

function matchInventory(inventory: Map<string, BoardIndex>, catalog: Catalog): void {
  for (const row of inventory.values()) {
    const board = catalog.boards.get(row.id);
    requireAssembly(row.project === catalog.project && board?.descriptor === row.descriptor && board.value.entrypoint.path === row.entrypoint,
      `Invalid inventory row: ${row.project}/${row.id} (${row.descriptor}, ${row.entrypoint})`);
  }
}

async function applyWorkshopOverlay(unit: string, catalog: Catalog, original: Map<string, BoardIndex>): Promise<Map<string, BoardIndex>> {
  const converted = uniqueById(await readJson(unit, 'html-boards.json', boardList), 'Workshop overlay board');
  requireSameKeys(new Set(converted.keys()), new Set(original.keys()), 'Workshop overlay board coverage');
  const overlay = await directoryAt(unit, 'overlay/Workshop');
  const allowedDescriptors = new Set<string>();
  const entrypoints = new Set<string>();
  for (const row of converted.values()) {
    const board = catalog.boards.get(row.id);
    requireAssembly(row.project === 'Workshop' && board?.descriptor === row.descriptor && htmlFile.test(row.entrypoint)
      && catalog.manifest.sourceRoots.some(root => row.entrypoint.startsWith(`${root}/`)), `Invalid Workshop overlay row: ${row.id}`);
    entrypoints.add(row.entrypoint);
    if (board.value.entrypoint.kind === 'html') {
      requireAssembly(board.value.entrypoint.path === row.entrypoint, `Unexpected change to HTML entrypoint: ${row.id}`);
      continue;
    }
    const replacement = await readJson(overlay, row.descriptor, artboardSchema);
    requireAssembly(isDeepStrictEqual(replacement, { ...board.value, entrypoint: { kind: 'html', path: row.entrypoint } }),
      `Workshop overlay changes fields beyond the approved entrypoint: ${row.id}`);
    allowedDescriptors.add(row.descriptor);
    catalog.boards.set(row.id, { descriptor: row.descriptor, value: replacement });
  }
  for await (const { directory, relative } of tree(overlay, () => true)) {
    if (directory) continue;
    const target = path.join(catalog.root, relative);
    const newSourceAsset = [...catalog.manifest.sourceRoots, ...catalog.manifest.assetRoots]
      .some(root => relative.startsWith(`${root}/`)) && !htmlFile.test(relative);
    const knownReplacement = allowedDescriptors.has(relative) || entrypoints.has(relative);
    requireAssembly(knownReplacement || newSourceAsset, `Unexpected Workshop overlay file: ${relative}`);
    await mkdir(path.dirname(target), { recursive: true });
    if (!knownReplacement) {
      const existing = await lstat(target).catch((error: unknown) => { if (!isMissing(error)) throw error; });
      requireAssembly(!existing, `Workshop overlay cannot replace preserved source: ${relative}`);
    }
    await writeFile(target, await readProjectBytes(overlay, relative), { flag: knownReplacement ? 'w' : 'wx' });
    catalog.overlayFiles.push(relative);
  }
  return converted;
}

async function readRecipe(catalog: Catalog, unit: string, entrypoint: string, pool: Map<string, string[]>): Promise<RecipeEntry> {
  const relative = `recipes/${screenRecipePath(entrypoint)}`;
  try {
    const recipe = parseScreenRecipe(JSON.parse(utf8.decode(await readProjectBytes(unit, relative))));
    const bytes = await readProjectBytes(catalog.root, entrypoint);
    const rendered = renderScreen(recipe, id => pool.get(id));
    requireAssembly(Buffer.from(rendered).equals(bytes), `HTML round-trip mismatch: ${entrypoint}`);
    return { recipe, uses: collectUses(recipe.body), sha256: digest(bytes), bytes: bytes.length };
  } catch (error) {
    throw new Error(`${relative}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

async function verifyUnit(catalog: Catalog, unit: string, inventory: Map<string, BoardIndex>, pool: Map<string, string[]>, report: z.infer<typeof unitReport>): Promise<void> {
  const reports = uniqueById(report.boards, 'reported board');
  requireSameKeys(new Set(reports.keys()), new Set(inventory.keys()), 'Reported board coverage');
  const recipePaths = new Set<string>();
  const sources = new Map<string, RecipeEntry>();
  const occurrences = new Map<string, number>();
  for (const row of inventory.values()) {
    const verification = reports.get(row.id);
    const board = catalog.boards.get(row.id);
    requireAssembly(verification?.project === row.project && verification.entrypoint === row.entrypoint &&
      verification.recipe === `recipes/${screenRecipePath(row.entrypoint)}` && board?.value.entrypoint.kind === 'html' && htmlFile.test(row.entrypoint),
    `Incompatible HTML report for ${row.project}/${row.id}`);
    recipePaths.add(verification.recipe);
    let source = sources.get(row.entrypoint);
    if (!source) {
      source = await readRecipe(catalog, unit, row.entrypoint, pool);
      sources.set(row.entrypoint, source);
      for (const [id, count] of source.uses) occurrences.set(id, (occurrences.get(id) ?? 0) + count);
      const existing = catalog.recipes.get(row.entrypoint);
      requireAssembly(!existing || isDeepStrictEqual(existing.recipe, source.recipe), `Conflicting recipes for ${row.entrypoint}`);
      catalog.recipes.set(row.entrypoint, source);
    }
    requireAssembly(verification.sha256 === source.sha256 && verification.components === source.uses.size &&
      verification.bytes === source.bytes,
    `Stale or inconsistent report for ${row.project}/${row.id}`);
  }
  const recipeRoot = path.join(unit, 'recipes');
  const files = new Set<string>();
  if (recipePaths.size || await lstat(recipeRoot).catch((error: unknown) => { if (!isMissing(error)) throw error; })) {
    await directoryAt(unit, 'recipes');
    for await (const { relative, directory } of tree(recipeRoot, () => true)) {
      if (!directory) files.add(`recipes/${relative}`);
    }
  }
  requireSameKeys(files, recipePaths, 'Recipe file coverage');
  requireSameKeys(new Set(occurrences.keys()), new Set(pool.keys()), 'Used component coverage');
  for (const component of report.components) {
    requireAssembly(component.occurrences === occurrences.get(component.id), `Incorrect occurrence count for ${component.id}`);
  }
}

async function mergeUnit(migrationRoot: string, catalog: Catalog, name: string, global: Map<string, Definition>): Promise<void> {
  try {
    const unit = await directoryAt(migrationRoot, `units/${name}`);
    const original = uniqueById(await readJson(unit, 'boards.json', boardList), 'inventory board');
    matchInventory(original, catalog);
    const inventory = catalog.project === 'Workshop' ? await applyWorkshopOverlay(unit, catalog, original) : original;
    for (const id of inventory.keys()) {
      requireAssembly(!catalog.covered.has(id), `Duplicate catalog board: ${catalog.project}/${id}`);
      catalog.covered.add(id);
    }
    const report = await readJson(unit, 'report.json', unitReport);
    const rules = new Set((await readJson(unit, 'rules.json', unitRules)).map(rule => rule.name));
    const pool = await readPool(unit);
    const components = uniqueById(report.components, 'reported component');
    requireSameKeys(new Set(components.keys()), new Set(pool.keys()), 'Reported component coverage');
    for (const [id, parts] of pool) {
      const component = components.get(id);
      requireAssembly(component?.slots === parts.length - 1, `Incorrect slot count for ${id}`);
      const definition = { name: component.name, parts, domain: rules.has(component.name) };
      mergeDefinition(global, id, definition);
      mergeDefinition(catalog.definitions, id, definition);
    }
    await verifyUnit(catalog, unit, inventory, pool, report);
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function summarizeReuse(uses: ReadonlyMap<string, string[]>, definitions: ReadonlyMap<string, Definition>) {
  return sortedEntries(uses).flatMap(([id, entrypoints]) => {
    const definition = definitions.get(id);
    return entrypoints.length > 1 && definition?.domain
      ? [{ id, name: definition.name, distinctEntrypoints: entrypoints.length, examples: entrypoints.slice(0, 2) }]
      : [];
  });
}

async function installPaletteStyles(catalog: Catalog, content: string): Promise<string> {
  for (const root of catalog.manifest.sourceRoots) {
    if (!(await lstat(path.join(catalog.root, root))).isDirectory()) continue;
    const relative = path.posix.join(root, 'screens', screenFontStylesName);
    const target = path.join(catalog.root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, { flag: 'wx' });
    return relative;
  }
  throw new Error(`${catalog.project}: authoring requires a source directory`);
}

async function materialHashes(root: string, definitions: ReadonlySet<string>): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for await (const { relative, directory } of tree(root, () => true)) {
    if (!directory && !definitions.has(relative)) hashes.set(relative, digest(await readProjectBytes(root, relative, true)));
  }
  return hashes;
}

async function finishCatalog(catalog: Catalog, publicPool: Map<string, Definition>, fonts: string, globalUses: Map<string, string[]>, workspaceScreens: WorkspaceReport) {
  const shards = new Map<string, Map<string, string[]>>();
  const generated = [publicScreenPoolPath, SCREEN_CONSTANTS_PATH, await installPaletteStyles(catalog, fonts)];
  await writeJson(catalog.root, publicScreenPoolPath, seededScreenPool);
  await writeJson(catalog.root, SCREEN_CONSTANTS_PATH, defaultScreenConstants);
  for (const [id, definition] of sortedEntries(catalog.definitions)) {
    if (publicPool.has(id)) continue;
    const relative = archivedScreenPoolPath(id);
    const shard = shards.get(relative) ?? new Map<string, string[]>();
    shard.set(id, definition.parts);
    shards.set(relative, shard);
  }
  for (const [relative, shard] of sortedEntries(shards)) {
    await writeJson(catalog.root, relative, Object.fromEntries(shard));
    generated.push(relative);
  }
  const uses = new Map<string, string[]>();
  for (const [entrypoint, source] of sortedEntries(catalog.recipes)) {
    const relative = screenRecipePath(entrypoint);
    await writeJson(catalog.root, relative, source.recipe);
    generated.push(relative);
    for (const id of source.uses.keys()) {
      const entrypoints = uses.get(id) ?? [];
      entrypoints.push(entrypoint);
      uses.set(id, entrypoints);
      const all = globalUses.get(id) ?? [];
      all.push(`${catalog.project}/${entrypoint}`);
      globalUses.set(id, all);
    }
  }
  const manifest = { ...catalog.manifest, extensions: { ...catalog.manifest.extensions, componentScreens: 1 } };
  await writeJson(catalog.root, manifestPath, manifest, 'w');
  const definitions = new Set([publicScreenPoolPath, SCREEN_CONSTANTS_PATH, ...shards.keys()]);
  const preserved = await materialHashes(catalog.root, definitions);
  // The tokenizer may rewrite definitions and add CSS sidecars. Materialized sources stay byte exact.
  const tokenization = await tokenizeComponentCatalog(catalog.root);
  const material = await materialHashes(catalog.root, definitions);
  for (const [relative, hash] of preserved) {
    requireAssembly(material.get(relative) === hash, `${catalog.project}: material changed during tokenization: ${relative}`);
  }
  const sidecars = [...material.keys()].filter(isScreenStylesheetTemplate);
  const additions = [...material.keys()].filter(file => !preserved.has(file));
  requireAssembly(additions.every(isScreenStylesheetTemplate), `${catalog.project}: unexpected tokenizer outputs: ${additions.join(', ')}`);
  generated.push(...additions);
  const revision = await scanRevision(catalog.root, manifest);
  const indexed = new Set(revision.files.map(file => file.path));
  requireAssembly([...generated, ...sidecars].every(file => indexed.has(file)),
    `${catalog.project}: generated files or CSS sidecars are missing from the editor source inventory`);
  const reader = createSnapshotReader(catalog.root, { ...revision, available: false });
  const constants = await readScreenConstants(reader);
  requireAssembly(Object.entries(defaultScreenConstants).every(([id, value]) => constants[id] === value),
    `${catalog.project}: seeded screen constants changed during tokenization`);
  requireAssembly(tokenization.projectId === manifest.projectId && tokenization.artboards === catalog.boards.size
    && tokenization.htmlEntrypoints === catalog.recipes.size && tokenization.poolFiles === shards.size + 1
    && tokenization.stylesheets === sidecars.length && tokenization.constants === Object.keys(constants).length,
  `${catalog.project}: tokenization report does not match the staged project`);
  const renderedPool = await readScreenPool(reader, publicScreenPoolPath);
  requireAssembly(isDeepStrictEqual({ ...renderedPool }, publicScreenPool),
    `${catalog.project}: public palette does not round-trip`);
  for (const [relative, archive] of shards) {
    const expanded = await readScreenPool(reader, relative);
    requireAssembly(isDeepStrictEqual({ ...expanded }, Object.fromEntries(archive)),
      `${catalog.project}: archive definitions do not round-trip: ${relative}`);
  }
  await verifyProjectScreens(reader, manifest, (await loadProject(catalog.root)).topology);
  const themes: Record<string, number> = { light: 0, dark: 0 };
  for (const { value } of catalog.boards.values()) themes[value.theme] = (themes[value.theme] ?? 0) + 1;
  const files = material.size + definitions.size;
  const reviewFiles = [...material.keys()].filter(file => file.startsWith('.system/review/')).length;
  const reusedDomainComponents = summarizeReuse(uses, catalog.definitions);
  const project = {
    project: catalog.project, projectId: manifest.projectId, contentRevision: revision.contentRevision,
    boards: catalog.boards.size, themes, htmlEntrypoints: catalog.recipes.size,
    files, sourceFiles: revision.files.length, reviewFiles, cssSidecars: sidecars.length,
    constants: Object.keys(constants).length,
    generatedFiles: generated.length, overlayFiles: catalog.overlayFiles,
    archiveShards: shards.size, archiveComponents: [...shards.values()].reduce((sum, shard) => sum + shard.size, 0),
    publicComponents: publicPool.size, reusedDomainComponentCount: reusedDomainComponents.length, reusedDomainComponents, workspaceScreens,
  };
  return { project, tokenization };
}

async function fingerprint(root: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const { relative, directory } of tree(root, () => true)) {
    hash.update(JSON.stringify([relative, directory ? null : digest(await readProjectBytes(root, relative, true))]));
  }
  return hash.digest('hex');
}

async function install(staged: string, output: string): Promise<'created' | 'identical'> {
  const stat = await lstat(output).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  if (stat) return compareAssembly(staged, output);
  try {
    await rename(staged, output);
    return 'created';
  } catch (error) {
    const collision = error instanceof Error && 'code' in error &&
      (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || (process.platform === 'win32' && error.code === 'EPERM'));
    if (!collision) throw error;
    const current = await lstat(output).catch((failure: unknown) => { if (!isMissing(failure)) throw failure; });
    if (!current) throw error;
    return compareAssembly(staged, output);
  }
}

async function compareAssembly(staged: string, output: string): Promise<'identical'> {
  requireAssembly((await lstat(output)).isDirectory(), 'output must be an ordinary directory');
  requireAssembly(await fingerprint(staged) === await fingerprint(output),
    'Existing output differs from this assembly; preserve it separately before assembling a replacement');
  return 'identical';
}

export async function assembleComponentCatalogs(root: string, destination = 'output') {
  const migrationRoot = await realpath(root);
  const refreshed = path.basename(migrationRoot) === 'current-inputs';
  const outputParent = refreshed ? path.dirname(migrationRoot) : migrationRoot;
  const destinations = refreshed ? ['prepared-final'] : ['output', 'prepared'];
  const output = path.basename(destination) === destination
    ? path.join(outputParent, destination) : path.resolve(destination);
  requireAssembly(path.dirname(output) === outputParent && destinations.includes(path.basename(output)),
    `Choose an assembly destination from ${destinations.join(', ')} under ${outputParent}`);
  const publicPool = new Map(Object.entries(publicScreenPool).map(([id, parts]) => [componentId.parse(id), {
    parts: partsSchema.parse(parts), domain: id === workspaceScreenId, name: id === workspaceScreenId ? workspaceScreenName : undefined,
  }]));
  const fonts = await screenFontStyles();
  const global = new Map<string, Definition>(publicPool);
  const globalUses = new Map<string, string[]>();
  const stage = await mkdtemp(path.join(outputParent, 'assembly-stage-'));
  try {
    const projects: Awaited<ReturnType<typeof finishCatalog>>['project'][] = [];
    const tokenProjects = [];
    for (const project of projectName.options) {
      const original = await directoryAt(migrationRoot, `original/${project}`);
      const loaded = await loadProject(original);
      const staged = path.join(stage, project);
      await copySnapshot(original, staged);
      const catalog: Catalog = {
        project, root: staged, manifest: loaded.manifest, covered: new Set(), recipes: new Map(), definitions: new Map(), overlayFiles: [],
        boards: uniqueById(loaded.topology.artboards.map(({ path: descriptor, value }) => ({ id: value.id, descriptor, value })), 'original board'),
      };
      for (const unit of unitsByProject[project]) await mergeUnit(migrationRoot, catalog, unit, global);
      requireSameKeys(catalog.covered, new Set(catalog.boards.keys()), `${catalog.project} board coverage`);
      const workspaceScreens = await applyWorkspaceScreens(catalog, publicPool.get(workspaceScreenId), global);
      const finished = await finishCatalog(catalog, publicPool, fonts, globalUses, workspaceScreens);
      projects.push(finished.project);
      tokenProjects.push({ project: catalog.project, ...finished.tokenization });
    }
    const reusedDomainComponents = summarizeReuse(globalUses, global);
    const sum = (metric: 'boards' | 'htmlEntrypoints' | 'files' | 'generatedFiles' | 'cssSidecars') =>
      projects.reduce((total, project) => total + project[metric], 0);
    const totals = {
      boards: sum('boards'), htmlEntrypoints: sum('htmlEntrypoints'), files: sum('files'),
      generatedFiles: sum('generatedFiles'), cssSidecars: sum('cssSidecars'),
      reusedDomainComponents: reusedDomainComponents.length,
      workspaceScreens: {
        boards: projects.reduce((total, project) => total + project.workspaceScreens.boards, 0),
        htmlEntrypoints: projects.reduce((total, project) => total + project.workspaceScreens.htmlEntrypoints, 0),
        unfoldedHtmlEntrypoints: projects.reduce((total, project) => total + project.workspaceScreens.unfoldedHtmlEntrypoints, 0),
      },
    };
    const report = { schemaVersion: 1, projects, totals, reusedDomainComponents };
    await writeJson(stage, reportPath, report);
    await writeJson(stage, tokenReportPath, { schemaVersion: 1, projects: tokenProjects });
    return { outcome: await install(stage, output), report };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { positionals: [root, ...extra], values } = parseArgs({ options: { output: { type: 'string' } }, allowPositionals: true });
    requireAssembly(root && !extra.length,
      'Usage: tsx scripts/assemble-component-catalogs.mts <migration-input-root> [--output <destination>]');
    const { outcome, report } = await assembleComponentCatalogs(root, values.output);
    console.log(`${outcome}: ${report.projects.map(project => `${project.project} ${project.boards} boards / ${project.htmlEntrypoints} HTML entrypoints`).join(', ')}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
