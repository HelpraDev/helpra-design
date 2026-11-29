import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseScreenConstants, parseScreenStylesheet, resolveScreenConstants, screenConstantSpelling, SCREEN_CONSTANTS_PATH,
} from '../../src/contracts/screen-constants.js';
import { canonicalScreenTokenId, pinnedScreenConstants, screenConstantRef } from '../../src/contracts/screen-palette-constants.js';
import { archivedScreenPoolPath, publicScreenPoolPath } from '../../src/project/screen-definitions.js';
import { tokenizeComponentCatalog } from '../../scripts/tokenize-component-catalog.mjs';

const component = 'archived-action';
const archive = archivedScreenPoolPath(component);
const cssPath = 'assets/card.css';
const cssSidecar = cssPath + '.tokens.json';
const publicCss = 'section{box-shadow:[[hd-token:seed.lift]];margin:16px}';
const lightLift = canonicalScreenTokenId('shadow', 'shadow-lift', 'light');
const lightLiftValue = pinnedScreenConstants[lightLift];
const roots: string[] = [];
const example = [
  '<!-- <i style="background:red"> -->',
  '<script>const example = \'<i style="color:red">\';</script>',
  '<style type="text/plain">.sample { color: olive }</style>',
  '<style>[data-theme=light] { --logo-copper:#d37451; --shadow-lift:', lightLiftValue,
  ' } .card {box-shadow:var(--shadow-lift)} .label {text-shadow:0 1px #fff;}',
  '.quotes::after{content:"color: red; box-shadow: 0 1px #fff"}',
  '</style>',
  '<button style="font:700 13px/1.2 &quot;Inter&quot;;height:40px;border-radius:8px; color:var(--ink, &#35;3b3937)">',
].join('');
const css = '\uFEFF/* box-shadow:0 1px #fff */\r\n' +
  '.button { min-height:40px; background: url("icon-red.png"), linear-gradient(#fff, #000); }\r\n' +
  '.icon { height:40px; border-radius:8px; } .card{box-shadow:rgba(55,50,44,.1) 0px .5px .5px 0px,rgba(55,50,44,.12) 0px 1px 1.5px -1px}\r\n' +
  '.historic {box-shadow:0 .5px .5px rgb(55 50 44/.2),0 1px 1.5px -1px rgb(55 50 44/.12)}\r\n' +
  '#content {font-family:var(--f, Inter); margin:/* important */8px 12px !important;}\r\n';

async function write(root: string, relative: string, content: unknown): Promise<void> {
  const filename = path.join(root, relative);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, typeof content === 'string' ? content : JSON.stringify(content));
}

async function read(root: string, relative: string): Promise<string> {
  return readFile(path.join(root, relative), 'utf8');
}

