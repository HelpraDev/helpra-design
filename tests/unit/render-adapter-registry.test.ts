import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import type { EntryPoint } from '../../src/contracts/project.js';
import {
 ADAPTER_IDS, STYLE_STAGE_ORDER, WAVE0_ENABLED_ADAPTERS, capabilitySchema, observedEntry,
 orderStyleStages, planArtboardOutput, planDsOutput, renderEntryModule, selectPreviewOutput,
} from '../../src/contracts/render-adapters.js';
import { renderRecordSchema } from '../../src/contracts/render.js';
import { previewBuildsRoot, permittedFile } from '../../src/render/preview-build-paths.js';
import { activatePreviewOutput, resolvePreviewOutput } from '../../src/render/preview-output-generation.js';
import { hasCompletePreviewOutput, loadPreviewOutput, replayOutputManifest, saveOutputManifest, saveReplayManifest } from '../../src/render/preview-output-store.js';
import { launchChromium } from '../../src/render/replay.js';
import { cssAdapter } from '../../src/render/adapters/css.js';
import { cssModulesAdapter } from '../../src/render/adapters/css-modules.js';
import { htmlAdapter } from '../../src/render/adapters/html.js';
import { reactAdapter } from '../../src/render/adapters/react.js';
import { createFrameworkAdapterRegistry, frameworkAdapterRegistry, loadSourcedPreviewOutput, styleAdapterRegistry } from '../../src/render/adapters/registry.js';
import type { ArtboardTarget, BuildHost, CheckedEdge, DsCaptureTarget, EntryPlan, StyleSource } from '../../src/render/adapters/types.js';

const enabled = new Set(WAVE0_ENABLED_ADAPTERS);
const digest = 'sha256:' + '0'.repeat(64);
const legacyPublicModules = ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', 'scheduler', 'lucide-react'];

function artboard(entry: EntryPoint): ArtboardTarget {
 return { kind: 'artboard', artboardId: 'board', entry, scenarioId: 'demo', fixture: null, fixtureHash: null,
  themeId: 'light', viewport: { width: 800, height: 600 }, background: null };
}

function capture(
 source?: EntryPoint,
 samples: DsCaptureTarget['samples'] = [{ themeId: 'light', tokenCssHash: digest, props: { label: 'Save' } }],
 variantKey = 'sample',
): DsCaptureTarget {
 return { kind: 'system-screenshot', systemId: 'design', systemRevision: digest, section: 'components',
  component: source ? { id: 'button', source, exportName: source.exportName ?? null, variantKey } : null,
  samples,
  extensionCss: null, assetsHash: digest, cardDataHash: digest };
}

function expectCode(run: () => unknown, code: string): void {
 expect(run).toThrow(DesignError);
 expect(run).toThrow(expect.objectContaining({ code }));
}

async function inTempDirectory(run: (directory: string) => Promise<void>): Promise<void> {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-render-adapters-'));
 try { return await run(directory); }
 finally { await rm(directory, { recursive: true, force: true }); }
}

async function withCapturePage(
 plan: EntryPlan, source: EntryPoint, code: string, check: (page: Page) => Promise<void>,
): Promise<void> {
 await inTempDirectory(async directory => {
  const { executeViteBuild } = await import('../../src/render/vite-build.js');
  const inputRoot = path.join(directory, 'input');
  const outDir = path.join(directory, 'output');
  const sourceFile = path.join(inputRoot, source.path);
  if (plan.module === undefined) throw new Error('Expected a capture module');
  await mkdir(path.dirname(sourceFile), { recursive: true });
  await Promise.all([
   writeFile(sourceFile, code),
   writeFile(path.join(inputRoot, plan.outputEntry), plan.html),
   writeFile(path.join(inputRoot, renderEntryModule), plan.module),
  ]);
  await executeViteBuild({ inputRoot, outDir, entryFile: plan.outputEntry, inputKeys: [plan.outputEntry, renderEntryModule, source.path] });
  const browser = await launchChromium();
  try {
   const page = await browser.newPage();
   await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === 'https://capture.example.test' && permittedFile(url.pathname.slice(1))
     ? route.fulfill({ path: path.join(outDir, url.pathname.slice(1)) })
     : route.abort();
   });
   await page.goto('https://capture.example.test/' + plan.outputEntry);
   await check(page);
  } finally { await browser.close(); }
 });
}

