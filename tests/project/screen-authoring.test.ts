import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectContext, TopologyInput } from '../../src/contracts/project.js';
import { getTopology } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { createWorkspaceService, type ProjectWorkspace } from '../../src/project/workspace.js';
import { prepareRenderInputs, readRenderSelection } from '../../src/render/inputs.js';
import { matchesStandardPublicScreen } from '../../src/render/static-public-screen.js';
import { ProjectScreenPool } from '../../src/project/screen-pool.js';
import { publicScreenPoolPath } from '../../src/project/screen-definitions.js';
import { resolveScreenConstants, SCREEN_CONSTANTS_PATH } from '../../src/contracts/screen-constants.js';
import { defaultScreenConstants } from '../../src/contracts/screen-palette-constants.js';
import { screenPalettePool } from '../../src/contracts/screen-palette.js';
import { baseScreenPaletteCssTemplate } from '../../src/contracts/screen-palette-styles.js';
import { renderScreen } from '../../src/contracts/screen-recipe.js';

describe('authoring screens through topology', () => {
  let directory: string;
  let root: string;
  let workspace: ProjectWorkspace;
  let context: ProjectContext;
  let pageId: string;
  let operation = 0;

  const request = (change: Omit<TopologyInput, 'workingCopyId' | 'operationId' | 'expectedRevision'>): TopologyInput => ({
    workingCopyId: context.workingCopyId,
    expectedRevision: context.contentRevision,
    operationId: `authoring-${++operation}`,
    ...change,
  });
  const mutate = async (change: Parameters<typeof request>[0]) => {
    const result = await workspace.mutateTopology(request(change));
    context = await workspace.getProject(context.workingCopyId);
    return result;
  };
  const getBoards = async () => (await getTopology(workspace, context.workingCopyId)).artboards;
  const composition = (title: string) => ({
    schemaVersion: 1,
    body: [{ use: 'helpra.layout', slots: [[
      { use: 'helpra.heading', slots: [[title]] },
      { use: 'helpra.button-primary', slots: [['Сохранить']] },
    ]] }],
  });

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra-screen-authoring-'));
    root = path.join(directory, 'project');
    workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
    context = await workspace.openProject({ rootPath: root, create: true });
    pageId = (await getTopology(workspace, context.workingCopyId)).pages[0]!.value.id;
  });
  afterEach(async () => { await workspace?.close(); await rm(directory, { recursive: true, force: true }); });

  it('creates a portable styled screen in one revision and replays the same receipt', async () => {
    expect(context.manifest.extensions?.componentScreens).toBe(1);
    const create = request({ kind: 'create', entity: 'artboard', parentId: pageId, value: {
      name: 'Настройки', composition: composition('Команда &amp; доступ'), theme: 'dark',
    } });
    const receipt = await workspace.mutateTopology(create);
    expect(await workspace.mutateTopology(create)).toEqual(receipt);
    const [board] = await getBoards();
    const filename = board!.value.entrypoint.path;
    expect(filename).toMatch(/^src\/.*\.html$/);
    expect(receipt.changedPaths).toEqual(expect.arrayContaining([board!.path, filename, `${filename}.screen.json`]));
    const html = await readFile(path.join(root, filename), 'utf8');
    expect(html).toContain('Команда &amp; доступ');
    expect(html).toContain('<button');
    expect(html).toContain('[data-theme="dark"]');
    expect(html).not.toMatch(/https?:\/\//);
    const reader = await workspace.openSnapshot(context.workingCopyId, receipt.contentRevision);
    const selection = await readRenderSelection(reader, board!.value.id);
    const light = await prepareRenderInputs(reader, selection, 'light');
    const dark = await prepareRenderInputs(reader, selection, 'dark');
    expect(light.standardPublicScreen).toBe(true);
    expect(dark.standardPublicScreen).toBe(true);
    const recipe = await new ProjectScreenPool(reader).recipe(filename);
    expect(await matchesStandardPublicScreen(reader, recipe, html.replace('hd-screen-heading', 'local-heading'))).toBe(false);
    const previous = screenPalettePool(resolveScreenConstants(baseScreenPaletteCssTemplate, defaultScreenConstants));
    const previousHtml = renderScreen(recipe, id => previous[id]);
    expect(previousHtml).not.toContain('hd-screen-workspace-toggle');
    expect(await matchesStandardPublicScreen(reader, recipe, previousHtml)).toBe(true);
    const fonts = `${path.posix.dirname(filename)}/helpra-screen-fonts.css`;
    expect(light.inputs.get(fonts)).toEqual(dark.inputs.get(fonts));
    const fontCss = new TextDecoder().decode(dark.inputs.get(fonts));
    expect(fontCss.match(/data:font\/woff2;base64,/g)).toHaveLength(2);
    expect(fontCss).toContain('SIL OPEN FONT LICENSE');
    expect(dark.tokenCss).not.toBe(light.tokenCss);
  });

  it('recognizes an exact saved standard screen from before field focus tokens', async () => {
    // Generated by mutateTopology at 8cdb281 with that revision's saved pool and constants.
    const fixture = new URL('../fixtures/standard-screen-v1/', import.meta.url);
    const read = (name: string) => readFile(new URL(name, fixture), 'utf8');
    const [html, recipe, constants, pool] = await Promise.all([
      read('screen.html'), read('screen.screen.json'), read('screen-constants.json'), read('screen-pool.json'),
    ]);
    expect(constants).not.toContain('color.field-focus-ring');
    await mutate({ kind: 'create', entity: 'artboard', parentId: pageId, value: {
      name: 'Legacy settings', composition: composition('Legacy settings'), theme: 'dark',
    } });
    const [board] = await getBoards();
    const filename = board!.value.entrypoint.path;
    await Promise.all([
      writeFile(path.join(root, filename), html),
      writeFile(path.join(root, `${filename}.screen.json`), recipe),
      writeFile(path.join(root, SCREEN_CONSTANTS_PATH), constants),
      writeFile(path.join(root, publicScreenPoolPath), pool),
    ]);
    context = await workspace.getProject(context.workingCopyId);
    const reader = await workspace.openSnapshot(context.workingCopyId, context.contentRevision);
    const selection = await readRenderSelection(reader, board!.value.id);
    for (const theme of ['light', 'dark'] as const) {
      expect((await prepareRenderInputs(reader, selection, theme)).standardPublicScreen).toBe(true);
    }

    const editedHtml = html.replace('class="hd-screen-heading"', 'class="local-heading"');
    expect(editedHtml).not.toBe(html);
    const savedRecipe = await new ProjectScreenPool(reader).recipe(filename);
    expect(await matchesStandardPublicScreen(reader, savedRecipe, editedHtml)).toBe(false);
    await writeFile(path.join(root, filename), editedHtml);
    context = await workspace.getProject(context.workingCopyId);
    const editedReader = await workspace.openSnapshot(context.workingCopyId, context.contentRevision);
    const editedSelection = await readRenderSelection(editedReader, board!.value.id);
    await expect(prepareRenderInputs(editedReader, editedSelection, 'light'))
      .rejects.toMatchObject({ code: 'screen_output_mismatch' });
  });

  it('preserves the other board and relative dependencies when editing a forked source', async () => {
    await mutate({ kind: 'create', entity: 'artboard', parentId: pageId, value: { name: 'Оригинал', composition: composition('Настройки') } });
    const [original] = await getBoards();
    await mutate({ kind: 'duplicate', entity: 'artboard', id: original!.value.id });
    const [before, copy] = await getBoards();
    expect(copy!.value.entrypoint.path).toBe(`src/screens/${copy!.value.id}.html`);
    expect(copy!.value.entrypoint).not.toEqual(before!.value.entrypoint);
    const sharedRevision = context.contentRevision;
    const same = await mutate({ kind: 'compose', entity: 'artboard', id: copy!.value.id, value: { composition: composition('Настройки') } });
    expect(same.contentRevision).toBe(sharedRevision);
    expect(await getBoards()).toEqual([before, copy]);
    const edit = request({ kind: 'compose', entity: 'artboard', id: copy!.value.id, value: { composition: composition('Доступ') } });
    const receipt = await workspace.mutateTopology(edit);
    expect(await workspace.mutateTopology(edit)).toEqual(receipt);
    const [after, edited] = await getBoards();
    expect(after).toEqual(before);
    expect(edited).toEqual({ path: copy!.path, value: { ...copy!.value, entrypoint: edited!.value.entrypoint } });
    const editedFile = edited!.value.entrypoint.path;
    expect(editedFile).toBe(copy!.value.entrypoint.path);
    expect(editedFile).not.toBe(before!.value.entrypoint.path);
    expect(path.posix.dirname(editedFile)).toBe(path.posix.dirname(before!.value.entrypoint.path));
    expect(await readFile(path.join(root, editedFile), 'utf8')).toContain('>Доступ</h1>');
    expect(await readFile(path.join(root, before!.value.entrypoint.path), 'utf8')).toContain('>Настройки</h1>');
  });

  it('creates under a declared source root and installs its styles with the first artboard', async () => {
    const file = path.join(root, 'design.manifest.json');
    const manifest = { ...context.manifest, sourceRoots: ['prototype/content'] };
    await writeFile(file, JSON.stringify(manifest));
    context = await workspace.getProject(context.workingCopyId);
    const result = await mutate({ kind: 'create', entity: 'artboard', parentId: pageId, value: { composition: composition('Раздел') } });
    expect(result.changedPaths).toContain('prototype/content/screens/helpra-screen-fonts.css');
    const [board] = await getBoards();
    expect(board!.value.entrypoint.path).toMatch(/^prototype\/content\/screens\//);
    expect(result.changedPaths.some(file => file.startsWith('src/'))).toBe(false);
  });

  it('accepts previous private components only for their existing screen', async () => {
    const filename = 'src/historical.html';
    const owned = 'archive:owned';
    const unowned = 'archive:unowned';
    const archivePath = (id: string) => path.join(root, 'components', `archive-pool-${hashBytes(id).slice(7, 9)}.json`);
    await mkdir(path.join(root, 'src'), { recursive: true });
    for (const id of [owned, unowned]) {
      await writeFile(archivePath(id), JSON.stringify({ [id]: ['<article>', '</article>'] }));
    }
    await writeFile(path.join(root, filename), '<article>Сохранённый экран</article>');
    const archive = (text: string) => ({
      schemaVersion: 1, body: [{ use: 'helpra.workspace-screen', slots: [[{ use: owned, slots: [[text]] }], []] }],
    });
    await writeFile(path.join(root, `${filename}.screen.json`), JSON.stringify(archive('Сохранённый экран')));
    context = await workspace.getProject(context.workingCopyId);
    await mutate({ kind: 'create', entity: 'artboard', parentId: pageId, value: { name: 'Сохранённый экран', composition: composition('Временный источник') } });
    const [board] = await getBoards();
    await writeFile(path.join(root, board!.path), JSON.stringify({ ...board!.value, entrypoint: { kind: 'html', path: filename } }));
    context = await workspace.getProject(context.workingCopyId);

    const reader = await workspace.openSnapshot(context.workingCopyId, context.contentRevision);
    const selection = await readRenderSelection(reader, board!.value.id);
    expect((await prepareRenderInputs(reader, selection, 'light')).standardPublicScreen).toBe(false);

    const use = (id: string) => ({ schemaVersion: 1, body: [{ use: id, slots: [['Новый текст']] }] });
    const edit = (id: string) => ({ kind: 'compose' as const, entity: 'artboard' as const, id: board!.value.id, value: { composition: use(id) } });
    await expect(mutate({ kind: 'create', entity: 'artboard', parentId: pageId, value: { composition: use(owned) } })).rejects.toMatchObject({ code: 'invalid_screen_composition' });
    await expect(mutate(edit(unowned))).rejects.toMatchObject({ code: 'invalid_screen_composition' });
    await expect(mutate({ ...edit(owned), value: { composition: composition('<em>Разметка</em>') } })).rejects.toMatchObject({ code: 'invalid_screen_composition' });
    await mutate({ ...edit(owned), value: { composition: archive('Новый текст') } });
    expect((await getBoards())[0]!.value.entrypoint.path).toBe(filename);
    expect(await readFile(path.join(root, filename), 'utf8')).toBe('<article>Новый текст</article>');
    await mutate({ ...edit(owned), value: { composition: { schemaVersion: 1, body: [
      { use: owned, slots: [[{ use: 'helpra.button-secondary', slots: [['Открыть']] }]] },
    ] } } });
    const html = await readFile(path.join(root, filename), 'utf8');
    expect(html).toContain('<article><button type="button" class="hd-screen-button hd-screen-button--secondary">Открыть</button></article>');
    expect(html).toContain('.hd-screen-button--secondary{background:var(--hd-screen-button-secondary-bg)');
  });
});
