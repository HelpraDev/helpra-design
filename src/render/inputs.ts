import { isEmptySketch } from '../project/artboard-source.js';
import { manifestSchema } from '../contracts/project.js';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { systemSchema } from '../contracts/system.js';
import { CSS_TEMPLATE_SUFFIX } from '../contracts/screen-constants.js';
import { screenComponentIds } from '../contracts/screen-recipe.js';
import { workspaceScreenId } from '../contracts/screen-workspace-template.js';
import { verifyScreenStylesheet } from '../project/screen-styles.js';
import { ProjectScreenPool, usesScreenPool } from '../project/screen-pool.js';
import { checkComponentBarrel, COMPONENT_LIBRARY } from '../project/component-library.js';
import { parseDescriptor } from '../project/format.js';
import { hashBytes } from '../project/paths.js';
export { readRenderSelection } from '../project/snapshot-selection.js';
import { compileDesignTokens, type TokenBuild } from '../system/tokens.js';
import { CONTROLLED_DEPENDENCIES } from './module-policy.constants.js';
import { inputReferences, resolveInputReference } from './input-references.js';
import type { RenderInputs, RenderSelection } from './inputs.types.js';
import { matchesStandardPublicScreen } from './static-public-screen.js';
import { permitsArchiveWorkspaceNavigation } from './archive-workspace.js';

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
     directories = (await descriptor(reader, 'design.manifest.json', manifestSchema)).componentDirs ?? [];
    }
    const dependency = resolveInputReference(owner, reference, reader.members, directories, importSpecifier);
    if (reference.kind === 'fragment' && (!dependency || !directories?.some(dir => dependency.startsWith(dir + '/')))) {
     throw new DesignError('forbidden_path', 'HTML fragments must be inside a registered project component directory', { path: owner });
    }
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

export class RenderTokenCache {
 private readonly entries = new Map<string, TokenBuild>();

 compile(system: Parameters<typeof compileDesignTokens>[0], files: Record<string, string>): TokenBuild {
  const sources = Object.values(system.tokens).map(file => files[file]);
  if (sources.reduce<number>((total, source) => total + (source ? Buffer.byteLength(source) : 0), 0) > MAX_CACHED_TOKEN_BUILD_BYTES)
   return compileDesignTokens(system, files);
  const key = hashBytes(JSON.stringify([system.tokens, system.themes, system.requiredRoles, sources]));
  const existing = this.entries.get(key);
  if (existing) this.entries.delete(key);
  const build = existing ?? compileDesignTokens(system, files);
  if (!existing && !tokenBuildFitsCache(build)) return build;
  this.entries.set(key, build);
  const oldest = this.entries.keys().next();
  if (this.entries.size > MAX_CACHED_TOKEN_BUILDS && !oldest.done) this.entries.delete(oldest.value);
  return structuredClone(build);
 }

 clear(): void { this.entries.clear(); }
}

export async function prepareRenderInputs(reader: SnapshotReader, selection: RenderSelection, theme: string, tokenCache?: RenderTokenCache): Promise<RenderInputs> {
 const system = await descriptor(reader, selection.manifest.designSystem, systemSchema);
 const tokenFiles: Record<string, string> = {};
 const provenance = new Map(selection.metadata);
 provenance.set(selection.manifest.designSystem, await reader.readBytes(selection.manifest.designSystem));
 for (const file of Object.values(system.tokens)) {
  const bytes = await reader.readBytes(file);
  provenance.set(file, bytes);
  tokenFiles[file] = new TextDecoder().decode(bytes);
 }
 const catalog = tokenCache ? tokenCache.compile(system, tokenFiles) : compileDesignTokens(system, tokenFiles);
 const tokens = Object.hasOwn(catalog.byTheme, theme) ? catalog.byTheme[theme] : undefined;
 if (!tokens) throw new DesignError('invalid_input', `Theme "${theme}" is unavailable in this design system`);
 if (!tokens.passed || tokens.diagnostics.some((item) => item.severity === 'error')) throw new DesignError('build_failed', 'Design tokens cannot be compiled', tokens.diagnostics);
 const initial = [selection.artboard.entrypoint.path];
 if (selection.artboard.scenario.fixturePath) initial.push(selection.artboard.scenario.fixturePath);
 const inputs = await collectRenderClosure(reader, initial, selection.manifest.componentDirs, system.importSpecifier);
 for (const [file, bytes] of inputs) provenance.set(file, bytes);
 const { approval: _approval, borderRadius: _borderRadius, transitions: _transitions, reference: _reference, ...renderArtboard } = selection.artboard;
 const renderArtboardHash = hashBytes(JSON.stringify(renderArtboard));
 const verified = new Map([...provenance].map(([file, bytes]) => [
  file,
  selection.metadata.has(file) && file.endsWith('/artboard.json') ? renderArtboardHash : hashBytes(bytes),
 ]));
 const emptySketch = isEmptySketch(reader, selection.artboard.entrypoint.path);
 let standardPublicScreen = false;
 let archiveWorkspaceNavigation: RenderInputs['archiveWorkspaceNavigation'];
 if (usesScreenPool(selection.manifest, reader)) {
  const pool = new ProjectScreenPool(reader);
  const screen = await pool.verify(selection.artboard, { traceText: true });
  const { scenario } = selection.artboard;
  if (screen.textSource) {
   const { recipe, html } = screen.textSource;
   if (screen.archiveIds.length) {
    if (screenComponentIds(recipe).has(workspaceScreenId) && permitsArchiveWorkspaceNavigation(selection.artboard.entrypoint.path, html, inputs)) {
     archiveWorkspaceNavigation = true;
    }
   } else if (scenario.id === 'default' && !scenario.fixturePath) {
    standardPublicScreen = await matchesStandardPublicScreen(reader, recipe, html);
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
 const dependencies = [...verified].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, hash]) => ({ path, hash }));
 return {
  dependencies: dependencies.map(member => member.path), inputs, componentDirs: selection.manifest.componentDirs, importSpecifier: system.importSpecifier, tokenCss: tokens.css, tokenPaths: Object.fromEntries(tokens.catalog.map(token => [token.cssName, token.path])),
  dependencyDigest: hashBytes(JSON.stringify([CONTROLLED_DEPENDENCIES, dependencies, ...(standardPublicScreen ? ['standard-public-screen-readiness-v1'] : []), ...(emptySketch ? ['empty-sketch-preview-v1'] : []), ...(archiveWorkspaceNavigation ? ['archive-workspace-navigation-v1'] : [])])),
  standardPublicScreen, emptySketch, archiveWorkspaceNavigation,
  diagnostics: [...tokens.diagnostics, { code: 'selected_dependency_verification', severity: 'warning', message: 'Preview verifies saved topology, system tokens and the selected frame dependency closure; it is not a full-project history audit.' }],
 };
}