describe('Wave 0 adapter registries', () => {
 it('rejects duplicate IDs and owns immutable copies of its adapter metadata', () => {
  expect(() => createFrameworkAdapterRegistry([htmlAdapter, htmlAdapter])).toThrow('Duplicate adapter ID: html');
  const publicModules = ['react'];
  const extensions = ['.html'];
  const adapter = { ...htmlAdapter, publicModules, extensions };
  const entries = [adapter];
  const registry = createFrameworkAdapterRegistry(entries);
  const registered = registry.require('html', enabled);
  entries.pop();
  publicModules.push('extra');
  extensions.push('.extra');
  expect(registry.ids).toEqual(['html']);
  expect(registered).not.toBe(adapter);
  expect(registered.publicModules).toEqual(['react']);
  expect(registered.extensions).toEqual(['.html']);
  for (const value of [registry, registry.ids, registered, registered.publicModules, registered.extensions, frameworkAdapterRegistry, styleAdapterRegistry, styleAdapterRegistry.ids]) {
   expect(Object.isFrozen(value)).toBe(true);
  }
 });

 it('exposes the exact legacy public modules and usable Wave 0 IDs', () => {
  expect(frameworkAdapterRegistry.ids).toEqual(['html', 'react']);
  expect(styleAdapterRegistry.ids).toEqual(['css', 'css-modules']);
  for (const id of frameworkAdapterRegistry.ids) {
   expect(frameworkAdapterRegistry.require(id, enabled).publicModules).toEqual(legacyPublicModules);
  }
  for (const id of styleAdapterRegistry.ids) {
   expect(styleAdapterRegistry.require(id, enabled).id).toBe(id);
  }
 });

 it.each(['unrecognized', 'https://example.test/plugin', './custom.ts', '/tmp/plugin.js', 'vite:react'])(
  'rejects unknown ID %s on either registry even with all known IDs enabled', (id) => {
   const all = new Set(ADAPTER_IDS);
   expectCode(() => frameworkAdapterRegistry.require(id, all), 'unsupported_adapter');
   expectCode(() => styleAdapterRegistry.require(id, all), 'unsupported_adapter');
  },
 );

 it('distinguishes known disabled IDs from unknown or unimplemented IDs', () => {
  const none = new Set<never>();
  expectCode(() => frameworkAdapterRegistry.require('react', none), 'adapter_disabled');
  expectCode(() => styleAdapterRegistry.require('css-modules', none), 'adapter_disabled');
  expectCode(() => styleAdapterRegistry.require('html', none), 'unsupported_adapter');
  for (const id of ['vue', 'svelte'] as const) {
   expectCode(() => frameworkAdapterRegistry.require(id, enabled), 'adapter_disabled');
   expectCode(() => frameworkAdapterRegistry.require(id, new Set([...enabled, id])), 'unsupported_adapter');
  }
  for (const id of ['sass', 'tailwind'] as const) {
   expectCode(() => styleAdapterRegistry.require(id, enabled), 'adapter_disabled');
   expectCode(() => styleAdapterRegistry.require(id, new Set([...enabled, id])), 'unsupported_adapter');
  }
 });

 it('validates capabilities and deduplicates styles in stage order', () => {
  expect(capabilitySchema.parse({ enabledAdapters: ADAPTER_IDS }).enabledAdapters).toEqual(ADAPTER_IDS);
  expect(capabilitySchema.safeParse({ enabledAdapters: ['react', 'react'] }).success).toBe(false);
  expect(capabilitySchema.safeParse({ enabledAdapters: ['vite:react'] }).success).toBe(false);
  expect(capabilitySchema.safeParse({ enabledAdapters: [], plugins: [] }).success).toBe(false);
  expect(orderStyleStages(['css', 'css-modules', 'tailwind', 'css', 'sass'])).toEqual(STYLE_STAGE_ORDER);
  expect(orderStyleStages(['css', 'sass', 'css'])).toEqual(['sass', 'css']);
 });
});

