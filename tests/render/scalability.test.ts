import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as projectPaths from '../../src/project/paths.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { collectRenderClosure } from '../../src/render/inputs.js';
import { sourceMap } from '../../src/render/source-map.js';
import { inputReferences, resolveInputReference } from '../../src/render/input-references.js';
import { buildPreview, readBuiltFile } from '../../src/render/build.js';
import type { SnapshotReader } from '../../src/contracts/project-read.types.js';
import { renderHarness } from './harness.js';

vi.mock('node:fs/promises', { spy: true });

afterEach(() => { vi.restoreAllMocks(); });

describe('selected immutable build inputs', () => {
 it('builds preserved HTML navigation without copying its target or weakening required image inputs', async () => {
  const h = await renderHarness();
  try {
   await fs.writeFile(path.join(h.root, 'src/landing.html'), '<!doctype html><html><body><a href="./SetupDataFolder.en.dc.html">Setup</a><map><area href="./navigated.html"></map><img src="../assets/helpra-mark.svg"></body></html>');
   await fs.writeFile(path.join(h.root, 'src/navigated.html'), '<script type="module">import(computed)</script>');
   const revision = await h.workspace.revision(h.project.workingCopyId);
   await h.workspace.ensureSnapshot(h.project.workingCopyId, revision.contentRevision);
   const read = vi.spyOn(projectPaths, 'readProjectBytes');
   const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: revision.contentRevision });
   expect(record.status, JSON.stringify(record.diagnostics)).toBe('ready');
   const response = await fetch(record.previewUrl ?? '');
   expect(response.status).toBe(200);
   const html = await response.text();
   expect(html).toContain('href="./SetupDataFolder.en.dc.html"');
   expect(html).toContain('href="./navigated.html"');
   expect(read.mock.calls.some(([, file]) => file.endsWith('/files/src/navigated.html'))).toBe(false);
   const output = JSON.parse(await fs.readFile(path.join(h.dir, 'renderer/renders', `${record.renderId}.output.json`), 'utf8'));
   expect(output.files.some((file: string) => file.endsWith('.svg'))).toBe(true);
   expect(output.files.some((file: string) => file.endsWith('navigated.html'))).toBe(false);
  } finally { await h.close(); }
 });

 it.each([
  'import type {Thing} from "type-only-package";',
  'import type Thing from "type-only-package";',
  'import {type Thing, type Other} from "type-only-package";',
  'export type {Thing} from "type-only-package";',
  'export type * from "type-only-package";',
  'export {type Thing, type Other} from "type-only-package";',
 ])('omits explicit type-only module dependencies: %s', (source) => {
  expect(inputReferences('src/entry.ts', new TextEncoder().encode(source))).toEqual([]);
 });

 it.each([
  'import "value-package";',
  'import {} from "value-package";',
  'import Default, {type Thing} from "value-package";',
  'import {type Thing, value} from "value-package";',
  'export {} from "value-package";',
  'export {type Thing, value} from "value-package";',
 ])('keeps value, mixed and side-effect module dependencies: %s', (source) => {
  expect(inputReferences('src/entry.ts', new TextEncoder().encode(source))).toEqual([{ value: 'value-package', kind: 'module' }]);
 });

 it.each<[string, string[], string]>([
  ['button.js', ['button.tsx'], 'button.tsx'],
  ['button.js', ['button.js', 'button.ts', 'button.tsx'], 'button.js'],
  ['button.js', ['button.ts', 'button.tsx'], 'button.ts'],
  ['button.jsx', ['button.tsx'], 'button.tsx'],
  ['button.mjs', ['button.mts'], 'button.mts'],
  ['button.cjs', ['button.cts'], 'button.cts'],
  ['button', ['button.ts', 'button.js'], 'button.js'],
  ['button', ['button.js', 'button.mjs'], 'button.mjs'],
  ['button', ['button/index.ts', 'button/index.mts'], 'button/index.mts'],
 ])('matches controlled module resolution for %s', (reference, files, selected) => {
  const members = new Set(files.map((file) => `src/${file}`));
  expect(resolveInputReference('src/entry.tsx', { kind: 'module', value: `./${reference}` }, members)).toBe(`src/${selected}`);
 });

 it('rejects an unsupported directory package entry instead of silently choosing its index', () => {
  expect(() => resolveInputReference('src/entry.tsx', { kind: 'module', value: './package' }, new Set(['src/package/package.json', 'src/package/index.js']))).toThrow('explicit source file');
 });

 it('builds JS-output TSX imports and prefers MJS/JS members in the actual controlled Vite build', async () => {
  const h = await renderHarness();
  try {
   const original = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
   const sources = new Map(Object.entries({
    'src/entry.tsx': 'import type {Thing} from "type-only-package";export type {Other} from "./missing-types";import {Button} from "./button.js";import choice from "./choice";import folder from "./folder";export default ()=> <main><Button/>{choice}{folder}</main>;',
    'src/button.tsx': 'export const Button=()=> <button data-design-id="resolved-button">TSX resolved</button>;',
    'src/choice.mjs': 'export default "MJS preferred";',
    'src/choice.js': 'export default "wrong JS";',
    'src/choice.ts': 'export default "wrong TS";',
    'src/folder/index.js': 'export default "JS index preferred";',
    'src/folder/index.ts': 'export default "wrong TS index";',
   }).map(([file, content]) => [file, new TextEncoder().encode(content)]));
   const snapshot = await h.workspace.getSnapshot(h.project.workingCopyId, original.contentRevision);
   const files = [...sources].map(([file, bytes]) => ({ path: file, size: bytes.length, hash: projectPaths.hashBytes(bytes) })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
   const revision = projectPaths.hashBytes(JSON.stringify(files.map(({ path: file, hash }) => ({ path: file, hash }))));
   const reader: SnapshotReader = {
    record: { ...snapshot, contentRevision: revision, files }, members: new Map(files.map((file) => [file.path, file])),
    async readBytes(file) { const bytes = sources.get(file); if (!bytes) throw new Error('Missing test source'); return bytes; },
    async readFile(file) { const bytes = await this.readBytes(file); return { path: file, content: new TextDecoder().decode(bytes), hash: projectPaths.hashBytes(bytes) }; },
   };
   const inputs = await collectRenderClosure(reader, ['src/entry.tsx']);
   expect([...inputs.keys()].sort()).toEqual(['src/button.tsx', 'src/choice.mjs', 'src/entry.tsx', 'src/folder/index.js']);
   const board = h.topology.artboards.find(({ value }) => value.entrypoint.kind === 'react')?.value;
   if (!board) throw new Error('Missing React test board');
   const output = await buildPreview({ inputs, record: { ...original, renderId: `render-${randomUUID()}`, contentRevision: revision, scenario: 'default' }, artboard: { ...board, entrypoint: { kind: 'react', path: 'src/entry.tsx' }, scenario: { id: 'default' } }, stateDir: path.join(h.dir, 'renderer'), controlOrigin: h.controlOrigin, tokenCss: '' });
   expect(output.sources['resolved-button']).toMatchObject({ path: 'src/button.tsx' });
   const scripts = await Promise.all(output.files.filter((file) => file.endsWith('.js')).map(async (file) => new TextDecoder().decode(await readBuiltFile(output, file))));
   expect(scripts.join('\n')).toContain('MJS preferred');
   expect(scripts.join('\n')).toContain('JS index preferred');
   expect(scripts.join('\n')).not.toContain('wrong TS');
  } finally { await h.close(); }
 });

 it('reads one manifest, copies only the selected closure and preserves repeated IDs in unrelated layouts', async () => {
  const h = await renderHarness();
  try {
   for (let index = 0; index < 80; index++) await fs.writeFile(path.join(h.root, `src/unrelated-${index}.html`), '<h1 data-design-id="hero-title">Unrelated</h1><script type="module">import(computed)</script>');
   const revision = await h.workspace.revision(h.project.workingCopyId);
   await h.workspace.ensureSnapshot(h.project.workingCopyId, revision.contentRevision);
   const read = vi.spyOn(projectPaths, 'readProjectBytes');
   const manifestRead = vi.spyOn(projectPaths, 'readProjectFile');
   const write = vi.mocked(fs.writeFile);
   write.mockClear();
   const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: revision.contentRevision });
   expect(record.status, JSON.stringify(record.diagnostics)).toBe('ready');
   const manifestReads = manifestRead.mock.calls.filter(([, file]) => file === `${historyPrefix(revision.contentRevision)}/manifest.json`);
   expect(manifestReads).toHaveLength(1);
   expect(read.mock.calls.some(([, file]) => file.includes('/files/src/unrelated-'))).toBe(false);
   const copied = write.mock.calls.map(([file]) => String(file)).filter((file) => file.includes(`${path.sep}input${path.sep}`));
   expect(copied.some((file) => file.endsWith(path.join('src', 'landing.html')))).toBe(true);
   expect(copied.some((file) => file.includes('unrelated-'))).toBe(false);
   const output = JSON.parse(await fs.readFile(path.join(h.dir, 'renderer/renders', `${record.renderId}.output.json`), 'utf8'));
   expect(output.sources['hero-title']).toMatchObject({ path: 'src/landing.html' });
   expect(output.offlineHtml).toBeUndefined();
   await expect(fs.access(path.join(h.dir, 'renderer/builds', record.renderId, 'input'))).rejects.toMatchObject({ code: 'ENOENT' });
   expect((await fetch(record.previewUrl ?? '')).status).toBe(200);
   expect(record.diagnostics.some((item) => item.code === 'selected_dependency_verification')).toBe(true);
   await fs.writeFile(path.join(h.root, historyPrefix(revision.contentRevision), 'files/src/unrelated-0.html'), 'corrupt unrelated history');
   expect((await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: record.artboardId, contentRevision: revision.contentRevision })).renderId).toBe(record.renderId);
   await expect(h.workspace.getSnapshot(h.project.workingCopyId, revision.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  } finally { await h.close(); }
 });

 it('removes materialized input after a failed build and keeps the previous output available', async () => {
  const h = await renderHarness();
  try {
   const good = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
   expect(good.status).toBe('ready');
   // The missing export fails at bundle time, after the input has been materialized.
   await fs.writeFile(path.join(h.root, 'src/landing.html'), '<html><body><script type="module">export { missingExport }</script></body></html>');
   const write = vi.mocked(fs.writeFile);
   write.mockClear();
   const failed = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: good.artboardId });
   expect(failed.status).toBe('stale');
   const copied = write.mock.calls.map(([file]) => String(file)).filter((file) => file.endsWith(path.join('input', 'src', 'landing.html')));
   expect(copied).not.toHaveLength(0);
   for (const file of copied) await expect(fs.access(path.dirname(path.dirname(file)))).rejects.toMatchObject({ code: 'ENOENT' });
   expect((await fetch(good.previewUrl ?? '')).status).toBe(200);
   expect(failed.renderId).toBe(good.renderId);
  } finally { await h.close(); }
 });

 it('includes supported HTML templates, CSS module dependencies, static module imports and URL assets', async () => {
  const h = await renderHarness();
  try {
   const inputs = {
    'src/closure.html': '<meta name="twitter:image" content="../assets/closure.svg"><template><img srcset="../assets/closure.svg 1x"></template><script type="module">import "./closure";</script>',
    'src/closure.ts': 'import "./closure.module.css";export { value } from "./closure-child";const icon = new URL("../assets/closure.svg", import.meta.url);',
    'src/closure-child.ts': 'export const value = 1;',
    'src/closure.module.css': '.x{composes:y from "./closure-base.module.css";background:url(../assets/closure.svg)}',
    'src/closure-base.module.css': '.y{color:red}',
    'assets/closure.svg': '<svg/>',
   };
   for (const [file, content] of Object.entries(inputs)) await fs.writeFile(path.join(h.root, file), content);
   const revision = await h.workspace.revision(h.project.workingCopyId);
   const reader = await h.workspace.openSnapshot(h.project.workingCopyId, revision.contentRevision);
   const closure = await collectRenderClosure(reader, ['src/closure.html']);
   expect([...closure.keys()].sort()).toEqual(Object.keys(inputs).sort());
   const selected = new Map([['src/closure.html', new TextEncoder().encode('<template><p data-design-id="inside">A</p></template>')]]);
   expect(sourceMap(selected).inside).toMatchObject({ path: 'src/closure.html' });
  } finally { await h.close(); }
 });
});
