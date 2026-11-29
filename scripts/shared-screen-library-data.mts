import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { hashSchema } from '../src/contracts/common.js';
import { manifestSchema } from '../src/contracts/project.js';
import { CSS_TEMPLATE_SUFFIX, parseScreenConstants, resolveScreenConstants, SCREEN_CONSTANTS_PATH, type ScreenConstants } from '../src/contracts/screen-constants.js';
import { publicScreenPool } from '../src/contracts/screen-palette.js';
import { parseScreenRecipe, screenComponentIds } from '../src/contracts/screen-recipe.js';
import { parseFile } from '../src/project/format.js';
import { hashBytes, jsonText, readProjectBytes, resolveProjectPath } from '../src/project/paths.js';
import { archivedScreenPoolPath, publicScreenPoolPath, screenRecipePath } from '../src/project/screen-definitions.js';
import { isScreenPoolPath } from '../src/project/screen-pool.js';
import { discoverTemplates, isArchive, isRecipe } from './component-screen-inputs.mjs';
import { readFlatTable } from './shared-screen-library-json.mjs';
import type { ProjectName } from './shared-screen-library-projects.mjs';

export const baselinePath = 'baseline.json';
const managedFile = (file: string) => file === SCREEN_CONSTANTS_PATH || isScreenPoolPath(file);
const fileHashes = z.record(z.string().refine(managedFile), hashSchema);
export const baselineSchema = z.strictObject({
  schemaVersion: z.literal(1), projects: z.strictObject({ Business: fileHashes, Works: fileHashes, Workshop: fileHashes.optional() }),
});
export type Baseline = z.infer<typeof baselineSchema>;

interface LibraryFile {
  hash: string;
  bytes: Buffer;
}
export type LibraryFiles = Map<string, LibraryFile>;
type Parts = string[];
type Pool = Map<string, Parts>;
type Table = Readonly<Record<string, string | Parts>>;
type Projection = Map<string, Table>;
export interface Library {
  publicPool: Pool;
  archive: Pool;
  constants: ScreenConstants;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const componentIdSchema = z.string().min(1).max(256);
const partsSchema = z.array(z.string()).min(1);

function parsePool(input: unknown): Record<string, Parts> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a component map');
  return Object.fromEntries(Object.entries(input).map(([id, parts]) => [componentIdSchema.parse(id), partsSchema.parse(parts)]));
}

