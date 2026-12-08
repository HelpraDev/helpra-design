import { localComponentDirs } from '../contracts/project-component-dirs.js';
import { isEmptySketch } from '../project/artboard-source.js';
import { manifestSchema } from '../contracts/project.js';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { systemSchema } from '../contracts/system.js';
import { CSS_TEMPLATE_SUFFIX } from '../contracts/screen-constants.js';
import { screenComponentIds } from '../contracts/screen-recipe.js';
import { workspaceScreenId } from '../contracts/screen-workspace-template.js';
import { workspaceSelectionScript } from '../contracts/screen-workspace-palette.js';
import { verifyScreenStylesheet } from '../project/screen-styles.js';
import { ProjectScreenPool, usesScreenPool } from '../project/screen-pool.js';
import { checkComponentBarrel, COMPONENT_LIBRARY } from '../project/component-library.js';
import { parseDescriptor } from '../project/format.js';
import { hashBytes } from '../project/paths.js';
export { readRenderSelection } from '../project/snapshot-selection.js';
import { compileDesignTokens, type TokenBuild } from '../system/tokens.js';
import { CONTROLLED_DEPENDENCIES } from './module-policy.constants.js';
import { inputReferences, resolveRenderDependency } from './input-references.js';
import type { RenderInputs, RenderSelection } from './inputs.types.js';
import { matchesStandardPublicScreen } from './static-public-screen.js';
import { permitsArchiveWorkspaceNavigation } from './archive-workspace.js';

export async function withRenderReader<T>(reader: SnapshotReader, signal: AbortSignal | undefined, use: (reader: SnapshotReader) => Promise<T>): Promise<T> {
 if (!signal) return use(reader);
 const pending = new Set<Promise<unknown>>();
 const check = async <Value>(read: () => Promise<Value>): Promise<Value> => {
  signal.throwIfAborted();
  const operation = read();
  pending.add(operation);
  try {
   const value = await operation;
   signal.throwIfAborted();
   return value;
  } finally { pending.delete(operation); }
 };
 const readDescriptor = reader.readDescriptor?.bind(reader);
 try {
  return await use({
   ...reader,
   readBytes: path => check(() => reader.readBytes(path)),
   readFile: path => check(() => reader.readFile(path)),
   readDescriptor: readDescriptor && ((path, tag, parse) => check(() => readDescriptor(path, tag, parse))),
  });
 } finally {
  // A batch can reject on its first error while other file reads are still running.
  if (pending.size) await Promise.allSettled(pending);
 }
}

async function descriptor<T>(reader: SnapshotReader, file: string, schema: z.ZodType<T>): Promise<T> {
 const { content } = await reader.readFile(file);
 let value: unknown;
 try { value = JSON.parse(content); }
 catch { throw new DesignError('invalid_input', 'Saved descriptor is invalid JSON', { path: file }); }
 return parseDescriptor(value, file, schema);
}

export async function collectRenderClosure(reader: SnapshotReader, initial: string[], componentDirs?: readonly string[], importSpecifier = COMPONENT_LIBRARY): Promise<Map<string, Uint8Array>> {
 const inputs = new Map<string, Uint8Array>();
 const pending = [...new Set(initial)];
 const queued = new Set(pending);
 let checkedBarrel = false;
 let directories = componentDirs;
 while (pending.length) {
  const batch = await Promise.all(pending.splice(0, 16).map(async owner => ({ owner, bytes: await reader.readBytes(owner) })));
  for (const { owner, bytes } of batch) {
   inputs.set(owner, bytes);
   for (const reference of inputReferences(owner, bytes)) {
    if (directories === undefined && (reference.kind === 'fragment' || reference.kind === 'module' && reference.value.startsWith('@project-components/'))) {
     directories = localComponentDirs((await descriptor(reader, 'design.manifest.json', manifestSchema)).componentDirs);
    }
    const dependency = resolveRenderDependency(owner, reference, reader.members, directories, importSpecifier);
    if (dependency && reference.kind === 'module' && (reference.value === importSpecifier || reference.value === COMPONENT_LIBRARY) && !checkedBarrel) {
     checkComponentBarrel((await reader.readFile(dependency)).content);
     checkedBarrel = true;
    }
    if (dependency && !queued.has(dependency)) {
     queued.add(dependency);
     pending.push(dependency);
    }
   }
  }
 }
 return inputs;
}

const MAX_CACHED_TOKEN_BUILDS = 16;
const MAX_CACHED_TOKEN_BUILD_BYTES = 512 * 1024;

