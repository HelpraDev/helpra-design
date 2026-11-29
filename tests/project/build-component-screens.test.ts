import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultScreenConstants, seededScreenPool } from '../../src/contracts/screen-palette-seed.js';
import { screenDocumentId } from '../../src/contracts/screen-palette.js';
import { manifestSchema } from '../../src/contracts/project.js';
import { archivedScreenPoolPath } from '../../src/project/screen-definitions.js';

const run = promisify(execFile);
const app = fileURLToPath(new URL('../../', import.meta.url));
const screen = 'src/screens/first.html';
const secondScreen = 'src/screens/second.html';
const css = 'assets/shared.css';
const constants = 'components/screen-constants.json';
const pool = 'components/screen-pool.json';
const palette = 'components/screen-palette.json';
const tokenStylesheet = 'design-system/tokens.css';
const oldHtml = (label: string) => `<main><button>${label}</button></main>`;
const newHtml = (label: string) => `<main style="box-shadow:0 1px 2px #123"><button>${label}</button></main>`;

describe('build-component-screens CLI', () => {
  let directory: string;
  let root: string;
  const filename = (file: string) => path.join(root, file);
  const save = async (file: string, content: string) => {
    await mkdir(path.dirname(filename(file)), { recursive: true });
    await writeFile(filename(file), content);
  };
  const json = (file: string, value: unknown) => save(file, JSON.stringify(value));
  const read = (file: string) => readFile(filename(file), 'utf8');
  const buildFrom = (cwd: string, ...args: string[]) => run(process.execPath, [
    '--import', import.meta.resolve('tsx'), path.join(app, 'scripts/build-component-screens.mts'), root, ...args,
  ], { cwd, env: { ...process.env, DESIGN_STATE_DIR: undefined, HELPRA_DESIGN_HOME: path.join(directory, 'design-home') } });
  const build = (...args: string[]) => buildFrom(tmpdir(), ...args);
  const paletteStylesheets = (stylesheets: string[]) => json(palette, {
    schemaVersion: 1, components: [{ id: 'Main', label: 'Основной компонент', slots: [], example: { use: 'Main' }, stylesheets }],
  });
  const createBoard = (id: string, entrypoint: string, kind = 'html') => json(`canvases/${id}.json`, {
    schemaVersion: 1, id, pageId: 'page', name: id, order: 0, position: { x: 0, y: 0 },
    viewport: { width: 200, height: 200 }, theme: 'light', entrypoint: { kind, path: entrypoint }, scenario: { id: 'case' },
  });

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra build screens '));
    root = path.join(directory, 'project');
    await json('design.manifest.json', {
      schemaVersion: 1, projectId: 'project', name: 'Screens', designSystem: 'design-system/system.json', components: 'components',
      canvases: ['canvases/canvas.json'], sourceRoots: ['src', 'fixtures'], assetRoots: ['assets'], extensions: { componentScreens: 1 },
    });
    await json('design.lock.json', { schemaVersion: 1, renderer: { name: 'helpra-web', version: '1' }, tokenProfile: 'dtcg-2025.10-core-v1', dependencies: {} });
    await json('canvases/canvas.json', { schemaVersion: 1, id: 'canvas', name: 'Canvas', order: 0, pagePaths: ['canvases/page.json'] });
    await json('canvases/page.json', {
      schemaVersion: 1, id: 'page', canvasId: 'canvas', name: 'Page', order: 0,
      artboardPaths: ['canvases/first.json', 'canvases/shared.json', 'canvases/second.json'],
    });
    await createBoard('first', screen);
    await createBoard('shared', screen);
    await createBoard('second', secondScreen);
    await json(constants, { lift: '0 1px 2px #123' });
    await json(pool, { Main: ['<main style="box-shadow:[[hd-token:lift]]">', '</main>'] });
    await json(archivedScreenPoolPath('ArchiveButton'), { ArchiveButton: ['<button>', '</button>'] });
    for (const [entry, label] of [[screen, 'Первая'], [secondScreen, 'Вторая']] as const) {
      await save(entry, oldHtml(label));
      await json(`${entry}.screen.json`, { schemaVersion: 1, body: [{ use: 'Main', slots: [[{ use: 'ArchiveButton', slots: [[label]] }]] }] });
    }
    await save(css, '.button{box-shadow:none}');
    await json(`${css}.tokens.json`, { schemaVersion: 1, template: '.button{box-shadow:[[hd-token:lift]]}' });
  });

  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('checks without writes, expands all shared outputs once, and runs again without changes', async () => {
    await expect(build('--check')).rejects.toMatchObject({ code: 1, stdout: /3 stale/ });
    expect(await readdir(root)).not.toContain('.system');
    expect(await read(screen)).toBe(oldHtml('Первая'));
    expect((await build()).stdout).toMatch(/3 rebuilt/);
    expect(await read(screen)).toBe(newHtml('Первая'));
    expect(await read(secondScreen)).toBe(newHtml('Вторая'));
    expect(await read(css)).toBe('.button{box-shadow:0 1px 2px #123}');
    expect((await build('--check')).stdout).toMatch(/3 current/);
    expect((await build()).stdout).toMatch(/0 rebuilt/);
  });

  it('recovers missing generated files and fails on a missing authoring input', async () => {
    await rm(filename(screen));
    await rm(filename(css));
    await build();
    expect(await read(screen)).toBe(newHtml('Первая'));
    expect(await read(css)).toBe('.button{box-shadow:0 1px 2px #123}');
    await rm(filename(`${secondScreen}.screen.json`));
    await expect(build()).rejects.toMatchObject({ code: 1, stderr: /second\.html\.screen\.json/ });
  });

  it('checks palette stylesheets in the registered external design system', async () => {
    await paletteStylesheets([tokenStylesheet, css]);
    const manifest = manifestSchema.parse(JSON.parse(await read('design.manifest.json')));
    await json('design.manifest.json', { ...manifest, designSystemRef: { systemId: 'system-helpra' } });
    await expect(buildFrom(directory, '--check')).rejects.toHaveProperty('stderr', expect.stringMatching(/system-helpra.*not registered/));
    expect(await readdir(directory)).toEqual(['project']);

    const designSystemRoot = path.join(directory, 'shared-system');
    await mkdir(designSystemRoot);
    await copyFile(path.join(app, 'examples/demo-project/design-system/system.json'), path.join(designSystemRoot, 'system.json'));
    const externalTokens = path.join(designSystemRoot, 'tokens.css');
    await writeFile(externalTokens, ':root { --surface: white; }');
    const stateDir = path.join(directory, 'design-home');
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, 'registry.json'), '{"schemaVersion":1,"entries":[]}');
    await writeFile(path.join(stateDir, 'design-systems.json'), JSON.stringify({
      schemaVersion: 1, systems: [{ systemId: 'system-helpra', name: 'Shared system', rootPath: designSystemRoot, lastOpenedAt: '2026-11-26T00:00:00Z' }],
    }));
    expect((await build('--design-system-root', designSystemRoot)).stdout).toContain('3 rebuilt');
    expect((await buildFrom(directory, '--check')).stdout).toContain('3 current');
    expect((await build('--check', '--state-dir', stateDir)).stdout).toContain('3 current');
    await expect(read(tokenStylesheet)).rejects.toMatchObject({ code: 'ENOENT' });

    await rm(externalTokens);
    await save(tokenStylesheet, ':root { --surface: black; }');
    await expect(buildFrom(directory, '--check')).rejects.toHaveProperty('stderr', expect.stringMatching(
      /components\/screen-palette\.json: design-system\/tokens\.css: В проекте отсутствует/,
    ));
  });

  it('checks local palette stylesheets and can rebuild a missing generated stylesheet', async () => {
    await paletteStylesheets([tokenStylesheet, css]);
    await save(tokenStylesheet, ':root { --surface: white; }');
    await rm(filename(css));
    expect((await build()).stdout).toContain('3 rebuilt');
    expect((await build('--check')).stdout).toContain('3 current');
  });

  it('checks the seeded public palette, preserves literal slot text and updates both theme values', async () => {
    const authored = 'src/screens/official.html';
    const template = `${authored}.screen.json`;
    const label = 'Литеральная ссылка [[hd-token:label]]';
    const shadow = '0 1px 2px rgb(0 0 0 / .22)';
    const recipe = (children: unknown[]) => json(template, { schemaVersion: 1, body: [{ use: screenDocumentId, slots: [children] }] });
    await json(pool, { ...seededScreenPool, Main: ['<main style="box-shadow:[[hd-token:lift]]">', '</main>'] });
    await json(constants, { ...defaultScreenConstants, lift: 'none', 'shadow.lift.light': shadow });
    await recipe([{ use: 'helpra.heading', slots: [[label]] }]);
    await build();
    expect(await read(authored)).toContain(`<h1 class="hd-screen-heading">${label}</h1>`);
    expect(await read(authored)).toContain(`--hd-screen-lift:${shadow};`);
    expect(await read(authored)).toContain(`--hd-screen-lift:${defaultScreenConstants['shadow.lift.dark']};`);
    await recipe([{ use: 'ArchiveButton', slots: [['Архив']] }]);
    await expect(build()).rejects.toMatchObject({ code: 1, stderr: /official\.html\.screen\.json.*ArchiveButton/ });
    await recipe(['Нужен компонент']);
    await expect(build()).rejects.toMatchObject({ code: 1, stderr: /official\.html\.screen\.json.*Выберите компонент/ });
    expect(await read(authored)).toContain(label);
  });

  it.each(['missing-token', 'cycle', 'invalid-template', 'invalid-css', 'invalid-utf8', 'misplaced-archive', 'missing-component'])(
    'leaves all outputs unchanged on %s', async (failure) => {
      if (failure === 'missing-token') {
        await json(pool, { Main: ['<main>', '</main>'], Unused: ['[[hd-token:missing]]'] });
      } else if (failure === 'cycle') {
        await json(constants, { lift: '[[hd-token:edge]]', edge: '[[hd-token:lift]]' });
      } else if (failure === 'invalid-template') {
        await json(`${css}.tokens.json`, { schemaVersion: 2, template: 'bad' });
      } else if (failure === 'invalid-css') {
        await json(`${css}.tokens.json`, { schemaVersion: 1, template: '.broken{' });
      } else if (failure === 'invalid-utf8') {
        await writeFile(filename(`${css}.tokens.json`), Buffer.concat([
          Buffer.from('{"schemaVersion":1,"template":"/* '), Buffer.from([0xff]), Buffer.from(' */"}'),
        ]));
      } else if (failure === 'misplaced-archive') {
        await json(archivedScreenPoolPath('ArchiveButton'), { Misplaced: ['<b>'] });
      } else {
        await json(`${secondScreen}.screen.json`, { schemaVersion: 1, body: [{ use: 'Missing' }] });
      }
      await expect(build()).rejects.toMatchObject({ code: 1 });
      expect(await readdir(root)).not.toContain('.system');
      expect(await read(screen)).toBe(oldHtml('Первая'));
      expect(await read(secondScreen)).toBe(oldHtml('Вторая'));
      expect(await read(css)).toBe('.button{box-shadow:none}');
    },
  );

  it('rejects unsafe output paths before replacing any file', async () => {
    await rm(filename(secondScreen));
    await symlink(filename(screen), filename(secondScreen));
    await expect(build()).rejects.toMatchObject({ code: 1, stderr: /second\.html/ });
    expect(await read(screen)).toBe(oldHtml('Первая'));
    await createBoard('second', '../outside.html');
    await expect(build()).rejects.toMatchObject({ code: 1, stderr: /canvases\/second\.json/ });
    await createBoard('second', css, 'react');
    await expect(build()).rejects.toMatchObject({ code: 1, stderr: /canvases\/second\.json/ });
  });
});