describe('entry plans and saved output', () => {
 it.each(['pages/home/index.html', 'screens/sub/view.html', 'artboard.html', 'docs/legacy.htm'])(
  'preserves HTML entry %s and its document bytes', (path) => {
   const source = { kind: 'html', path } as const;
   const html = '<p>Example</p>';
   expect(planArtboardOutput(source)).toBe(path);
   expect(htmlAdapter.entry(artboard(source), new Map([[path, new TextEncoder().encode(html)]])))
    .toEqual({ outputEntry: path, html });
   expectCode(() => htmlAdapter.entry(artboard(source), new Map()), 'missing_reference');
  },
 );

 it.each([undefined, 'default', 'Example'])('plans the React entry for export %s', (exportName) => {
  const source = { kind: 'react', path: 'screens/sub/view.tsx', exportName } as const;
  expect(planArtboardOutput(source)).toBe('index.html');
  const plan = reactAdapter.entry(artboard(source), new Map());
  expect(plan.outputEntry).toBe('index.html');
  expect(plan.html).toContain(`<script type="module" src="./${renderEntryModule}"></script>`);
  expect(plan.module).toContain('import*as entry from "./screens/sub/view.tsx"');
  expect(plan.module).toContain(`entry[${JSON.stringify(exportName ?? 'default')}]`);
  expect(plan.module).toContain('...window.__HELPRA_SCENARIO__.fixture,...props,scenario:window.__HELPRA_SCENARIO__.id');
 });

 it('plans the legacy HTML Web Component as a separate DS HTML entry', () => {
  const source = { kind: 'html', path: 'components/button.js', exportName: 'Button' } as const;
  expect(planArtboardOutput(source)).toBe(source.path);
  expect(htmlAdapter.extensions).toContain('.js');
  const target = capture(source);
  const plan = htmlAdapter.entry(target, new Map());
  expect(plan.outputEntry).toBe(planDsOutput(target));
  expect(plan.outputEntry).toMatch(/\.html$/);
  expect(plan.outputEntry).not.toBe(source.path);
  expect(plan.html).toContain('<article data-theme="light"><div class="ds-capture-sample" data-variant="sample">');
  expect(plan.module).toContain('import "./components/button.js"');
  expect(plan.module).toContain('globalThis.__dsRegisteredTag');
 });

 it('plans the same DS HTML shell for overview and React component capture', () => {
  const overview = { ...capture(), section: 'overview' } as const;
  const target = capture({ kind: 'react', path: 'components/button.tsx', exportName: 'Button' });
  const react = reactAdapter.entry(target, new Map());
  const overviewPlan = htmlAdapter.entry(overview, new Map());
  expect(overviewPlan.outputEntry).toBe(planDsOutput(overview));
  expect(overviewPlan.html).toContain('<article data-theme="light"><div class="ds-capture-sample">');
  expect(overviewPlan.module).toBeUndefined();
  expect(react.outputEntry).toBe(planDsOutput(overview));
  expect(react.module).toContain('preview["Button"]');
  const stringExport = capture({ kind: 'react', path: 'components/button.tsx', exportName: 'named-component' });
  expect(reactAdapter.entry(stringExport, new Map()).module).toContain('preview["named-component"]');
  expectCode(() => planDsOutput(capture({ kind: 'html', path: '../../button.js' })), 'invalid_input');
 });

 it.each(['.mts', '.cts', '.cjs', '.jsx', '.mjsx'])('advertises and plans legacy capture modules with extension %s', extension => {
  const member = 'components/CaseSensitive' + extension;
  for (const [kind, adapter] of [['html', htmlAdapter], ['react', reactAdapter]] as const) {
   expect(adapter.extensions).toContain(extension);
   const entry = { kind, path: member };
   expect(adapter.entry(capture(entry), new Map()).module).toContain(JSON.stringify('./' + member));
   expect(planArtboardOutput(entry)).toBe(kind === 'html' ? member : 'index.html');
   const uppercaseSuffix = { ...entry, path: 'components/CaseSensitive' + extension.toUpperCase() };
   expectCode(() => adapter.entry(capture(uppercaseSuffix), new Map()), 'unsupported_adapter');
  }
 });

 it('validates future SFC plans without enabling their adapters', () => {
  expect(planArtboardOutput({ kind: 'vue', path: 'components/Button.VUE' })).toBe('index.html');
  expect(planArtboardOutput({ kind: 'svelte', path: 'components/Button.svelte', exportName: 'default' })).toBe('index.html');
  expectCode(() => planArtboardOutput({ kind: 'vue', path: 'components/Button.tsx' }), 'invalid_input');
  expectCode(() => planArtboardOutput({ kind: 'react', path: 'screens/view.tsx', exportName: 'wrong-name' }), 'invalid_input');
  expectCode(() => planArtboardOutput({ kind: 'html', path: '../view.html' }), 'invalid_input');
 });

 it('mounts a registered custom element in every themed sample in Chromium', async () => {
  const source = { kind: 'html', path: 'components/PreviewButton.mts', exportName: 'PreviewButton' } as const;
  const target = capture(source, [
   { themeId: 'light', tokenCssHash: digest, props: {} },
   { themeId: 'dark', tokenCssHash: digest, props: {} },
  ]);
  const plan = htmlAdapter.entry(target, new Map());
  await withCapturePage(plan, source, `
   export class PreviewButton extends HTMLElement {
    connectedCallback() { this.textContent = this.closest('article')?.dataset.theme ?? ''; }
   }
   customElements.define('preview-button', PreviewButton);
   customElements.define('other-button', class extends HTMLElement {});
  `, async page => {
   const samples = page.locator('.ds-capture-sample > preview-button');
   await samples.nth(1).waitFor({ timeout: 5_000 });
   expect(await samples.allTextContents()).toEqual(['light', 'dark']);
   expect(await page.locator('.ds-capture-sample > other-button').count()).toBe(0);
  });
 });

 it('mounts the selected React export with separate props and literal theme and variant values in Chromium', async () => {
  const source = { kind: 'react', path: 'components/PreviewButton.mts', exportName: 'PreviewButton' } as const;
  const dark = 'dark" data-added="yes';
  const label = '</script><strong>Label</strong>';
  const variant = 'sample"&variant';
  const target = capture(source, [
   { themeId: 'light', tokenCssHash: digest, props: { label: 'Save' } },
   { themeId: dark, tokenCssHash: digest, props: { label } },
  ], variant);
  const plan = reactAdapter.entry(target, new Map());
  await withCapturePage(plan, source, `
   import { createElement } from 'react';
   export function PreviewButton({ label }: { label: string }) { return createElement('button', {}, label); }
   export default () => createElement('p', {}, 'Wrong export');
  `, async page => {
   const samples = page.locator('.ds-capture-sample');
   await samples.nth(1).locator('button').waitFor({ timeout: 5_000 });
   expect(await samples.allTextContents()).toEqual(['Save', label]);
   expect(await page.locator('article').nth(1).getAttribute('data-theme')).toBe(dark);
   expect(await samples.nth(1).getAttribute('data-variant')).toBe(variant);
   expect(await page.locator('[data-added], strong').count()).toBe(0);
  });
 });

 const record = renderRecordSchema.parse({
  renderId: 'render-example', projectId: 'project-example', workingCopyId: 'wc-example', artboardId: 'board',
  contentRevision: digest, theme: 'light', scenario: 'demo', viewport: { width: 800, height: 600 },
  rendererVersion: 'helpra-web/0.5.7', dependencyDigest: digest, status: 'ready',
  previewUrl: 'http://preview.example.test/renders/render-example/pages/home/index.html',
  channelId: 'channel', diagnostics: [], createdAt: '2026-01-01T00:00:00.000Z',
 });
 const entryFile = 'pages/home/index.html';
 const root = `/builds/${record.renderId}/output`;
 const manifest = { root, entryFile, files: [entryFile, 'app.css'], renderId: record.renderId, dependencyDigest: digest,
  manifestSource: 'legacy-output' as const };
 const selected = selectPreviewOutput(record.renderId, root);

 it('validates the saved member, render identity and manifest membership', () => {
  expect(observedEntry(record, manifest, selected)).toBe(entryFile);
  expectCode(() => observedEntry(record, { ...manifest, renderId: 'render-other' }, selected), 'render_not_found');
  expectCode(() => observedEntry(record, { ...manifest, dependencyDigest: undefined }, selected), 'render_not_found');
  expectCode(() => observedEntry(record, { ...manifest, files: ['app.css'] }, selected), 'render_not_found');
  expectCode(() => observedEntry({ ...record, previewUrl: record.previewUrl?.replace('render-example', 'render-other') }, manifest, selected), 'render_not_found');
  expectCode(() => observedEntry({ ...record, previewUrl: record.previewUrl?.replace(entryFile, 'app.css') }, manifest, selected), 'render_not_found');
  expect(renderRecordSchema.safeParse({ ...record, member: entryFile }).success).toBe(false);
 });

 it('uses the historical URL fallback only when the manifest confirms index.html', () => {
  const saved = { ...record, previewUrl: undefined };
  expect(observedEntry(saved, { root, entryFile: 'index.html', files: ['index.html'], manifestSource: 'legacy-output' }, selected)).toBe('index.html');
  expectCode(() => observedEntry(saved, manifest, selected), 'render_not_found');
 });

 it.each(['../view.html', 'pages/../view.html', 'pages/%252e%252e/view.html', '/view.html', 'C:/view.html',
  'pages\\view.html', 'pages/\0view.html', '.system/view.html', '.git/button.js',
  'pages/.git/view.html', 'pages/node_modules/view.html', 'pages/credential-preview.html', 'pages/archive.pem'])(
  'rejects invalid or private member %s when planning or reading', (member) => {
   const source = { kind: 'html', path: member } as const;
   const saved = { ...record, previewUrl: `http://preview.example.test/renders/${record.renderId}/${member}` };
   expect(permittedFile(member)).toBe(false);
   expectCode(() => planArtboardOutput(source), 'invalid_input');
   expectCode(() => planDsOutput(capture(source)), 'invalid_input');
   expectCode(() => observedEntry(saved, { ...manifest, entryFile: member, files: [member] }, selected), 'render_not_found');
  },
 );

 it('permits a directory with a file extension and rejects encoded aliases in saved URLs', () => {
  const path = 'archive.pem/screens/view.html';
  expect(permittedFile(path)).toBe(true);
  const saved = { ...record, previewUrl: `http://preview.example.test/renders/${record.renderId}/${path}` };
  const output = { ...manifest, entryFile: path, files: [path] };
  expect(planArtboardOutput({ kind: 'html', path })).toBe(path);
  expect(planDsOutput(capture({ kind: 'html', path }))).toBe('__helpra-system-capture.html');
  expect(observedEntry(saved, output, selected)).toBe(path);
  const encoded = 'archive.pem/screens/%76iew.html';
  const encodedRecord = { ...saved, previewUrl: saved.previewUrl.replace(path, encoded) };
  expectCode(() => observedEntry(encodedRecord, { ...output, entryFile: encoded, files: [encoded] }, selected), 'render_not_found');
 });

 it('rejects double-encoded keys and preserves literal Cyrillic and spaces for all entry operations', () => {
  const member = 'screens/Главная страница.html';
  const source = { kind: 'html', path: member } as const;
  const previewUrl = `http://preview.example.test/renders/${record.renderId}/`;
  expect(planArtboardOutput(source)).toBe(member);
  expect(planDsOutput(capture(source))).toBe('__helpra-system-capture.html');
  expect(observedEntry({ ...record, previewUrl: previewUrl + member }, { ...manifest, entryFile: member, files: [member] }, selected)).toBe(member);

  const encoded = 'pages/%2576iew.html';
  const alias = { ...source, path: encoded };
  expectCode(() => planArtboardOutput(alias), 'invalid_input');
  expectCode(() => planDsOutput(capture(alias)), 'invalid_input');
  expectCode(() => observedEntry({ ...record, previewUrl: previewUrl + encoded },
   { ...manifest, entryFile: encoded, files: [encoded] }, selected), 'render_not_found');
 });

 it('rejects the global manifest fallback for an active generation without a replay manifest', async () => {
  await inTempDirectory(async state => {
   const builds = await previewBuildsRoot(state, true);
   const legacyRoot = path.join(builds, record.renderId, 'output');
   const output = { root: legacyRoot, entryFile, files: [entryFile, 'legacy.css'], sources: {}, diagnostics: [] };
   await mkdir(path.join(legacyRoot, path.dirname(entryFile)), { recursive: true });
   await mkdir(path.join(state, 'renders'));
   await writeFile(path.join(legacyRoot, entryFile), 'historical entry');
   await writeFile(path.join(legacyRoot, 'legacy.css'), '/* historical stylesheet */');
   await saveOutputManifest(state, record, output);
   const legacy = await loadSourcedPreviewOutput(state, record);
   expect(legacy.output.manifestSource).toBe('legacy-output');
   expect(observedEntry(record, legacy.output, legacy.selected)).toBe(entryFile);

   const staged = path.join(builds, 'staged', 'output');
   await mkdir(path.join(staged, path.dirname(entryFile)), { recursive: true });
   await writeFile(path.join(staged, entryFile), 'generation entry');
   await saveReplayManifest(record, { ...output, root: staged, files: [entryFile] });
   const root = await activatePreviewOutput(builds, record.renderId, staged);
   const pinned = selectPreviewOutput(record.renderId, root);
   const generation = await loadSourcedPreviewOutput(state, record);
   expect(generation.selected).toEqual(pinned);
   expect(generation.output).toMatchObject({ manifestSource: 'replay', manifestRoot: root, files: [entryFile] });
   expect(observedEntry(record, generation.output, pinned)).toBe(entryFile);
   expectCode(() => observedEntry(record, { ...generation.output, manifestSource: 'replay', manifestRoot: legacyRoot }, pinned), 'render_not_found');
   await rm(path.join(root, replayOutputManifest));

   const fallback = await loadPreviewOutput(state, record);
   expect(fallback.root).toBe(root);
   expect(fallback.files).toEqual([entryFile, 'legacy.css']);
   expect(hasCompletePreviewOutput(state, record)).toBe(false);
   const sourcedFallback = await loadSourcedPreviewOutput(state, record);
   expect(sourcedFallback.selected).toEqual(pinned);
   expect(sourcedFallback.output).toMatchObject({ root, files: fallback.files, manifestSource: 'legacy-output' });
   expectCode(() => observedEntry(record, sourcedFallback.output, pinned), 'render_not_found');
  });
 });

 it('binds an actual replay manifest to the selected output generation and supports the legacy root', async () => {
  await inTempDirectory(async state => {
   const member = 'archive.pem/screens/view.html';
   const saved = { ...record, previewUrl: `http://preview.example.test/renders/${record.renderId}/${member}` };
   const builds = await previewBuildsRoot(state, true);
   const build = path.join(builds, saved.renderId);
   async function writeOutput(root: string, content: string) {
    const document = path.join(root, member);
    await mkdir(path.dirname(document), { recursive: true });
    await writeFile(document, content);
    await saveReplayManifest(saved, { root, entryFile: member, files: [member], sources: {}, diagnostics: [] });
   }
   const readSelection = async () => selectPreviewOutput(saved.renderId, await resolvePreviewOutput(build));
   await writeOutput(path.join(build, 'output'), 'initial');
   const legacy = await readSelection();
   const { output: legacyOutput } = await loadSourcedPreviewOutput(state, saved);
   expect(legacy.storage).toBe('legacy-output');
   expect(observedEntry(saved, legacyOutput, legacy)).toBe(member);

   async function activate(name: string) {
    const staged = path.join(builds, name, 'output');
    await writeOutput(staged, name);
    return activatePreviewOutput(builds, saved.renderId, staged);
   }
   const firstRoot = await activate('first');
   const first = await readSelection();
   const { output: firstOutput } = await loadSourcedPreviewOutput(state, saved);
   expect(first).toEqual({ root: firstRoot, storage: 'generation', generation: path.basename(path.dirname(firstRoot)) });
   const savedJson = JSON.parse(await readFile(path.join(firstRoot, replayOutputManifest), 'utf8')) as unknown;
   expect(savedJson).not.toHaveProperty('generation');
   expect(observedEntry(saved, firstOutput, first)).toBe(member);

   await activate('second');
   const second = await readSelection();
   const { output: secondOutput } = await loadSourcedPreviewOutput(state, saved);
   expect(second).not.toEqual(first);
   expect(observedEntry(saved, secondOutput, second)).toBe(member);
   expectCode(() => observedEntry(saved, secondOutput, first), 'render_not_found');
   expectCode(() => observedEntry(saved, firstOutput, second), 'render_not_found');
   expectCode(() => observedEntry(saved, legacyOutput, second), 'render_not_found');
   if (second.storage !== 'generation') throw new Error('Expected an active generation');
   expectCode(() => observedEntry(saved, secondOutput, { ...second, generation: 'other' }), 'render_not_found');
  });
 });
});