function tokenBuildFitsCache(build: TokenBuild): boolean {
 let bytes = Object.values(build.byTheme).reduce((sum, theme) => sum + Buffer.byteLength(theme.css), 0);
 if (bytes > MAX_CACHED_TOKEN_BUILD_BYTES) return false;
 for (const { catalog, diagnostics } of Object.values(build.byTheme)) {
  for (const entries of [catalog, diagnostics]) {
   for (const entry of entries) {
    bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes > MAX_CACHED_TOKEN_BUILD_BYTES) return false;
   }
  }
 }
 return true;
}

interface CachedThemeRenderTokens {
 readonly css: string;
 readonly tokenPaths: Readonly<Record<string, string>>;
 readonly sortedTokenPathEntries: readonly (readonly [string, string])[];
 readonly diagnostics: readonly import('../contracts/common.js').Diagnostic[];
 readonly passed: boolean;
}

interface CachedTokenEntry {
 readonly build: TokenBuild;
 readonly byTheme: ReadonlyMap<string, CachedThemeRenderTokens>;
}

function deepFreeze<T>(value: T): T {
 if (value && typeof value === 'object' && !Object.isFrozen(value)) {
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
 }
 return value;
}

function buildRenderThemeMap(build: TokenBuild): ReadonlyMap<string, CachedThemeRenderTokens> {
 const map = new Map<string, CachedThemeRenderTokens>();
 for (const [themeName, tokens] of Object.entries(build.byTheme)) {
  const tokenPaths: Record<string, string> = {};
  for (const token of tokens.catalog) tokenPaths[token.cssName] = token.path;
  const sortedTokenPathEntries = Object.entries(tokenPaths).sort();
  map.set(themeName, deepFreeze({
   css: tokens.css,
   tokenPaths,
   sortedTokenPathEntries,
   diagnostics: structuredClone(tokens.diagnostics),
   passed: tokens.passed,
  }));
 }
 return map;
}

export class RenderTokenCache {
 private readonly entries = new Map<string, CachedTokenEntry>();

 private lookupOrCompile(system: Parameters<typeof compileDesignTokens>[0], files: Record<string, string>): CachedTokenEntry {
  const sources = Object.values(system.tokens).map(file => files[file]);
  if (sources.reduce<number>((total, source) => total + (source ? Buffer.byteLength(source) : 0), 0) > MAX_CACHED_TOKEN_BUILD_BYTES) {
   const build = compileDesignTokens(system, files);
   return { build, byTheme: buildRenderThemeMap(build) };
  }
  const key = hashBytes(JSON.stringify([system.tokens, system.themes, system.requiredRoles, sources]));
  const existing = this.entries.get(key);
  if (existing) {
   this.entries.delete(key);
   this.entries.set(key, existing);
   return existing;
  }
  const build = compileDesignTokens(system, files);
  const entry: CachedTokenEntry = { build, byTheme: buildRenderThemeMap(build) };
  if (!tokenBuildFitsCache(build)) return entry;
  this.entries.set(key, entry);
  const oldest = this.entries.keys().next();
  if (this.entries.size > MAX_CACHED_TOKEN_BUILDS && !oldest.done) this.entries.delete(oldest.value);
  return entry;
 }

 compile(system: Parameters<typeof compileDesignTokens>[0], files: Record<string, string>): TokenBuild {
  return structuredClone(this.lookupOrCompile(system, files).build);
 }

 compileThemeForRender(system: Parameters<typeof compileDesignTokens>[0], files: Record<string, string>, theme: string): CachedThemeRenderTokens | undefined {
  return this.lookupOrCompile(system, files).byTheme.get(theme);
 }

 clear(): void { this.entries.clear(); }
}

