import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Artboard, Manifest } from '../../src/contracts/project.js';
import { createDemoProject, createSkeleton, loadProject } from '../../src/project/index.js';
import { publicScreenPoolPath } from '../../src/project/screen-definitions.js';
import { SCREEN_CONSTANTS_PATH } from '../../src/contracts/screen-constants.js';

export const releaseSha = '5511e0cb5634918131069b84a76c41eca44d9b3a';
const releaseVersion = '0.1.7';
export const themes = ['light', 'dark'] as const;
export const viewport = { width: 480, height: 320 };
export const dsViewport = { width: 1280, height: 720 };
export const browserContext = { viewport, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' } as const;
export const fonts = ['latin', 'cyrillic'].map(script => `inter-${script}-wght-normal.woff2`);
export const collisionBoards = ['collision-reached', 'collision-unreached', 'generated-react'] as const;
export type CollisionBoard = typeof collisionBoards[number];
export function isCollisionBoard(name: BoardName): name is CollisionBoard {
  return collisionBoards.some(board => board === name);
}
export const barrel = 'components/index.ts';
export const assetFont = (file: string) => `assets/fonts/${file}`;
export const controlledImports = ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', 'scheduler', 'lucide-react'];

const fontCss = fonts.map((file, index) => `@font-face{font-family:Fixture Inter;src:url(../${assetFont(file)});font-weight:100 900;${index ? 'unicode-range:U+0400-052F' : 'unicode-range:U+0000-00FF'}}`).join('\n');
const sheet = `${fontCss}
:root{background:var(--hd-semantic-color-background);color:var(--hd-semantic-color-text)}
body{margin:20px;font:500 16px/1.5 Fixture Inter,sans-serif}
[data-design-id="sample"]{display:block;width:300px;padding:12px;border-radius:6px;background:var(--hd-semantic-color-primary);color:var(--hd-semantic-color-primary-text)}
svg{vertical-align:middle}
`;

const badge = `export class FixtureBadge extends HTMLElement {
  connectedCallback() {
    this.attachShadow({mode:"open"}).innerHTML =
      '<style>:host{display:inline-block;padding:8px 12px;color:var(--hd-semantic-color-primary-text);background:var(--hd-semantic-color-primary);border-radius:6px}</style><span>Web Component</span>';
  }
}
customElements.define("fixture-badge", FixtureBadge);
`;

const nested = 'src/pages/passive.html';
const inline = 'src/inline.html';
const authoredModule = (code: string, markup = '<main data-design-id="sample"></main>') =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="./legacy.css"></head><body>${markup}
<script type="module">
${code}
</script></body></html>`;

const collision = (independentEdge: string) => authoredModule(`
${independentEdge}
import { fixtureMarker } from "lucide-react";
document.querySelector("main").textContent = fixtureMarker;
globalThis.__HELPRA_SCENARIO_READY__ = true;`);

const reactComponent = (declaration: string) => `import styles from './sample.module.css';
export ${declaration}({ label, count, scenario }: { label: string; count: number; scenario: string }) {
  return <main data-design-id="sample" className={styles.card} data-scenario={scenario}>{label} · {count} · Тест</main>;
}
`;

const entrypoints = {
  passive: { kind: 'html', path: nested },
  inline: { kind: 'html', path: inline },
  named: { kind: 'react', path: 'src/Named.tsx', exportName: 'Named' },
  default: { kind: 'react', path: 'src/Default.tsx' },
  component: { kind: 'html', path: 'src/component.html' },
  'collision-reached': { kind: 'html', path: 'src/reached.html' },
  'collision-unreached': { kind: 'html', path: 'src/unreached.html' },
  'generated-react': { kind: 'react', path: 'src/Default.tsx' },
  standard: { kind: 'html', path: 'src/screens/standard.html' },
} satisfies Record<string, Artboard['entrypoint']>;

export type BoardName = keyof typeof entrypoints;
export const projects = {
  main: ['passive', 'inline', 'named', 'default', 'component'],
  lucide: ['collision-reached', 'collision-unreached'],
  react: ['generated-react'],
  screen: ['standard'],
} as const satisfies Record<string, readonly BoardName[]>;

export type ProjectName = keyof typeof projects;

export const scenarioFor = (name: BoardName) => ['named', 'default', 'generated-react'].includes(name) ? 'selected' : 'default';
export const boardId = (name: BoardName) => `artboard-${name}`;
const pageId = 'legacy-page';
const canvasId = 'legacy-canvas';

const sources = {
  [nested]: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="../legacy.css">
<style data-helpra-component-css="/components/demo.fragment.css"></style></head>
<body><main data-design-id="sample">Nested HTML <img alt="" width="16" height="16" src="../../assets/legacy.svg"></main>
<template data-helpra-component-src="/components/demo.fragment.html"></template></body></html>`,
  'components/demo.fragment.html': '<p data-design-id="fragment">Вложенный фрагмент</p>',
  'components/demo.fragment.css': '[data-design-id=fragment]{letter-spacing:1px}',
  'assets/legacy.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="8" fill="#f0d5ab"/></svg>',
  [inline]: authoredModule(`
import React from "react";
import { jsx } from "react/jsx-runtime";
import { jsxDEV } from "react/jsx-dev-runtime";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { unstable_now } from "scheduler";
import { CircleCheck } from "lucide-react";
document.body.dataset.imports = [typeof jsxDEV, typeof unstable_now].join(",");
flushSync(() => createRoot(document.querySelector("main")).render(jsx("span", { children: [React.createElement(CircleCheck, {key:"icon",size:18}), " All seven imports"] })));
globalThis.__HELPRA_SCENARIO_READY__ = true;`),
  'src/legacy.css': sheet,
  'src/Named.tsx': reactComponent('function Named'),
  'src/Default.tsx': reactComponent('default function Default'),
  'src/sample.module.css': `@import "./legacy.css";
.card{composes: base from "./base.module.css";letter-spacing:2px}`,
  'src/base.module.css': '.base{outline:3px solid #b3a28a;outline-offset:3px}',
  'fixtures/legacy.json': JSON.stringify({ label: 'Default fixture', count: 2, scenarios: { selected: { label: 'Selected fixture', count: 7 } } }),
  'src/component.html': authoredModule(`import "../components/legacy-badge.js"; globalThis.__HELPRA_SCENARIO_READY__ = true;`,
    '<main data-design-id="sample"><fixture-badge></fixture-badge></main>'),
  'components/legacy-badge.js': badge,
  [barrel]: 'export { barrelMarker as fixtureMarker } from "./legacy-marker.js";',
  'components/legacy-marker.js': 'export const fixtureMarker = "legacy leaf"; export const barrelMarker = "Barrel wraps " + fixtureMarker;',
  'src/reached.html': collision('import { fixtureMarker as independentlyReached } from "../components/index.ts"; import { fixtureMarker as leaf } from "../components/legacy-marker.js"; document.body.dataset.independent = independentlyReached; document.body.dataset.leaf = leaf;'),
  'src/unreached.html': collision(''),
};

