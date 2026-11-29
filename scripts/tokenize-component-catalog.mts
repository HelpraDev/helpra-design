import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  CSS_TEMPLATE_SUFFIX, parseScreenConstants, parseScreenStylesheet, SCREEN_CONSTANTS_PATH,
} from '../src/contracts/screen-constants.js';
import { loadProject } from '../src/project/format.js';
import { atomicProjectWrite, isForbiddenSourcePath, isMissing, jsonText, readProjectBytes } from '../src/project/paths.js';
import { archivedScreenPoolPath, publicScreenPoolPath, screenRecipePath } from '../src/project/screen-definitions.js';
import { cssEdits } from './screen-tokenize-css.mjs';
import { CatalogPools, type PoolFile } from './screen-tokenize-pools.mjs';
import { ConstantTable, rejectReservedMarker, templateIds } from './screen-tokenize-template.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const pool = z.record(z.string().min(1).max(256), z.array(z.string()).min(1));
const namedShadow = /^shadow\./u;

async function read(root: string, relative: string): Promise<string> {
  return utf8.decode(await readProjectBytes(root, relative));
}

async function optional(root: string, relative: string): Promise<string | undefined> {
  try {
    return await read(root, relative);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function json(source: string, relative: string): unknown {
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(`Invalid JSON: ${relative}`, { cause: error });
  }
}

async function loadPools(root: string): Promise<{ files: PoolFile[]; input: Map<string, string> }> {
  const shards = (await readdir(path.join(root, 'components'))).sort()
    .filter(file => /^archive-pool-[0-9a-f]{2}\.json$/u.test(file));
  const files: PoolFile[] = [];
  const input = new Map<string, string>();
  for (const relative of [publicScreenPoolPath, ...shards.map(file => `components/${file}`)]) {
    const source = await read(root, relative);
    const entries = pool.parse(json(source, relative));
    const keys = Object.keys(entries);
    const rawKeys = [...source.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?/gsu)].filter(match => match[1]);
    if (rawKeys.length !== keys.length) throw new Error(`Duplicate component key: ${relative}`);
    if (relative !== publicScreenPoolPath && keys.some(id => archivedScreenPoolPath(id) !== relative)) {
      throw new Error(`Component ID is in the wrong archive shard: ${relative}`);
    }
    files.push({ path: relative, entries });
    input.set(relative, source);
  }
  return { files, input };
}

async function* stylesheetPaths(root: string, directory = ''): AsyncGenerator<string> {
  for (const child of (await readdir(path.join(root, directory), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = directory ? `${directory}/${child.name}` : child.name;
    if (relative === 'design-system' || isForbiddenSourcePath(relative)) continue;
    if (child.isDirectory()) yield* stylesheetPaths(root, relative);
    if (/\.css$/iu.test(child.name)) yield relative;
  }
}

function sorted<T>(map: Map<string, T>): [string, T][] {
  return [...map].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
}

interface PlannedWrite { path: string; before?: string; content: string }
const changed = ({ before, content }: PlannedWrite): boolean => before !== content;

export async function tokenizeComponentCatalog(directory: string) {
  const root = await realpath(directory);
  const git = await lstat(path.join(root, '.git')).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  if (git) throw new Error('Pass a detached assembled project directory without a .git checkout');
  const project = await loadProject(root);
  if (project.manifest.extensions?.componentScreens !== 1) throw new Error('Pass an assembled component-screen project');
  const loaded = await loadPools(root);
  const existing = await optional(root, SCREEN_CONSTANTS_PATH);
  const table = new ConstantTable(existing === undefined ? {} : parseScreenConstants(json(existing, SCREEN_CONSTANTS_PATH)));
  const catalog = new CatalogPools(loaded.files, table);
  const entrypoints = new Set(project.topology.artboards.map(({ value }) => {
    if (value.entrypoint.kind !== 'html') throw new Error(`Artboard has no assembled HTML: ${value.id}`);
    return value.entrypoint.path;
  }));
  const diagnostics = new Map<string, Set<string>>();
  const report = (file: string) => (message: string): void => {
    const reasons = diagnostics.get(file) ?? new Set<string>();
    reasons.add(message);
    diagnostics.set(file, reasons);
  };
  for (const file of [...entrypoints].sort()) {
    const recipe = screenRecipePath(file);
    catalog.inspect(file, json(await read(root, recipe), recipe), await read(root, file), report(file));
  }
  const pools = catalog.finish(report(publicScreenPoolPath));
  const writes: PlannedWrite[] = pools.map(({ path: file, entries }) => ({
    path: file, before: loaded.input.get(file), content: jsonText(entries),
  }));

  const cssRefs = new Map<string, number>();
  let stylesheets = 0;
  for await (const file of stylesheetPaths(root)) {
    const original = await read(root, file);
    rejectReservedMarker(original, file);
    const sidecar = file + CSS_TEMPLATE_SUFFIX;
    const before = await optional(root, sidecar);
    const template = before === undefined ? original : parseScreenStylesheet(json(before, sidecar));
    if (table.expand(template) !== original) throw new Error(`CSS sidecar differs from materialized source: ${file}`);
    const tokenized = table.write(template, original, cssEdits(original, report(file)));
    for (const id of new Set(templateIds(tokenized))) cssRefs.set(id, (cssRefs.get(id) ?? 0) + 1);
    writes.push({ path: sidecar, before, content: jsonText({ schemaVersion: 1, template: tokenized }) });
    stylesheets++;
  }

  // Every previous value stays available if the process stops between the atomic file replacements.
  const constants = table.sorted();
  writes.unshift({ path: SCREEN_CONSTANTS_PATH, before: existing, content: jsonText(constants) });
  const updates = writes.filter(changed);
  for (const file of updates) {
    if (await optional(root, file.path) !== file.before) throw new Error(`Assembled project changed while tokenizing: ${file.path}`);
  }
  for (const file of updates) await atomicProjectWrite(root, file.path, file.content);

  const htmlRefs = catalog.entrypointReferences(pools);
  const tokenIds = new Set([...htmlRefs.keys(), ...cssRefs.keys()]);
  const shadowUsage = [...tokenIds].filter(id => namedShadow.test(id)).map(id => ({
    id, htmlEntrypoints: htmlRefs.get(id)?.size ?? 0, stylesheets: cssRefs.get(id) ?? 0,
  })).sort((a, b) => b.htmlEntrypoints + b.stylesheets - a.htmlEntrypoints - a.stylesheets || a.id.localeCompare(b.id));
  return {
    projectId: project.manifest.projectId, artboards: project.topology.artboards.length, htmlEntrypoints: entrypoints.size,
    poolFiles: pools.length, stylesheets, constants: Object.keys(constants).length, changedFiles: updates.length,
    shadowUsage, diagnostics: sorted(diagnostics).map(([file, reasons]) => ({ file, reasons: [...reasons].sort() })),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const directory = process.argv[2];
    if (!directory || process.argv.length !== 3) throw new Error('Usage: tsx scripts/tokenize-component-catalog.mts <assembled-project-directory>');
    console.log(jsonText(await tokenizeComponentCatalog(directory)).trimEnd());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