export async function prepareRenderInputs(reader: SnapshotReader, selection: RenderSelection, theme: string, tokenCache?: RenderTokenCache): Promise<RenderInputs> {
 const system = await descriptor(reader, selection.manifest.designSystem, systemSchema);
 const tokenFiles: Record<string, string> = {};
 const tokenPathsList = Object.values(system.tokens);
 const decodedTokens = await Promise.all(tokenPathsList.map(async file => ({ file, text: new TextDecoder().decode(await reader.readBytes(file)) })));
 for (const { file, text } of decodedTokens) tokenFiles[file] = text;
 const cachedTheme = tokenCache ? tokenCache.compileThemeForRender(system, tokenFiles, theme) : undefined;
 const rawTheme = cachedTheme ? undefined : (() => {
  const catalog = compileDesignTokens(system, tokenFiles);
  return Object.hasOwn(catalog.byTheme, theme) ? catalog.byTheme[theme] : undefined;
 })();
 const tokens = cachedTheme ?? (rawTheme ? {
  css: rawTheme.css,
  tokenPaths: Object.fromEntries(rawTheme.catalog.map(token => [token.cssName, token.path])),
  sortedTokenPathEntries: Object.entries(Object.fromEntries(rawTheme.catalog.map(token => [token.cssName, token.path]))).sort(),
  diagnostics: rawTheme.diagnostics,
  passed: rawTheme.passed,
 } : undefined);
 if (!tokens) throw new DesignError('invalid_input', `Theme "${theme}" is unavailable in this design system`);
 if (!tokens.passed || tokens.diagnostics.some((item) => item.severity === 'error')) throw new DesignError('build_failed', 'Design tokens cannot be compiled', structuredClone([...tokens.diagnostics]));
 const { entrypoint, scenario, background } = selection.artboard;
 const initial = [entrypoint.path];
 if (scenario.fixturePath) initial.push(scenario.fixturePath);
 const componentDirs = localComponentDirs(selection.manifest.componentDirs);
 const inputs = await collectRenderClosure(reader, initial, componentDirs, system.importSpecifier);
 const verified = new Map([...inputs].map(([file, bytes]) => [file, hashBytes(bytes)]));
 const emptySketch = isEmptySketch(reader, entrypoint.path);
 let standardScreenBuild: boolean | 'workspace-selection-ready' = false;
 let archiveWorkspaceNavigation: RenderInputs['archiveWorkspaceNavigation'];
 if (usesScreenPool(selection.manifest, reader)) {
  const pool = new ProjectScreenPool(reader);
  const screen = await pool.verify(selection.artboard, { traceText: true });
  if (screen.textSource) {
   const { recipe, html } = screen.textSource;
   if (screen.archiveIds.length) {
    if (screenComponentIds(recipe).has(workspaceScreenId) && permitsArchiveWorkspaceNavigation(selection.artboard.entrypoint.path, html, inputs)) {
     archiveWorkspaceNavigation = true;
    }
   } else if (scenario.id === 'default' && !scenario.fixturePath && await matchesStandardPublicScreen(reader, recipe, html)) {
    // Invalidate old compiled previews only for the standard selector gaining readiness.
    standardScreenBuild = html.includes(workspaceSelectionScript) ? 'workspace-selection-ready' : true;
   }
  }
  for (const file of inputs.keys()) {
   const template = file + CSS_TEMPLATE_SUFFIX;
   if (file.endsWith('.css') && reader.members.has(template)) {
    await verifyScreenStylesheet(reader, file);
    screen.dependencies.push(template);
   }
  }
  for (const file of screen.dependencies) {
   const member = reader.members.get(file);
   if (member) verified.set(file, member.hash);
  }
 }
 const dependencies = [...verified].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
 const tokenPaths = { ...tokens.tokenPaths };
 // Metadata is verified by readRenderSelection and participates in invalidation.
 // The digest identifies the document inputs, including the compiled tokens of its theme.
 return {
  dependencies: [...new Set([...selection.metadata.keys(), selection.manifest.designSystem, ...Object.keys(tokenFiles), ...verified.keys()])],
  inputs, componentDirs, importSpecifier: system.importSpecifier, tokenCss: tokens.css, tokenPaths,
  descriptors: [...new Set([...selection.descriptors, selection.manifest.designSystem,
   ...[...inputs.keys()].filter(file => componentDirs?.some(dir => file.startsWith(dir + '/') && /^[^/]+\/component\.json$/.test(file.slice(dir.length + 1))))])],
  dependencyDigest: hashBytes(JSON.stringify([
   CONTROLLED_DEPENDENCIES, entrypoint, scenario, background, componentDirs, system.importSpecifier,
   dependencies, tokens.css, tokens.sortedTokenPathEntries,
   standardScreenBuild, emptySketch, archiveWorkspaceNavigation,
  ])),
  standardPublicScreen: Boolean(standardScreenBuild), emptySketch, archiveWorkspaceNavigation,
  diagnostics: [...structuredClone(tokens.diagnostics), { code: 'selected_dependency_verification', severity: 'warning', message: 'Preview verifies saved topology, system tokens and the selected frame dependency closure; it is not a full-project history audit.' }],
 };
}