async function writeProjectFiles(root: string, files: Record<string, string | Uint8Array | object>): Promise<void> {
  for (const [file, contents] of Object.entries(files)) {
    const filename = path.join(root, file);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, typeof contents === 'string' || contents instanceof Uint8Array ? contents : JSON.stringify(contents, null, 2));
  }
}

export async function makeLegacyProject(root: string, project: ProjectName): Promise<void> {
  if (project === 'screen') await createSkeleton(root, 'Legacy screen fixture');
  else await createDemoProject(root);
  // The standard screen uses the release's own pool and token pipeline.
  const { manifest } = await loadProject(root);
  const names = projects[project];
  const boardPaths = names.map(name => `canvases/legacy/pages/main/artboards/${name}/artboard.json`);
  const boards = names.map((name, order) => ({
    schemaVersion: 1, id: boardId(name), pageId, name, order, viewport, theme: 'light',
    position: { x: order * viewport.width, y: 0 }, entrypoint: entrypoints[name],
    scenario: ['named', 'default', 'generated-react'].includes(name) ? { id: 'default', fixturePath: 'fixtures/legacy.json' } : { id: 'default' },
  } satisfies Artboard));
  const canvas = 'canvases/legacy/canvas.json';
  const page = 'canvases/legacy/pages/main/page.json';
  const fixtureManifest = { ...manifest, projectId: `project-legacy-${project}`, canvases: [canvas], ...(project === 'screen' ? {} : { componentDirs: ['components'] }) } satisfies Manifest;
  await writeProjectFiles(root, {
    'design.manifest.json': fixtureManifest,
    [canvas]: { schemaVersion: 1, id: canvasId, name: 'Legacy', order: 0, pagePaths: [page] },
    [page]: { schemaVersion: 1, id: pageId, canvasId, name: 'Legacy', order: 0, artboardPaths: boardPaths },
    ...Object.fromEntries(boards.map(board => [`canvases/legacy/pages/main/artboards/${board.name}/artboard.json`, board])),
  });
  if (project === 'screen') {
    const screenFixture = (name: string) => readFile(new URL(`standard-screen-v1/${name}`, import.meta.url));
    await writeProjectFiles(root, {
      'src/screens/standard.html': await screenFixture('screen.html'),
      'src/screens/standard.html.screen.json': await screenFixture('screen.screen.json'),
      [SCREEN_CONSTANTS_PATH]: await screenFixture('screen-constants.json'),
      [publicScreenPoolPath]: await screenFixture('screen-pool.json'),
    });
  } else {
    await writeProjectFiles(root, sources);
    if (project !== 'main') {
      const { system } = await loadProject(root);
      if (!system) throw new Error('Fixture project requires design tokens');
      await writeProjectFiles(root, { 'design-system/system.json': { ...system, importSpecifier: project === 'lucide' ? 'lucide-react' : 'react' } });
    }
  }
}