it('discovers real legacy references and reports incomplete source facts', async () => {
 const facts = await htmlAdapter.inspect({ owner: 'pages/index.html', text: '<img src="../a.svg">' });
 expect(facts.references).toEqual([{ owner: 'pages/index.html', kind: 'asset', value: '../a.svg' }]);
 expect(facts.partial).toBe(true);
 expect(facts.coverage).toMatchObject({ complete: false });
});

it('selects CSS Modules by flag or extension and reads their composes dependency', () => {
 const unit: StyleSource = { owner: 'styles/button.css', text: '.button {composes: base from "./base.module.css"}',
  block: null, syntax: 'css', modules: true };
 expect(cssAdapter.matches(unit)).toBe(true);
 expect(cssModulesAdapter.matches(unit)).toBe(true);
 expect(cssModulesAdapter.matches({ ...unit, owner: 'styles/button.module.css', modules: false })).toBe(true);
 expect(cssModulesAdapter.matches({ ...unit, modules: false })).toBe(false);
 expect(cssModulesAdapter.matches({ ...unit, syntax: 'scss' })).toBe(false);
 expect(cssModulesAdapter.references(unit)).toEqual([{ owner: unit.owner, value: './base.module.css', kind: 'asset' }]);
});

it('passes CSS bytes through unchanged and reports only its checked style dependencies', async () => {
 const unit: StyleSource = { owner: 'main.module.css', text: '.a { color: red }', block: null, syntax: 'css', modules: true };
 const from = { locator: 'snapshot', member: unit.owner, digest };
 const edge: CheckedEdge = { from, to: { ...from, member: 'theme.css' }, request: './theme.css',
  kind: 'css-import', format: 'css', suffix: '', origin: 'source', conditions: [] };
 let budgetChecks = 0;
 const manifest = { member: 'manifest.json', sha256: digest, size: 2 };
 const host: BuildHost = {
  inputs: new Map(),
  plan: {
   framework: 'html', styles: ['css-modules', 'css'], policyVersion: 1, snapshotDigest: digest,
   scopeDigest: digest, candidateDigest: digest, themeDigest: digest, graphDigest: digest, projectionDigest: digest,
   target: artboard({ kind: 'html', path: 'index.html' }), targetDigest: digest, shellDigest: digest,
   shell: { entryFile: 'index.html', script: null, templateVersion: '1', templateHash: digest,
    sdkHash: digest, tokenCssHash: digest, themeAliasesHash: digest, bindingLayoutHash: digest },
   inventory: manifest, evidence: manifest, planDigest: digest,
  },
  evidence: {
   candidates: [], themeAliases: '', componentDirs: [], importSpecifier: null, projections: [],
   edges: [edge, edge, { ...edge, origin: 'vendor', to: { ...edge.to, member: 'unrelated.css' } }],
  },
  assets: { descriptor: () => manifest, async *chunks() { yield new Uint8Array(); } },
  virtual: { issue: () => '', authorize: () => undefined, read: () => undefined },
  checkBudget() { budgetChecks++; },
 };
 const expected = { css: unit.text, dependencies: ['theme.css'] };
 await expect(cssAdapter.transform(unit, host)).resolves.toEqual(expected);
 await expect(cssModulesAdapter.transform(unit, host)).resolves.toEqual(expected);
 expect(budgetChecks).toBe(2);
 await expect(htmlAdapter.plugins(host)).resolves.toEqual([]);
 await expect(reactAdapter.plugins(host)).resolves.toEqual([]);
});