async function project(theme: 'light' | 'dark', withSeed: boolean): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'screen-tokenize-test-'));
  roots.push(root);
  const canvas = 'canvases/canvas.json';
  const page = 'canvases/page.json';
  const artboards = ['one', 'two'].map(label => `canvases/${label}.json`);
  await write(root, 'design.manifest.json', {
    schemaVersion: 1, projectId: `test-${theme}`, name: 'Token fixture', designSystem: 'design-system/system.json',
    components: 'components', canvases: [canvas], sourceRoots: ['src'], assetRoots: ['assets'], extensions: { componentScreens: 1 },
  });
  await write(root, 'design.lock.json', {
    schemaVersion: 1, renderer: { name: 'helpra-web', version: '0.1.0' }, tokenProfile: 'dtcg-2025.10-core-v1', dependencies: {},
  });
  await write(root, canvas, { schemaVersion: 1, id: 'canvas', name: 'Canvas', order: 0, pagePaths: [page] });
  await write(root, page, { schemaVersion: 1, id: 'page', canvasId: 'canvas', name: 'Page', order: 0, artboardPaths: artboards });
  for (const [index, artboard] of artboards.entries()) {
    const filename = `src/${index}.html`;
    await write(root, artboard, {
      schemaVersion: 1, id: `board-${index}`, pageId: 'page', name: 'Board', order: index, theme,
      position: { x: 0, y: 0 }, viewport: { width: 800, height: 600 },
      entrypoint: { kind: 'html', path: filename }, scenario: { id: 'demo' },
    });
    await write(root, filename, example + '<span>color: red</span></button>');
    await write(root, filename + '.screen.json', { schemaVersion: 1, body: [{ use: component, slots: [[{ use: 'text' }]] }] });
  }
  const standalone = withSeed ? publicCss : publicCss.replace('[[hd-token:seed.lift]]', () => lightLiftValue ?? '');
  await write(root, archive, { [component]: [example, '</button>'] });
  await write(root, publicScreenPoolPath, { 'authoring-style': [`<style>${standalone}</style>`], text: ['<span>color: red</span>'] });
  if (withSeed) await write(root, SCREEN_CONSTANTS_PATH, { [lightLift]: lightLiftValue, 'seed.lift': screenConstantRef(lightLift) });
  await write(root, cssPath, css);
  await write(root, 'design-system/frozen.css', '.card{box-shadow:0 1px #fff}');
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('component catalog tokenization', () => {
  it('round-trips actual declarations, preserves seed aliases and writes no changes on rerun', async () => {
    const root = await project('light', true);
    const report = await tokenizeComponentCatalog(root);
    expect(report.diagnostics).toEqual([]);
    expect(report.shadowUsage).toContainEqual({ id: lightLift, htmlEntrypoints: 2, stylesheets: 0 });
    const [pool, publicPool, constantsJson, sidecar] = await Promise.all(
      [archive, publicScreenPoolPath, SCREEN_CONSTANTS_PATH, cssSidecar].map(file => read(root, file)),
    );
    if (pool === undefined || publicPool === undefined || constantsJson === undefined || sidecar === undefined) throw new Error('Fixture outputs missing');
    const constants = parseScreenConstants(JSON.parse(constantsJson));
    const template = parseScreenStylesheet(JSON.parse(sidecar));
    expect(pool).toContain(screenConstantRef('color.logo-copper'));
    expect(pool).toContain(screenConstantRef('radius.control'));
    expect(pool).toContain(screenConstantRef('size.control-height'));
    expect(pool).toContain(screenConstantRef('font-size.body'));
    expect(pool).toContain('[[hd-token:historical.text-shadow.');
    expect(pool).toContain('[[hd-token:color.ink.light.variant.');
    expect(pool).toContain('const example =');
    expect(pool).toContain('color:red');
    expect(pool).toContain('color: olive');
    expect(pool).toContain('var(--shadow-lift)');
    expect(pool).toContain('content:\\"color: red; box-shadow: 0 1px #fff\\"');
    expect(Object.values(constants)).toContain('&quot;Inter&quot;');
    expect(Object.values(constants)).toContain('&#35;3b3937');
    expect(Object.values(constants)).not.toContain('red');
    expect(publicPool).toContain('[[hd-token:seed.lift]]');
    expect(publicPool).toContain('[[hd-token:spacing.space-4]]');
    expect(constants['seed.lift']).toBe(screenConstantRef(lightLift));
    expect(template).toContain('[[hd-token:shadow.lift.light.variant.');
    expect(template).toContain('[[hd-token:historical.control-size.icon-height.');
    expect(template).toContain('var(--f, [[hd-token:historical.font-family.');
    expect(template).toContain('/* important */[[hd-token:spacing.space-2]] [[hd-token:spacing.space-3]] !important');
    expect(resolveScreenConstants(template, constants)).toBe(css);
    expect(await read(root, cssPath)).toBe(css);
    expect(await read(root, 'src/0.html')).toBe(example + '<span>color: red</span></button>');
    expect(await read(root, 'design-system/frozen.css')).toBe('.card{box-shadow:0 1px #fff}');
    await expect(read(root, 'design-system/frozen.css.tokens.json')).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await tokenizeComponentCatalog(root)).changedFiles).toBe(0);
  });

  it('produces identical archive definitions across project and artboard themes', async () => {
    const [light, dark] = await Promise.all([project('light', true), project('dark', false)]);
    await Promise.all([tokenizeComponentCatalog(light), tokenizeComponentCatalog(dark)]);
    expect(await read(light, archive)).toBe(await read(dark, archive));
    const a = parseScreenConstants(JSON.parse(await read(light, SCREEN_CONSTANTS_PATH)));
    const b = parseScreenConstants(JSON.parse(await read(dark, SCREEN_CONSTANTS_PATH)));
    for (const [id, value] of Object.entries(a)) {
      if (Object.hasOwn(b, id)) expect(b[id], id).toBe(value);
    }
  });

  it('links equivalent stylesheet spellings to the canonical shadow and preserves historical shadows', async () => {
    const root = await project('light', false);
    await tokenizeComponentCatalog(root);
    const template = parseScreenStylesheet(JSON.parse(await read(root, cssSidecar)));
    const constants = parseScreenConstants(JSON.parse(await read(root, SCREEN_CONSTANTS_PATH)));
    const spellingId = Object.keys(constants).find(id => id.startsWith(lightLift + '.variant.'));
    if (!spellingId || !lightLiftValue) throw new Error('Canonical shadow spelling was not registered');
    const literal = 'rgba(55,50,44,.1) 0px .5px .5px 0px,rgba(55,50,44,.12) 0px 1px 1.5px -1px';
    expect(constants[spellingId]).toBe(screenConstantSpelling(lightLift, lightLiftValue, literal));
    const replacement = '0 1px 1px black';
    const edited = resolveScreenConstants(template, { ...constants, [lightLift]: replacement });
    expect(edited).toBe(css.replace(literal, replacement));
    expect(resolveScreenConstants(template, { ...constants, [spellingId]: 'none' })).toBe(css.replace(literal, 'none'));
    expect(resolveScreenConstants(template, constants)).toBe(css);

    await write(root, SCREEN_CONSTANTS_PATH, { ...constants, [spellingId]: literal });
    expect((await tokenizeComponentCatalog(root)).changedFiles).toBe(1);
    expect(parseScreenConstants(JSON.parse(await read(root, SCREEN_CONSTANTS_PATH)))[spellingId]).toBe(constants[spellingId]);
    expect((await tokenizeComponentCatalog(root)).changedFiles).toBe(0);
  });

  it('fails before writes when materialized CSS cannot be recreated by an existing sidecar', async () => {
    const root = await project('light', false);
    const before = await read(root, archive);
    await write(root, cssSidecar, { schemaVersion: 1, template: 'unrelated CSS' });
    await expect(tokenizeComponentCatalog(root)).rejects.toThrow('CSS sidecar differs from materialized source');
    expect(await read(root, archive)).toBe(before);
    await expect(read(root, SCREEN_CONSTANTS_PATH)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
