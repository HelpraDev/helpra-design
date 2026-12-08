import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { build, type Plugin } from 'vite';
import { expect, it } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import { renderEntryModule } from '../../src/contracts/render-adapters.js';
import { COMPONENT_BARREL } from '../../src/project/component-library.js';
import { resolveModuleMember } from '../../src/project/module-resolution.js';
import { hashBytes } from '../../src/project/paths.js';
import { guardPlugin } from '../../src/render/adapters/guard.js';
import { resolvePackageRoots } from '../../src/render/adapters/package-roots.js';
import { materializeRuntimeProjection, type ProjectionInput, type RuntimeProjection } from '../../src/render/adapters/projection.js';
import type { CheckedEdge } from '../../src/render/adapters/types.js';
import { createVirtualMembers } from '../../src/render/adapters/virtual-members.js';
import { assertAssetClosure } from '../../src/render/asset-safety.js';
import { inputReferences, resolveInputReference } from '../../src/render/input-references.js';
import { collectRenderClosure } from '../../src/render/inputs.js';
import { CONTROLLED_MODULES, getControlledModules, isControlledModule } from '../../src/render/module-policy.constants.js';
import { launchChromium } from '../../src/render/replay.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const screen = 'pages/index.html';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect id="mark" width="10" height="10"/></svg>';
const projections = new Map<string, RuntimeProjection>();

function snapshot(files: Record<string, string>): Map<string, Uint8Array> {
 return new Map(Object.entries(files).map(([file, value]) => [file, encoder.encode(value)]));
}

async function temporary(run: (directory: string) => Promise<void>): Promise<void> {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-scoped-policy-'));
 try { await run(directory); }
 finally {
  await projections.get(directory)?.dispose();
  projections.delete(directory);
  await rm(directory, { force: true, recursive: true });
 }
}

type Settings = Omit<ProjectionInput, 'directory' | 'snapshot' | 'entryFile' | 'framework'> & {
 entryFile?: string;
 framework?: ProjectionInput['framework'];
};

async function project(directory: string, files: Record<string, string>, settings: Settings = {}): Promise<RuntimeProjection> {
 const projection = await materializeRuntimeProjection({
  directory: path.join(directory, 'projection'), snapshot: snapshot(files), entryFile: 'index.html', framework: 'html', ...settings,
 });
 projections.set(directory, projection);
 return projection;
}

async function compile(projection: RuntimeProjection, extra?: Plugin, outDir?: string) {
 const seen: { edge: CheckedEdge; id: string }[] = [];
 let failure: DesignError | undefined;
 const plugin = guardPlugin({
  projection,
  onResolved: (edge, id) => seen.push({ edge, id }),
  onError: (code, message) => { failure ??= new DesignError(code, message); },
 });
 const result = await build({
  root: projection.root, configFile: false, publicDir: false, envDir: false, envPrefix: [], mode: 'production',
  logLevel: 'silent', base: './',
  css: { transformer: 'lightningcss', postcss: { plugins: [] } }, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { preserveSymlinks: false, tsconfigPaths: false },
  oxc: { jsx: { runtime: 'automatic', importSource: 'react', development: false } },
  build: { write: outDir !== undefined, outDir, minify: false, assetsInlineLimit: 0, cssCodeSplit: false, modulePreload: false,
   rolldownOptions: { input: projection.entryFile } },
  plugins: extra ? [plugin, extra] : [plugin],
 }).catch((error: unknown) => { throw failure ?? error; });
 const outputs = Array.isArray(result) ? result : [result];
 const emitted = new Map<string, string | Uint8Array>();
 for (const bundle of outputs) if ('output' in bundle) for (const file of bundle.output) {
  emitted.set(file.fileName, file.type === 'asset' ? file.source : file.code);
 }
 return { seen, emitted };
}