export async function makeLegacyDesignSystem(root: string, projectRoot: string): Promise<void> {
  const { system } = await loadProject(projectRoot);
  if (!system) throw new Error('Fixture project requires design tokens');
  const tokenFiles = Object.values(system.tokens);
  const fontBytes = await Promise.all(fonts.map(file => readFile(path.join(projectRoot, assetFont(file)))));
  const captureCss = fontBytes.map((bytes, index) =>
    `@font-face{font-family:Fixture Inter;src:url(data:font/woff2;base64,${bytes.toString('base64')});font-weight:100 900;${index ? 'unicode-range:U+0400-052F' : 'unicode-range:U+0000-00FF'}}`).join('\n');
  await writeProjectFiles(root, {
    'system.json': { ...system, name: 'Legacy fixture system', extensions: {} },
    ...Object.fromEntries(Object.values(system.rules).map(({ path: file }) => [file.replace(/^design-system\//, ''), '# Synthetic rule\n'])),
    ...Object.fromEntries(await Promise.all(tokenFiles.map(async file =>
      [file.replace(/^design-system\//, ''), await readFile(path.join(projectRoot, file))] as const))),
    'components/legacy-badge.js': badge,
    'components/legacy-badge.css': `${captureCss}\narticle{font-family:Fixture Inter,sans-serif}`,
    'components/legacy/README.md': '# Synthetic badge\n',
    'components/legacy/component.json': {
      schemaVersion: 1, id: 'component-legacy', name: 'Legacy badge Тест', source: { kind: 'html', path: 'components/legacy-badge.js', exportName: 'FixtureBadge' },
      variants: { sample: { props: {} } }, examples: [], baseComponentIds: [], mappingStatus: 'mapped', readme: 'components/legacy/README.md',
      extensions: { css: 'components/legacy-badge.css' },
    },
  });
}

export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const fileHashes = (files: Iterable<readonly [string, Uint8Array]>) =>
  Object.fromEntries(Array.from(files, ([file, bytes]) => [file, sha256(bytes)] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(Reflect.get(value, key))}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const names = z.record(z.string(), z.string()).default({});
const packagePin = z.object({ version: z.string(), integrity: z.string().optional(), dependencies: names, optionalDependencies: names, peerDependencies: names });
const lockSchema = z.object({ packages: z.record(z.string(), z.unknown()) });

export async function releasePackageGraph() {
  const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(new URL(`../../${file}`, import.meta.url), 'utf8'));
  const { dependencies } = z.object({ dependencies: names }).parse(await readJson('package.json'));
  const { packages } = lockSchema.parse(await readJson('package-lock.json'));
  const roots = ['vite', 'react', 'react-dom', 'lightningcss', 'lucide-react', 'scheduler', '@playwright/test', 'sharp', 'typescript'];
  const locators = new Map<string, z.output<typeof packagePin>>();
  function visit(dependency: string, importer = ''): string {
    const searchRoots = importer.split('/node_modules/').map((_, index, parts) => parts.slice(0, parts.length - index).join('/node_modules/'));
    const locator = [...searchRoots.filter(Boolean), ''].map(base => path.posix.join(base, 'node_modules', dependency))
      .find(candidate => Object.hasOwn(packages, candidate));
    if (!locator) throw new Error(`Missing lockfile locator for ${dependency} from ${importer}`);
    if (locators.has(locator)) return locator;
    const pin = packagePin.parse(packages[locator]);
    locators.set(locator, pin);
    for (const name of Object.keys({ ...pin.dependencies, ...pin.optionalDependencies, ...pin.peerDependencies })) {
      if (Object.hasOwn(pin.peerDependencies, name) && !Object.hasOwn(packages, `node_modules/${name}`)) continue;
      visit(name, locator);
    }
    return locator;
  }
  const rootPins = Object.fromEntries(roots.map(name => [name, { declared: dependencies[name] ?? null, locator: visit(name) }]));
  const runtimeVersions = Object.fromEntries(await Promise.all(roots.map(async name => [
    name, z.object({ version: z.string() }).parse(await readJson(`node_modules/${name}/package.json`)).version,
  ])));
  // The package version identifies the frozen source release.
  return { version: releaseVersion, roots: rootPins, locators: Object.fromEntries(locators), runtimeVersions };
}
