import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Diagnostic } from '../../src/contracts/common.js';
import { collectLocalDependencies } from '../../src/project/dependencies.js';
import { inputReferences } from '../../src/render/input-references.js';
import { analyzeSource } from '../../src/system/source-analysis.js';

describe('navigation and required source dependencies', () => {
 let root: string;
 beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'helpra-dependencies-')); await mkdir(path.join(root, 'src')); });
 afterEach(async () => { await rm(root, { recursive: true, force: true }); });
 const collect = async (source: string) => {
  await writeFile(path.join(root, 'src/index.html'), source);
  return collectLocalDependencies(root, ['src/index.html']);
 };

 it('preserves navigation markup without loading missing or existing HTML destinations', async () => {
  const source = '<a href="./SetupDataFolder.en.dc.html">Open setup</a><area href="./existing.html"><a href="./route">Route</a>';
  await writeFile(path.join(root, 'src/existing.html'), '<img src="missing-navigated-asset.svg">');
  expect(await collect(source)).toEqual(['src/index.html']);
  expect(await readFile(path.join(root, 'src/index.html'), 'utf8')).toBe(source);
  expect(inputReferences('src/index.html', new TextEncoder().encode(source))).toEqual([]);
 });

 it.each([
  ['../../outside', 'path_outside_root'], ['../node_modules/package/index.js', 'forbidden_path'],
 ])('rejects a component importing an excluded project path (%s)', async (specifier, code) => {
  await mkdir(path.join(root, 'components'));
  await writeFile(path.join(root, 'components/entry.ts'), 'import ' + JSON.stringify(specifier));
  await expect(collectLocalDependencies(root, ['components/entry.ts'])).rejects.toMatchObject({ code });
 });

 it('records syntax errors in draft inventories and rejects them during dependency verification', async () => {
  await mkdir(path.join(root, 'components'));
  await writeFile(path.join(root, 'src/entry.ts'), 'import { Button } from "../components"');
  await writeFile(path.join(root, 'components/index.ts'), 'export { Button from "./Button"');
  await writeFile(path.join(root, 'components/Button.ts'), 'export const Button = 1');
  const warnings: Diagnostic[] = [];
  expect(await collectLocalDependencies(root, ['src/entry.ts'], undefined, warnings)).toContain('components/Button.ts');
  expect(warnings).toMatchObject([{ code: 'invalid_input', path: 'components/index.ts' }]);
  await expect(collectLocalDependencies(root, ['src/entry.ts'])).rejects.toMatchObject({ code: 'invalid_input', details: { path: 'components/index.ts' } });
 });

 it('keeps navigation out of the usage analyzer while retaining real stylesheet and module imports', () => {
  const source = '<a href="./missing.html">Open</a><area href="./missing-area.html"><link rel="stylesheet" href="./required.css"><script type="module" src="./required.js"></script>';
  const analysis = analyzeSource('src/index.html', source);
  expect(analysis.imports.map((entry) => entry.specifier)).toEqual(['./required.css', './required.js']);
  expect(inputReferences('src/index.html', new TextEncoder().encode(source))).toEqual([{ value: './required.css', kind: 'asset' }, { value: './required.js', kind: 'module' }]);
 });

 it('reads CSS imports through comments and ignores imports inside comments and strings', () => {
  const css = [
   "/* @import './unused.css'; */",
   "@import /* explanation",
   "spanning lines */ url('./theme/*literal*/base.css');",
   ".rule::after { content: \"@import './example.css';\"; }",
  ].join('\n');
  expect(analyzeSource('src/style.css', css).imports).toEqual([
   { specifier: './theme/*literal*/base.css', bindings: [], dynamic: false, line: 2 },
  ]);
 });

 it.each([
  '<img src="./missing.svg">',
  '<img src="./missing">',
  '<link rel="stylesheet" href="./missing.css">',
  '<link rel="stylesheet" href="./missing">',
  '<script type="module">import "./missing.js";</script>',
  '<svg><use href="./missing.svg#symbol"></use></svg>',
 ])('still requires an actual resource or module: %s', async (source) => {
  await expect(collect(source)).rejects.toMatchObject({ code: 'missing_reference' });
 });

 it.each([
  '<img src="../.system/local/secret.html">',
  '<link rel="stylesheet" href="../.system/local/secret.css">',
  '<svg><use href="../.system/local/secret.svg#symbol"></use></svg>',
  '<a href="./missing.html" style="background:url(../.system/local/secret.svg)">Open</a>',
 ])('preserves private resource path rejection: %s', async (source) => {
  await expect(collect(source)).rejects.toMatchObject({ code: 'forbidden_path' });
 });
});