it('loads actual metadata modules in fresh Node without resolving Vite or compilers', () => {
 const root = fileURLToPath(new URL('../../', import.meta.url));
 const probe = `
  import { isBuiltin, registerHooks } from 'node:module';
  const packages = /(?:^|\\/)(?:vite|sass|vue|svelte|tailwindcss|lightningcss|typescript|@vitejs|@vue|@tailwindcss)(?:\\/|$)/;
  let contractOnly = true;
  const hook = registerHooks({
   resolve(specifier, context, nextResolve) {
    if (packages.test(specifier) || contractOnly && isBuiltin(specifier)) {
     throw new Error('Unexpected metadata dependency: ' + specifier);
    }
    const result = nextResolve(specifier, context);
    if (packages.test(result.url)) throw new Error('Unexpected metadata dependency: ' + result.url);
    return result;
   },
  });
  await import('./src/contracts/render-adapters.ts');
  contractOnly = false;
  for (const file of ['types', 'registry', 'html', 'react', 'css', 'css-modules']) {
   await import('./src/render/adapters/' + file + '.ts');
  }
  // Confirm the hook sees resolution from both import() and require().
  for (const load of [() => import('vite'), async () => (await import('node:module')).createRequire(import.meta.url)('lightningcss')]) {
   await load().then(() => { throw new Error('Dependency probe was bypassed'); }, error => {
    if (!error.message.startsWith('Unexpected metadata dependency: ')) throw error;
   });
  }
  hook.deregister();
  console.log('Metadata import verified');
 `;
 const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', probe],
  { cwd: root, encoding: 'utf8', timeout: 20_000 });
 expect(result.error).toBeUndefined();
 expect(result.status, result.stderr).toBe(0);
 expect(result.stdout.trim()).toBe('Metadata import verified');
});
