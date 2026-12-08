import { chmod, lstat, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { DesignError, jsonValueSchema, type Diagnostic, type JsonValue } from '../contracts/common.js';
import { injectPreviewHead } from './html-head.js';
import { emitStaticOutput, staticAssetFiles } from './static-build.js';
import { runtimeScript } from './runtime.js';
import { replayLimitations } from './provenance.js';
import { sourceMap } from './source-map.js';
import { tokenCssName } from '../system/token-values.js';
import { expandHtmlFragments } from '../project/html-fragments.js';
import { inputReferences } from './input-references.js';
import { assertAssetClosure } from './asset-safety.js';
import { contained, isMissing } from '../project/paths.js';
import { frameworkAdapterRegistry } from './adapters/registry.js';
import { WAVE0_ENABLED_ADAPTERS, renderEntryModule } from '../contracts/render-adapters.js';
import { hashBytes } from '../project/paths.js';
import { writeBuildStaging } from './vite-protocol.js';
import { permittedFile, previewBuildsRoot } from './preview-build-paths.js';
import { renderIdPattern } from './render-keys.js';
import type { ViteBuildParams } from './vite-build.js';
import type { BuildInput, BuiltOutput } from './build.types.js';

const enabled = new Set(WAVE0_ENABLED_ADAPTERS);
const scriptJson = (value: unknown): string => JSON.stringify(value).replaceAll('<', '\\u003c');
async function outputFiles(root: string, prefix = ''): Promise<string[]> {
 const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
 return (await Promise.all(entries.map((entry) => entry.isDirectory() ? outputFiles(root, `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))).flat();
}

async function reopenOwnedDirectories(root: string): Promise<void> {
 const stat = await lstat(root).catch((error: unknown) => { if (!isMissing(error)) throw error; });
 if (!stat || !stat.isDirectory()) return;
 if (process.platform !== 'win32') await chmod(root, 0o700);
 for (const child of await readdir(root, { withFileTypes: true })) {
  if (child.isDirectory()) await reopenOwnedDirectories(path.join(root, child.name));
 }
}

export async function buildPreview(input: BuildInput, runBuild: (params: ViteBuildParams) => Promise<void> = async (params) => (await import('./vite-build.js')).executeViteBuild(params), signal?: AbortSignal): Promise<BuiltOutput> {
 signal?.throwIfAborted();
 const { record, artboard } = input;
 let inputs = input.inputs;
 const entry = artboard.entrypoint.path;
 const entryBytes = inputs.get(entry);
 if (artboard.entrypoint.kind === 'html' && entryBytes && inputReferences(entry, entryBytes).some(ref => ref.kind === 'fragment')) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const expanded = expandHtmlFragments(decoder.decode(entryBytes), file => {
   const bytes = inputs.get(file);
   if (!bytes || !input.componentDirs?.some(dir => file.startsWith(dir + '/'))) {
    throw new DesignError('forbidden_path', 'Component fragment is outside the verified library', { path: file });
   }
   return decoder.decode(bytes);
  });
  inputs = new Map(inputs).set(entry, Buffer.from(expanded));
 }
 const buildId = input.stagingId ?? record.renderId;
 if (!renderIdPattern.test(record.renderId) || !renderIdPattern.test(buildId)) throw new DesignError('invalid_input', 'Invalid build identity');
 const buildsRoot = await previewBuildsRoot(input.stateDir, true);
 const buildRoot = path.join(buildsRoot, buildId);
 const outDir = path.join(buildRoot, 'output');
 // Exclusive ownership precedes cleanup: existing previews or active jobs are never ours.
 await mkdir(buildRoot, { mode: 0o700 });
 let complete = false;
 try {
  for (const file of inputs.keys()) {
   if (!permittedFile(file)) throw new DesignError('forbidden_path', 'Build input is private');
  }
  const references = assertAssetClosure(inputs, input.componentDirs, input.importSpecifier);
  const staticFiles = staticAssetFiles({ ...input, inputs }, references);
  const sources = sourceMap(input.inputs);
  let fixture: JsonValue = {};
  const diagnostics: Diagnostic[] = replayLimitations(inputs);
  if (artboard.scenario.fixturePath) {
   const bytes = inputs.get(artboard.scenario.fixturePath);
   if (!bytes) throw new DesignError('invalid_fixture', 'Scenario fixture is missing from verified inputs');
   try { fixture = jsonValueSchema.parse(JSON.parse(new TextDecoder().decode(bytes))); } catch { throw new DesignError('invalid_fixture', 'Scenario fixture is not JSON'); }
  }
  if (record.scenario !== artboard.scenario.id) {
   const scenarios = typeof fixture === 'object' && fixture !== null && !Array.isArray(fixture) ? fixture.scenarios : undefined;
   if (scenarios && typeof scenarios === 'object' && !Array.isArray(scenarios) && Object.hasOwn(scenarios, record.scenario)) fixture = scenarios[record.scenario] ?? {};
   else throw new DesignError('unknown_scenario', 'The requested scenario has no declared fixture');
  }
  const staticReady = (input.standardPublicScreen || input.emptySketch) && staticFiles
   ? 'window.__HELPRA_SCENARIO_READY__=true;' : '';
  const background = artboard.background;
  const defaultSurface = `var(--artboard-bg, var(--window, var(${tokenCssName('semantic.color.background')}, var(${tokenCssName('color.background')}))))`;
  const color = background?.kind === 'solid' ? background.color : background?.kind === 'token'
    ? `var(${background.token}, ${defaultSurface})` : undefined;
  const backgroundCss = color ? `html,body{background-color:${color}!important}
`
    : input.emptySketch ? `html{background-color:${defaultSurface}}
` : '';
  const init = `<style>${backgroundCss}${input.tokenCss.replace(/<\/style/gi, '<\\/style')}</style><script>window.__HELPRA_SCENARIO__=${scriptJson({ id: record.scenario, fixture })};document.documentElement.dataset.theme=${scriptJson(record.theme)};document.documentElement.dataset.scenario=${scriptJson(record.scenario)};${staticReady}</script>`;
  const entrypoint = artboard.entrypoint;
  const adapter = frameworkAdapterRegistry.require(entrypoint.kind, enabled);
  const fixturePath = artboard.scenario.fixturePath;
  const fixtureBytes = fixturePath ? inputs.get(fixturePath) : undefined;
  const { html, module, outputEntry: entryFile } = adapter.entry({
   kind: 'artboard', artboardId: artboard.id, entry: entrypoint, scenarioId: record.scenario,
   fixture: fixturePath ?? null, fixtureHash: fixtureBytes ? hashBytes(fixtureBytes) : null,
   themeId: record.theme, viewport: record.viewport, background: artboard.background ?? null,
  }, inputs);
  const navigation = { archiveWorkspaceNavigation: input.archiveWorkspaceNavigation };
  const sdk = `<script data-helpra-sdk>${runtimeScript({ ...navigation, renderId: record.renderId, channelId: record.channelId, controlOrigin: input.controlOrigin, scenario: record.scenario, sources, tokenPaths: input.tokenPaths })}</script>`;
  const document = injectPreviewHead(html, sdk + init);
  if (staticFiles) {
   await emitStaticOutput(outDir, staticFiles, entryFile, document, inputs, signal);
   signal?.throwIfAborted();
   complete = true;
   return { ...navigation, root: outDir, files: staticFiles, entryFile, sources, tokenPaths: input.tokenPaths, diagnostics };
  }
  const generated = new Map<string, Uint8Array>([[entryFile, Buffer.from(document)]]);
  if (module !== undefined) generated.set(renderEntryModule, Buffer.from(module));
  const params = await writeBuildStaging(buildsRoot, buildId, {
   entryFile, framework: adapter.id === 'react' ? 'react' : 'html',
   encodedReactEntry: entrypoint.kind === 'react' && entrypoint.path.includes('%') ? entrypoint.path : undefined,
   componentDirs: input.componentDirs && [...input.componentDirs], importSpecifier: input.importSpecifier,
   fixture: fixturePath ?? undefined, descriptors: [...(input.descriptors ?? [])],
  }, input.inputs, generated, signal);
  await runBuild(params);
  signal?.throwIfAborted();
  const files = await outputFiles(outDir);
  signal?.throwIfAborted();
  complete = true;
  return { ...navigation, root: outDir, files, entryFile, sources, tokenPaths: input.tokenPaths, diagnostics };
 } finally {
  if (complete) {
   for (const name of ['snapshot', 'generated', 'job.json']) await rm(path.join(buildRoot, name), { force: true, recursive: true });
  } else {
   // A cancelled worker may have left its sealed runtime tree read-only.
   await reopenOwnedDirectories(buildRoot);
   await rm(buildRoot, { recursive: true, force: true });
  }
 }
}

export async function readBuiltFile(output: BuiltOutput, file: string): Promise<Uint8Array> {
 if (!output.files.includes(file) || !permittedFile(file)) throw new DesignError('forbidden_path', 'Preview file is not in the output allowlist');
 const resolved = await realpath(path.join(output.root, file));
 if (!contained(output.root, resolved)) throw new DesignError('symlink_escape', 'Output file escaped render root');
 return readFile(resolved);
}