async function inBrowser(emitted: ReadonlyMap<string, string | Uint8Array>, entry: string, check: (page: Page) => Promise<void>): Promise<void> {
 const chromium = await launchChromium();
 try {
  const page = await chromium.newPage();
  await page.route('**/*', route => {
   const url = new URL(route.request().url());
   const member = url.pathname.slice(1);
   const body = emitted.get(member);
   const contentType = member.endsWith('.html') ? 'text/html' : member.endsWith('.css') ? 'text/css'
    : member.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript';
   return url.origin === 'https://projection.example.test' && body !== undefined
    ? route.fulfill({ contentType, body: typeof body === 'string' ? body : Buffer.from(body) })
    : route.abort();
  });
  await page.goto('https://projection.example.test/' + entry);
  await check(page);
 } finally { await chromium.close(); }
}

it.each(['cache=42', 'label=small%20icon'])('uses the same discovery and Vite targets with passive query %s', query => temporary(async directory => {
 const files = {
  [screen]: `<link rel="stylesheet" href="../ui/main.css"><style>body{margin:0}</style><img class="icon" src="../img/icon.svg?${query}#mark"><script type="module" src="../ui/main.js"></script><script type="module">import {message} from "../ui/helper.js"; document.body.dataset.inline = message;</script>`,
  'ui/main.js': 'import { message } from "./helper.js"; document.body.dataset.module = message;',
  'ui/helper.ts': 'export const message: string = "snapshot";',
  'ui/main.css': `@import "./theme.css"; .icon{background-image:url(../img/icon.svg?${query}#mark)}`,
  'ui/theme.css': 'body { color: rgb(10, 20, 30) }',
  'img/icon.svg': svg,
 };
 const dry = assertAssetClosure(snapshot(files));
 const projection = await project(directory, files, { entryFile: screen });
 const { seen, emitted } = await compile(projection);
 const observed = seen.filter(({ edge }) => edge.to.locator === 'snapshot');
 for (const { edge } of observed) {
  expect(dry.get(edge.from.member)).toEqual(expect.arrayContaining([expect.objectContaining({ value: edge.request, member: edge.to.member })]));
 }
 expect(observed.map(({ edge }) => edge.to.member)).toEqual(expect.arrayContaining([
  'ui/main.js', 'ui/main.css', 'ui/helper.ts',
 ]));
 expect(dry.get('ui/main.css')).toEqual(expect.arrayContaining([
  expect.objectContaining({ member: 'ui/theme.css' }), expect.objectContaining({ member: 'img/icon.svg' }),
 ]));
 const browserSuffix = '?' + query + '#mark';
 expect(String(emitted.get(screen)).replaceAll('small icon', 'small%20icon')).toContain(browserSuffix);
 const styles = [...emitted].find(([name]) => name.endsWith('.css'))?.[1];
 expect(String(styles).replaceAll('small icon', 'small%20icon')).toContain(browserSuffix);
 const asset = [...emitted].find(([name]) => name.endsWith('.svg'))?.[1];
 expect(typeof asset === 'string' ? asset : asset && decoder.decode(asset)).toBe(svg);
 await inBrowser(emitted, screen, async page => {
  await page.locator('body[data-inline="snapshot"][data-module="snapshot"]').waitFor({ state: 'attached', timeout: 5_000 });
  expect(await page.locator('body').evaluate(body => getComputedStyle(body).color)).toBe('rgb(10, 20, 30)');
  const image = page.locator('img');
  expect(await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  expect(await image.evaluate((img: HTMLImageElement) => img.src)).toContain(browserSuffix);
  const background = await image.evaluate(img => getComputedStyle(img).backgroundImage.match(/^url\("(.*)"\)$/)?.[1]);
  expect(background && new URL(background).href).toContain(browserSuffix);
 });
}));

it('loads a checked lazy chunk with CSS and CJS in Chromium', () => temporary(async directory => {
 const projection = await project(directory, {
  'index.html': '<main></main><button>Load</button><script type="module" src="./main.js"></script>',
  'main.js': 'import shell from "./shell.cjs"; document.querySelector("button").onclick = async () => { document.querySelector("main").textContent = shell.prefix + (await import("./lazy.js")).value; };',
  'lazy.js': 'import "./lazy.css"; import words from "./words.cjs"; export const value = words.text;',
  'shell.cjs': 'module.exports = {prefix: "from "};',
  'words.cjs': 'module.exports = {text: "lazy"};',
  'lazy.css': 'main { color: rgb(23, 45, 67); }',
 });
 const { emitted } = await compile(projection);
 expect([...emitted.keys()].some(file => /\/lazy-[^/]+\.js$/.test(file))).toBe(true);
 await inBrowser(emitted, 'index.html', async page => {
  await page.getByRole('button').click();
  await page.getByText('from lazy', { exact: true }).waitFor({ timeout: 5_000 });
  expect(await page.locator('main').evaluate(main => getComputedStyle(main).color)).toBe('rgb(23, 45, 67)');
 });
}));

it.each(['\0vite/preload-helper.js', '\0vite/unrecognized'])('rejects tool request %j from a static issuer', request => temporary(async directory => {
 const projection = await project(directory, {
  'index.html': '<script type="module" src="./main.js"></script>',
  'main.js': 'import "./static.js";', 'static.js': 'console.log("static");',
 });
 await expect(compile(projection, {
  name: 'request-tool-from-static-issuer',
  async transform(_code, id) {
   if (id === projection.byMember('main.js')?.file) await this.resolve(request, id, { kind: 'import-statement' });
  },
 })).rejects.toMatchObject({ code: 'unresolved_dependency' });
}));

it.each(['author', 'generated'])('keeps a %s collision out of discovery and selects an independently reached DS barrel in Vite',
 issuer => temporary(async directory => {
 const specifier = issuer === 'generated' ? 'react' : 'lucide-react';
 const code = 'import {value} from "' + specifier + '"; import "./components/index.ts"; document.body.dataset.alias = value;';
 const files = {
  'index.html': issuer === 'generated' ? '<main></main>' : '<script type="module">' + code + '</script>',
  [COMPONENT_BARREL]: 'export {value} from "./widget";',
  'components/widget.ts': 'export const value = "design-system";',
 };
 const generated = issuer === 'generated' ? snapshot({
  'index.html': '<script type="module" src="./' + renderEntryModule + '"></script>', [renderEntryModule]: code,
 }) : undefined;
 const inventory = snapshot(files);
 expect(resolveInputReference('index.html', { kind: 'module', value: specifier }, inventory, [], specifier)).toBeUndefined();
 const projection = await project(directory, files, { importSpecifier: specifier, generated });
 expect(projection.has(COMPONENT_BARREL)).toBe(true);
 const { seen, emitted } = await compile(projection);
 expect(seen.find(({ edge }) => edge.request === specifier)?.edge).toMatchObject({
  from: { member: issuer === 'generated' ? renderEntryModule : 'index.html' }, to: { member: COMPONENT_BARREL },
 });
 await inBrowser(emitted, 'index.html', async page => {
  await page.locator('body[data-alias="design-system"]').waitFor({ state: 'attached', timeout: 5_000 });
 });
}));

it('keeps imported CSS Modules and their composed members on the verified projection', () => temporary(async directory => {
 const projection = await project(directory, {
  'index.html': '<div>Sample</div><script type="module" src="./screen.js"></script>',
  'screen.js': 'import styles from "./card.module.css"; document.querySelector("div").className = styles.card;',
  'card.module.css': '.card { composes: base from "./base.module.css"; color: rgb(13, 17, 23) }',
  'base.module.css': '.base { margin: 7px }',
 });
 const { emitted } = await compile(projection);
 await inBrowser(emitted, 'index.html', async page => {
  await page.locator('div[class]').waitFor({ timeout: 5_000 });
  expect(await page.locator('div').evaluate(div => getComputedStyle(div).margin)).toBe('7px');
 });
}));

it.each(['author', 'generated'])('returns missing_reference for a %s collided import without independent closure membership', issuer => temporary(async directory => {
 const specifier = issuer === 'generated' ? 'react' : 'lucide-react';
 const entry = '<script type="module">import * as value from "' + specifier + '";console.log(value);</script>';
 const files = { 'index.html': issuer === 'generated' ? '<main></main>' : entry, [COMPONENT_BARREL]: 'export {value} from "./button";' };
 const generated = issuer === 'generated' ? snapshot({ 'index.html': entry }) : undefined;
 const projection = await project(directory, files, { importSpecifier: specifier, generated });
 expect(projection.has(COMPONENT_BARREL)).toBe(false);
 await expect(compile(projection)).rejects.toMatchObject({ code: 'missing_reference' });
}));

it('uses one React module ID across the diamond and bundles CJS, scheduler, Lucide and JSX in Vite', () => temporary(async directory => {
 const projection = await project(directory, {
  'index.html': '<main></main><script type="module" src="./start.tsx"></script>',
  'start.tsx': `
   import React from 'react';
   import { createRoot } from 'react-dom/client';
   import { unstable_now } from 'scheduler';
   import { Activity } from 'lucide-react';
   import { left } from './left';
   import { right } from './right';
   createRoot(document.querySelector('main')).render(<section data-singleton={left === right && left === React} data-clock={typeof unstable_now()}><Activity /></section>);
  `,
  'left.ts': 'export { default as left } from "react";',
  'right.ts': 'export { default as right } from "react";',
 }, { framework: 'react' });
 const { seen, emitted } = await compile(projection);
 const react = seen.filter(({ edge }) => edge.request === 'react');
 expect(new Set(react.map(item => item.id)).size).toBe(1);
 expect(react.map(({ edge }) => edge.from.member)).toEqual(expect.arrayContaining(['left.ts', 'right.ts']));
 expect(seen.some(({ edge }) => edge.kind === 'require' && edge.origin === 'vendor' && edge.request === './cjs/scheduler.production.js')).toBe(true);
 expect(seen.some(({ edge }) => edge.request === 'react/jsx-runtime' && edge.origin === 'tool')).toBe(true);
 await inBrowser(emitted, 'index.html', async page => {
  await page.locator('section[data-singleton="true"][data-clock="number"] svg.lucide-activity').waitFor({ timeout: 5_000 });
 });
}));

it('rejects an unlisted relative edge from an installed vendor issuer in real Vite', () => temporary(async directory => {
 const projection = await project(directory, {
  'index.html': '<script type="module">import React from "react";console.log(React);</script>',
 });
 const entry = resolvePackageRoots({ framework: 'html', styles: [], policyVersion: 1 }).entry('react');
 if (!entry) throw new Error('Expected React vendor entry');
 expect((await lstat(path.join(entry.root, 'cjs/react.development.js'))).isFile()).toBe(true);
 expect(await lstat(entry.file)).toBeDefined();
 await expect(compile(projection, {
  name: 'request-unapproved-vendor-site',
  async transform(_code, id) {
   if (id === entry.file) await this.resolve('./cjs/react.development.js', id, { kind: 'require-call' });
  },
 })).rejects.toMatchObject({ code: 'unresolved_dependency' });
}));

it('pins virtual imports to the generated issuer and refuses unissued tool IDs and proxies', () => temporary(async directory => {
 const virtual = createVirtualMembers();
 const part = virtual.issue(renderEntryModule, 'script:0', 'js', 'export {text} from "./virtual-inner.js";');
 const foreign = createVirtualMembers();
 expect(virtual.authorize(part, 'index.html', 'esm')).toBeUndefined();
 expect(virtual.read('\0helpra:' + virtual.buildNonce + ':0.js')).toBeUndefined();
 expect(foreign.authorize(part, renderEntryModule, 'esm')).toBeUndefined();
 const generated = snapshot({ 'index.html': '<script type="module" src="./' + renderEntryModule + '"></script>',
  [renderEntryModule]: 'import {text} from ' + JSON.stringify(part) + ';document.body.dataset.virtual = text;' });
 const projection = await project(directory, {
  'index.html': '<main>original</main>', 'virtual-inner.js': 'export const text = "verified";',
 }, { generated, virtual });
 expect(await readFile(path.join(projection.directory, 'source', 'index.html'), 'utf8')).toBe('<main>original</main>');
 const { emitted } = await compile(projection);
 await inBrowser(emitted, 'index.html', async page => {
  await page.locator('body[data-virtual="verified"]').waitFor({ state: 'attached', timeout: 5_000 });
 });
 await expect(compile(projection, {
  name: 'request-unregistered-html-proxy',
  async transform(_code, id) {
   if (id === projection.entryFile) await this.resolve(id + '?html-proxy&index=999.js', id);
  },
 })).rejects.toMatchObject({ code: 'unresolved_dependency' });
 const authored = { directory: path.join(directory, 'authored'), snapshot: snapshot({
  'index.html': '<script type="module">import ' + JSON.stringify(part) + ';</script>',
 }), entryFile: 'index.html', framework: 'html' as const, virtual };
 await expect(materializeRuntimeProjection(authored)).rejects.toMatchObject({ code: 'unresolved_dependency' });
}));

it('does not stage fixtures, type declarations, descriptors or unreferenced DS inputs', () => temporary(async directory => {
 const projected = await project(directory, {
  'index.html': '<script type="module" src="./main.ts"></script>',
  'main.ts': 'import type {Shape} from "./types.d.ts"; import data from "./used.json"; const shape: Shape = data; console.log(shape);',
  'used.json': '{"value":1}',
  'types.d.ts': 'export type Shape = {value: number};',
  'fixture.json': '{"marker":"fixture"}',
  'component.json': '{"marker":"descriptor"}',
  'design-system/live.ts': 'export const marker = "unrelated";',
 }, { fixture: 'fixture.json' });
 expect(projected.members.map(member => member.member)).toEqual(['index.html', 'main.ts', 'used.json']);
 const { emitted } = await compile(projected);
 expect([...emitted.values()].map(value => typeof value === 'string' ? value : decoder.decode(value)).join('')).not.toMatch(/fixture|descriptor|unrelated/);
 await expect(compile(projected, {
  name: 'request-private-file',
  async transform(_code, id) {
   if (id === projected.entryFile) await this.resolve('./design-system/live.ts', id);
  },
 })).rejects.toMatchObject({ code: 'unresolved_dependency' });
}));

it.each(['./main.js?raw', './main.js?nothing', '../outside.js', 'svelte'])('rejects an unchecked module request %s', request => temporary(async directory => {
 await expect(project(directory, {
  'index.html': '<script type="module">import ' + JSON.stringify(request) + ';</script>', 'main.js': 'console.log("valid");',
 })).rejects.toBeInstanceOf(DesignError);
}));

it.each(['raw', 'inline', 'url', 'worker', 'sharedworker', 'init', 'import', 'no-inline', 'commonjs-proxy', 'html-proxy', 'raw-cache=1'])(
 'rejects passive loader query %s before native Vite asset handling', query => temporary(async directory => {
 await expect(project(directory, {
  'index.html': '<img src="./icon.svg?' + query + '#mark">', 'icon.svg': svg,
 })).rejects.toMatchObject({ code: 'unsupported_asset_reference' });
}));

it.each(['label=%', 'label=%2', 'label=%GG', 'label=%00', 'label=%7f', 'label=%2520', 'label=ok&raw=1', 'r%61w=1'])(
 'rejects unsafe encoding or loader keys in passive query %s', query => temporary(async directory => {
  await expect(project(directory, {
   'index.html': '<img src="./icon.svg?' + query + '#mark">', 'icon.svg': svg,
  })).rejects.toMatchObject({ code: 'unsupported_asset_reference' });
 }));

it('discovers TS import equals and classic HTML dynamic import before projecting their Vite targets', () => temporary(async directory => {
 const files = {
  'index.html': '<script type="module" src="./main.ts"></script><script>import("./classic.js").then(mod => document.body.dataset.classic = mod.text)</script>',
  'main.ts': 'import answer = require("./answer.cjs"); document.body.dataset.cjs = String(answer.value);',
  'answer.cjs': 'module.exports = {value: 42};',
  'classic.js': 'export const text = "from classic";',
 };
 const inputs = snapshot(files);
 const members = new Map([...inputs].map(([key, bytes]) => [key, { path: key, hash: hashBytes(bytes), size: bytes.byteLength }]));
 const reached = await collectRenderClosure({
  record: { available: true, contentRevision: hashBytes('snapshot'), createdAt: new Date(0).toISOString(), files: [...members.values()],
   coverage: { complete: true, known: members.size, unknown: 0, warnings: [] } },
  members,
  async readBytes(key) {
   const bytes = inputs.get(key);
   if (!bytes) throw new Error('Missing discovery fixture');
   return bytes;
  },
  async readFile() { throw new Error('Unexpected descriptor read'); },
 }, ['index.html'], []);
 expect([...reached.keys()].sort()).toEqual(Object.keys(files).sort());
 const projection = await project(directory, files);
 expect(projection.members.map(member => member.member).sort()).toEqual([...reached.keys()].sort());
 const { seen, emitted } = await compile(projection);
 expect(seen.some(({ edge }) => edge.kind === 'require' && edge.to.member === 'answer.cjs')).toBe(true);
 expect(emitted.get('index.html')).toMatch(/assets\/classic-[^"'\s]+\.js/);
 await inBrowser(emitted, 'index.html', async page => {
  await page.locator('body[data-cjs="42"][data-classic="from classic"]').waitFor({ state: 'attached', timeout: 5_000 });
 });
}));

it('rejects classic import spellings outside the Vite fallback in discovery and projection', () => temporary(async directory => {
 const html = '<script>import( "./classic.js" )</script>';
 expect(() => inputReferences('index.html', encoder.encode(html))).toThrow('Classic script import cannot be rewritten');
 await expect(project(directory, { 'index.html': html, 'classic.js': 'export {};' })).rejects.toMatchObject({
  code: 'unsupported_asset_reference',
 });
}));

it('allows data/page.json and blocks a descriptor declared by the selected topology', () => temporary(async directory => {
 const descriptor = 'canvases/alpha/pages/main/page.json';
 const files = {
  'index.html': '<script type="module">import data from "./data/page.json";document.body.dataset.info=data.name;</script>',
  'data/page.json': '{"name":"author data"}',
  [descriptor]: '{"name":"topology only"}',
 };
 const descriptors = new Set([descriptor]);
 const projection = await project(directory, files, { descriptors });
 expect(projection.has(descriptor)).toBe(false);
 const { seen, emitted } = await compile(projection);
 expect(seen.some(({ edge }) => edge.to.member === 'data/page.json')).toBe(true);
 await inBrowser(emitted, 'index.html', async page => {
  await page.locator('body[data-info="author data"]').waitFor({ state: 'attached', timeout: 5_000 });
 });
 await expect(materializeRuntimeProjection({
  directory: path.join(directory, 'blocked'), framework: 'html', entryFile: 'index.html', descriptors,
  snapshot: snapshot({ ...files, 'index.html': '<script type="module">import "./' + descriptor + '";</script>' }),
 })).rejects.toMatchObject({ code: 'missing_reference' });
}));

it.each(['fixture.json', 'types.d.ts', 'component.json'])('keeps an explicit runtime request for %s outside Vite', member => temporary(async directory => {
 await expect(project(directory, {
  'index.html': '<script type="module">import "./' + member + '";</script>',
  [member]: 'preparation-only',
 }, { fixture: 'fixture.json', descriptors: new Set(['component.json']) })).rejects.toMatchObject({ code: 'missing_reference' });
}));

it('rejects a loader suffix that was introduced after projection', () => temporary(async directory => {
 const projection = await project(directory, { 'index.html': '<script type="module" src="./main.js"></script>', 'main.js': 'console.log("checked");' });
 await expect(compile(projection, {
  name: 'request-unapproved-loader',
  async transform(_code, id) {
   if (id === projection.entryFile) await this.resolve('./main.js?raw', id);
  },
 })).rejects.toMatchObject({ code: 'unresolved_dependency' });
}));

it.each(['bytes', 'symlink'])('fails closed when a projected member is replaced by %s', replacement => temporary(async directory => {
 const projected = await project(directory, {
  'index.html': '<script type="module" src="./main.js"></script>', 'main.js': 'console.log("safe");',
 });
 const main = projected.byMember('main.js');
 if (!main) throw new Error('Expected a projected script');
 if (replacement === 'symlink') {
  const sibling = path.join(directory, 'other.js');
  await writeFile(sibling, 'console.log("safe");');
  await chmod(projected.root, 0o700);
  await rm(main.file);
  await symlink(sibling, main.file);
  await chmod(projected.root, 0o500);
 } else {
  await chmod(main.file, 0o600);
  await writeFile(main.file, 'console.log("edit");');
 }
 await expect(compile(projected)).rejects.toMatchObject({ code: replacement === 'symlink' ? 'symlink_escape' : 'unresolved_dependency' });
}));

it('runs Vite with read-only runtime directories and disposes the projection', () => temporary(async directory => {
 const output = path.join(directory, 'output');
 const projection = await project(directory, {
  'index.html': '<img src="./media/nested/icon.svg?cache=42#mark">',
  'media/nested/icon.svg': svg,
 });
 const { emitted } = await compile(projection, {
  name: 'check-projection-during-native-build',
  async transform(_code, id) {
   if (id !== projection.entryFile || process.platform === 'win32') return;
   for (const folder of ['', 'media', 'media/nested']) {
    expect((await lstat(path.join(projection.root, folder))).mode & 0o777).toBe(0o500);
   }
  },
 }, output);
 const asset = [...emitted.keys()].find(key => key.endsWith('.svg'));
 if (!asset) throw new Error('Expected emitted SVG');
 expect(await readFile(path.join(output, asset), 'utf8')).toBe(svg);
 await projection.dispose();
 await expect(lstat(projection.directory)).rejects.toMatchObject({ code: 'ENOENT' });
}));

it.each(['source', 'ancestor', 'link', 'linked ancestor'])('rejects %s as an output path before writing', kind => temporary(async directory => {
 const html = '<img src="./icon.svg">';
 const projection = await project(directory, { 'index.html': html, 'icon.svg': svg });
 const source = path.join(projection.directory, 'source');
 const alias = path.join(directory, 'alias');
 if (kind === 'link' || kind === 'linked ancestor') await symlink(source, alias, 'dir');
 const outputs: Record<string, string> = {
  source, ancestor: projection.directory, link: alias, 'linked ancestor': path.join(alias, 'missing', 'output'),
 };
 let reachedRendering = false;
 await expect(compile(projection, {
  name: 'track-start-of-native-output',
  config: () => ({ build: { emptyOutDir: true } }),
  renderStart() { reachedRendering = true; },
 }, outputs[kind])).rejects.toMatchObject({ code: kind.includes('link') ? 'symlink_escape' : 'forbidden_path' });
 expect(reachedRendering).toBe(false);
 expect(await readFile(path.join(source, 'index.html'), 'utf8')).toBe(html);
 await expect(lstat(path.join(source, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
}));

it('refuses a pre-existing output link at an emitted path before writing', () => temporary(async directory => {
 const html = '<main>original</main>';
 const projection = await project(directory, { 'index.html': html });
 const source = path.join(projection.directory, 'source', 'index.html');
 const output = path.join(directory, 'output');
 await mkdir(output);
 await symlink(source, path.join(output, 'index.html'));
 await expect(compile(projection, undefined, output)).rejects.toMatchObject({ code: 'symlink_escape' });
 expect(await readFile(source, 'utf8')).toBe(html);
}));

it('rechecks the passive source after native Vite reading', () => temporary(async directory => {
 const projection = await project(directory, { 'index.html': '<img src="./icon.svg">', 'icon.svg': svg });
 const member = projection.byMember('icon.svg');
 if (!member) throw new Error('Expected a projected SVG');
 await expect(compile(projection, {
  name: 'replace-passive-input-during-build',
  async generateBundle() {
   await chmod(member.file, 0o600);
   await writeFile(member.file, svg.replace('mark', 'edit'));
   await chmod(member.file, 0o400);
  },
 })).rejects.toMatchObject({ code: 'unresolved_dependency' });
}));

it.each(['passive bytes', 'unchecked asset', 'raw bundled source'])('rejects %s in the emitted bundle', alteration => temporary(async directory => {
 const script = 'console.log("projected JavaScript");';
 const projection = await project(directory, {
  'index.html': '<img src="./icon.svg"><script type="module" src="./main.js"></script>',
  'icon.svg': svg, 'main.js': script,
 });
 await expect(compile(projection, {
  name: 'change-native-output-before-validation',
  generateBundle(_options, bundle) {
   if (alteration === 'unchecked asset') {
    this.emitFile({ type: 'asset', fileName: 'unknown.svg', source: svg });
    return;
   }
   if (alteration === 'raw bundled source') {
    this.emitFile({ type: 'asset', fileName: 'raw.js', originalFileName: 'main.js', source: script });
    return;
   }
   const asset = Object.values(bundle).find(item => item.type === 'asset' && item.fileName.endsWith('.svg'));
   if (!asset || asset.type !== 'asset') throw new Error('Expected emitted SVG');
   asset.source = svg.replace('mark', 'edit');
  },
 })).rejects.toMatchObject({ code: 'unresolved_dependency' });
}));

it('rejects an output symlink after writing the verified bundle', () => temporary(async directory => {
 const projection = await project(directory, { 'index.html': '<img src="./icon.svg">', 'icon.svg': svg });
 const output = path.join(directory, 'output');
 await expect(compile(projection, {
  name: 'replace-written-asset-with-link',
  async writeBundle(_options, bundle) {
   const file = Object.keys(bundle).find(key => key.endsWith('.svg'));
   if (!file) throw new Error('Expected emitted SVG');
   await rm(path.join(output, file));
   await symlink(path.join(projection.root, 'icon.svg'), path.join(output, file));
  },
 }, output)).rejects.toMatchObject({ code: 'symlink_escape' });
}));

it('scopes the public set exactly and preserves legacy member lookup order', () => {
 const names = ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', 'scheduler', 'lucide-react'];
 expect(getControlledModules('html')).toEqual(names);
 expect(getControlledModules('react')).toEqual(names);
 expect(getControlledModules('css')).toEqual([]);
 expect(getControlledModules('css-modules', 'source')).toEqual([]);
 expect(Object.isFrozen(CONTROLLED_MODULES)).toBe(true);
 for (const request of ['React', 'react/package.json', 'lucide-react/icons', 'vue']) expect(isControlledModule(request, 'html')).toBe(false);
 const files = new Set(['view.ts', 'view/index.js', 'dir/index.js', 'dir/package.json']);
 expect(resolveModuleMember('view.js', files)).toBe('view.ts');
 expect(() => resolveModuleMember('dir', files)).toThrow('Directory package entrypoints require an explicit source file');
});