export async function readLibraryFiles(root: string): Promise<LibraryFiles> {
  const components = 'components';
  const names = await readdir(await resolveProjectPath(root, components));
  const shards = names.map(name => `${components}/${name}`).filter(isArchive).sort();
  const files: LibraryFiles = new Map();
  for (const file of [publicScreenPoolPath, SCREEN_CONSTANTS_PATH, ...shards]) {
    if (!managedFile(file)) throw new Error(`Invalid archive shard name: ${file}`);
    try {
      const bytes = await readProjectBytes(root, file);
      files.set(file, { hash: hashBytes(bytes), bytes });
    } catch (error) {
      throw new Error(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return files;
}

export function hashes(files: LibraryFiles): Record<string, string> {
  return Object.fromEntries([...files].map(([file, { hash }]) => [file, hash]));
}

export function changedFiles(expected: Readonly<Record<string, string>>, actual: Readonly<Record<string, string>>): string[] {
  return [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter(file => expected[file] !== actual[file]);
}

function parseLibrary(files: LibraryFiles): Library {
  const publicPool: Pool = new Map();
  const archive: Pool = new Map();
  let constants: ScreenConstants = {};
  for (const [file, { bytes }] of files) {
    if (file === SCREEN_CONSTANTS_PATH) {
      constants = readFlatTable(bytes, file, parseScreenConstants);
      continue;
    }
    const table = readFlatTable(bytes, file, parsePool);
    for (const [id, parts] of Object.entries(table)) {
      if (file === publicScreenPoolPath) publicPool.set(id, parts);
      else {
        if (archivedScreenPoolPath(id) !== file) throw new Error(`${file}: misplaced archive component ${id}`);
        archive.set(id, parts);
      }
    }
  }
  return { publicPool, archive, constants };
}

export function loadSharedLibrary(files: LibraryFiles): Library {
  const library = parseLibrary(files);
  for (const id of library.publicPool.keys()) {
    if (library.archive.has(id)) throw new Error(`Component ${id} is present in both public and archive pools`);
  }
  validateTemplates(library);
  return library;
}

function validateTemplates(library: Library): void {
  const { constants } = library;
  for (const id of Object.keys(constants)) resolveScreenConstants(`[[hd-token:${id}]]`, constants);
  for (const pool of [library.publicPool, library.archive]) {
    for (const [id, parts] of pool) {
      try {
        const known = Object.hasOwn(publicScreenPool, id) ? publicScreenPool[id] : undefined;
        if (pool === library.publicPool && known && known.length !== parts.length) throw new Error('Slot count differs from the editor descriptor');
        for (const part of parts) resolveScreenConstants(part, constants);
      } catch (error) {
        throw new Error(`Component ${id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  }
}

function merge<T>(entries: Iterable<[string, T]>, project: ProjectName, union: Map<string, { project: ProjectName; value: T }>): void {
  for (const [id, value] of entries) {
    const original = union.get(id);
    if (original && !isDeepStrictEqual(original.value, value)) {
      throw new Error(`Conflicting definition of ${id} in ${original.project} and ${project}`);
    }
    if (!original) union.set(id, { project, value });
  }
}

interface LibraryInput {
  project: ProjectName;
  files: LibraryFiles;
  used?: ReadonlySet<string>;
}

export function mergeLibraries(projects: readonly LibraryInput[]): Library {
  const definitions = new Map<string, { project: ProjectName; value: Parts }>();
  const constants = new Map<string, { project: ProjectName; value: string }>();
  const publicIds = new Set<string>();
  for (const { project, files, used } of projects) {
    let library: Library;
    try { library = parseLibrary(files); } catch (error) {
      throw new Error(`${project}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    merge(library.publicPool, project, definitions);
    merge(used ? [...library.archive].filter(([id]) => used.has(id)) : library.archive, project, definitions);
    merge(Object.entries(library.constants), project, constants);
    for (const id of library.publicPool.keys()) publicIds.add(id);
  }
  const library: Library = { publicPool: new Map(), archive: new Map(), constants: Object.fromEntries([...constants].map(([id, { value }]) => [id, value])) };
  for (const [id, { value }] of definitions) (publicIds.has(id) ? library.publicPool : library.archive).set(id, value);
  for (const { project, used } of projects) {
    for (const id of used ?? []) if (!definitions.has(id)) throw new Error(`${project}: missing component ${id}`);
  }
  validateTemplates(library);
  return library;
}

export async function screenReferences(root: string): Promise<{ ids: Set<string>; outputs: string[] }> {
  const manifest = await parseFile(root, 'design.manifest.json', manifestSchema);
  const files = await discoverTemplates(root, [...new Set([manifest.components, ...manifest.sourceRoots, ...manifest.assetRoots])]);
  const ids = new Set<string>();
  const outputs: string[] = [];
  for (const file of files) {
    if (isArchive(file)) continue;
    if (!isRecipe(file)) {
      outputs.push(file.slice(0, -CSS_TEMPLATE_SUFFIX.length));
      continue;
    }
    outputs.push(file.slice(0, -screenRecipePath('').length));
    try {
      const recipe = parseScreenRecipe(JSON.parse(utf8.decode(await readProjectBytes(root, file))));
      for (const id of screenComponentIds(recipe)) ids.add(id);
    } catch (error) {
      throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return { ids, outputs };
}

export async function projectLibrary(root: string, library: Library, installed?: LibraryFiles): Promise<{ projection: Projection; outputs: string[] }> {
  const { ids, outputs } = await screenReferences(root);
  // Removing the last instance edits the recipe. Its installed definition remains until the next sync.
  if (installed) {
    for (const [file, { bytes }] of installed) {
      if (!isArchive(file)) continue;
      for (const id of Object.keys(readFlatTable(bytes, file, parsePool))) ids.add(id);
    }
  }
  return { projection: libraryProjection(library, ids), outputs };
}

export function libraryProjection(library: Library, used?: ReadonlySet<string>): Projection {
  const shards = new Map<string, Pool>();
  for (const [id, parts] of library.archive) {
    if (used && !used.has(id)) continue;
    const file = archivedScreenPoolPath(id);
    const shard = shards.get(file) ?? new Map();
    shard.set(id, parts);
    shards.set(file, shard);
  }
  const sorted = <T,>(entries: Iterable<[string, T]>) => Object.fromEntries([...entries].sort(([left], [right]) => left < right ? -1 : Number(left > right)));
  return new Map<string, Table>([
    [publicScreenPoolPath, sorted(library.publicPool)],
    [SCREEN_CONSTANTS_PATH, sorted(Object.entries(library.constants))],
    ...[...shards].map(([file, shard]) => [file, sorted(shard)] satisfies [string, Table]),
  ]);
}

export async function installProjection(root: string, projection: Projection, previous: LibraryFiles = new Map()): Promise<void> {
  await mkdir(path.join(root, 'components'), { recursive: true });
  for (const [file, table] of projection) {
    const content = jsonText(table);
    if (hashBytes(content) !== previous.get(file)?.hash) await writeFile(path.join(root, file), content);
  }
  for (const file of previous.keys()) if (!projection.has(file)) await rm(path.join(root, file));
}

export function staleProjection(files: LibraryFiles, expected: Projection): string[] {
  return [...new Set([...files.keys(), ...expected.keys()])].filter(file => {
    const table = expected.get(file);
    const current = files.get(file);
    return !table || !current || !isDeepStrictEqual(table, readFlatTable(current.bytes, file, input =>
      file === SCREEN_CONSTANTS_PATH ? { ...parseScreenConstants(input) } : parsePool(input)));
  });
}
