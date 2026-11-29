import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DesignError, relativePathSchema, jsonValueSchema, type Diagnostic, type JsonValue } from '../contracts/common.js';
import { injectPreviewHead } from './html-head.js';
import { emitStaticOutput, staticAssetFiles } from './static-build.js';
import { runtimeScript } from './runtime.js';
import { replayLimitations } from './provenance.js';
import { sourceMap } from './source-map.js';
import { tokenCssName } from '../system/token-values.js';
import { expandHtmlFragments } from '../project/html-fragments.js';
import { inputReferences } from './input-references.js';
import { assertAssetClosure } from './asset-safety.js';
import { contained, isForbiddenSourcePath, validateCanonicalDirectory } from '../project/paths.js';
import type { ViteBuildParams } from './vite-build.js';
import type { BuildInput, BuiltOutput } from './build.types.js';

export function permittedFile(file: string): boolean {
 return relativePathSchema.safeParse(file).success && !isForbiddenSourcePath(file);
}
const scriptJson = (value: unknown): string => JSON.stringify(value).replaceAll('<', '\\u003c');
async function outputFiles(root: string, prefix = ''): Promise<string[]> {
 const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
 return (await Promise.all(entries.map((entry) => entry.isDirectory() ? outputFiles(root, `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))).flat();
}

export async function buildPreview(input: BuildInput, runBuild: (params: ViteBuildParams) => Promise<void> = async (params) => (await import('./vite-build.js')).executeViteBuild(params)): Promise<BuiltOutput> {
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
 if (!/^render-[a-f0-9-]{36}$/.test(record.renderId)) throw new DesignError('invalid_input', 'Invalid build identity');
 await mkdir(input.stateDir, { recursive: true });
 const buildsRoot = path.join(await realpath(input.stateDir), 'builds');
 await mkdir(buildsRoot, { recursive: true });
 await validateCanonicalDirectory(buildsRoot, { requireCanonical: true });
 const buildRoot = path.join(buildsRoot, record.renderId);
 const inputRoot = path.join(buildRoot, 'input');
 const outDir = path.join(buildRoot, 'output');
 // Exclusive ownership precedes cleanup: existing previews or active jobs are never ours.
 await mkdir(buildRoot);
 let complete = false;
 try {
  for (const file of inputs.keys()) {
   if (!permittedFile(file)) throw new DesignError('forbidden_path', 'Build input is private');
  }
  const references = assertAssetClosure(inputs, input.componentDirs, input.importSpecifier);
  const staticFiles = staticAssetFiles({ ...input, inputs }, references);
  if (!staticFiles) {
   await mkdir(inputRoot);
   for (const [file, bytes] of inputs) {
    await mkdir(path.dirname(path.join(inputRoot, file)), { recursive: true });
    await writeFile(path.join(inputRoot, file), bytes);
   }
  }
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
  let html: string;
  if (artboard.entrypoint.kind === 'html') {
   const bytes = inputs.get(artboard.entrypoint.path);
   if (!bytes) throw new DesignError('missing_reference', 'Entrypoint is missing from verified inputs');
   html = new TextDecoder().decode(bytes);
  }
  else {
   const exportName = artboard.entrypoint.exportName ?? 'default';
   if (!/^(?:default|[A-Za-z_$][A-Za-z0-9_$]*)$/.test(exportName)) throw new DesignError('invalid_input', 'Invalid React export name');
   const module = `import React from 'react';import{createRoot}from'react-dom/client';import*as entry from ${JSON.stringify('./' + artboard.entrypoint.path)};const Component=entry[${JSON.stringify(exportName)}];const root=createRoot(document.getElementById('root'));const draw=(props)=>root.render(React.createElement(Component,{...window.__HELPRA_SCENARIO__.fixture,...props,scenario:window.__HELPRA_SCENARIO__.id}));draw({});addEventListener('helpra-scenario-props',event=>draw(event.detail));`;
   await writeFile(path.join(inputRoot, '__helpra-entry.js'), module);
   html = '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="./__helpra-entry.js"></script></body></html>';
  }
  const entryFile = artboard.entrypoint.kind === 'html' ? artboard.entrypoint.path : 'index.html';
  const navigation = { archiveWorkspaceNavigation: input.archiveWorkspaceNavigation };
  const sdk = `<script data-helpra-sdk>${runtimeScript({ ...navigation, renderId: record.renderId, channelId: record.channelId, controlOrigin: input.controlOrigin, scenario: record.scenario, sources, tokenPaths: input.tokenPaths })}</script>`;
  const document = injectPreviewHead(html, sdk + init);
  if (staticFiles) {
   await emitStaticOutput(outDir, staticFiles, entryFile, document, inputs);
   complete = true;
   return { ...navigation, root: outDir, files: staticFiles, entryFile, sources, tokenPaths: input.tokenPaths, diagnostics };
  }
  await writeFile(path.join(inputRoot, entryFile), document);
  const canonicalDesignSystemRoot = input.designSystemRoot ? await validateCanonicalDirectory(input.designSystemRoot) : undefined;
  await runBuild({ inputRoot, outDir, entryFile, inputKeys: [...inputs.keys()], componentDirs: input.componentDirs, importSpecifier: input.importSpecifier, designSystemRoot: canonicalDesignSystemRoot });
  const files = await outputFiles(outDir);
  complete = true;
  return { ...navigation, root: outDir, files, entryFile, sources, tokenPaths: input.tokenPaths, diagnostics };
 } finally { await rm(complete ? inputRoot : buildRoot, { recursive: true, force: true }); }
}

export async function readBuiltFile(output: BuiltOutput, file: string): Promise<Uint8Array> {
 if (!output.files.includes(file) || !permittedFile(file)) throw new DesignError('forbidden_path', 'Preview file is not in the output allowlist');
 const resolved = await realpath(path.join(output.root, file));
 if (!contained(output.root, resolved)) throw new DesignError('symlink_escape', 'Output file escaped render root');
 return readFile(resolved);
}
