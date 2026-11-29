import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { parseScreenConstants, resolveScreenConstants, SCREEN_CONSTANTS_PATH } from '../../src/contracts/screen-constants.js';
import { publicScreenPool, screenFontStylesName, screenPalette } from '../../src/contracts/screen-palette.js';
import { defaultScreenConstants } from '../../src/contracts/screen-palette-constants.js';
import { workspaceScreenId } from '../../src/contracts/screen-workspace-template.js';
import { assembleComponentCatalogs } from '../../scripts/assemble-component-catalogs.mjs';

const roots: string[] = [];
const unitNames = [
  'accounts', 'admin', 'analytics', 'chats', 'home', 'inbox', 'knowledge', 'mail', 'motion',
  'public', 'settings', 'works-mvp', 'works-sketch', 'works-v2', 'workshop',
];
const domainId = 'work-item-' + 'a'.repeat(246);
const entrypoint = 'src/main.html';
const descriptor = 'canvases/demo/pages/main/artboards/one/artboard.json';
const secondDescriptor = descriptor.replace('/one/', '/two/');
const parts = ['<article>', '</article>'];
const source = '<article>one</article>';
const css = 'assets/catalog.css';
const style = '.card { color: #123456; border-radius: 13px }';
const run = promisify(execFile);
const assemblyScript = fileURLToPath(new URL('../../scripts/assemble-component-catalogs.mts', import.meta.url));

async function write(root: string, relative: string, content: unknown): Promise<void> {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'component-assembly-'));
  roots.push(root);
  await mkdir(path.join(root, 'output'));
  for (const project of ['Business', 'Works', 'Workshop']) {
    const original = path.join(root, 'original', project);
    const workshop = project === 'Workshop';
    const descriptors = workshop ? [descriptor, secondDescriptor] : [descriptor];
    await Promise.all(['design-system', 'components', 'assets'].map(dir => mkdir(path.join(original, dir), { recursive: true })));
    const canvas = 'canvases/demo/canvas.json';
    const page = 'canvases/demo/pages/main/page.json';
    await write(original, 'design.manifest.json', {
      schemaVersion: 1, projectId: `project-${project.toLowerCase()}`, name: project, designSystem: 'design-system/system.json',
      components: 'components', canvases: [canvas], sourceRoots: ['src'], assetRoots: ['assets'], extensions: { fixture: true },
    });
    await write(original, 'design.lock.json', {
      schemaVersion: 1, renderer: { name: 'helpra-web', version: '0.1.0' }, tokenProfile: 'dtcg-2025.10-core-v1', dependencies: {},
    });
    await write(original, canvas, { schemaVersion: 1, id: 'canvas-demo', name: 'Demo', order: 0, pagePaths: [page] });
    await write(original, page, { schemaVersion: 1, id: 'page-demo', canvasId: 'canvas-demo', name: 'Demo', order: 0, artboardPaths: descriptors });
    const native = workshop ? 'src/main.tsx' : entrypoint;
    for (const [index, file] of descriptors.entries()) {
      await write(original, file, {
        schemaVersion: 1, id: `artboard-${index}`, pageId: 'page-demo', name: 'Demo', order: index,
        position: { x: 0, y: 0 }, viewport: { width: 800, height: 600 }, theme: 'dark',
        entrypoint: { kind: workshop ? 'react' : 'html', path: native }, scenario: { id: 'demo' },
      });
    }
    await write(original, native, source);
    await write(original, css, style);
    await write(original, '.system/review/receipt.json', 'review bytes\n');
    await write(original, '.system/history/prior/archive.json', 'archive bytes\n');
  }
  for (const unit of unitNames) {
    const project = unit === 'workshop' ? 'Workshop' : unit.startsWith('works-') ? 'Works' : 'Business';
    const dir = path.join(root, 'units', unit);
    const active = ['accounts', 'works-mvp', 'workshop'].includes(unit);
    const boards = active ? [{ project, id: 'artboard-0', descriptor, entrypoint }] : [];
    if (unit === 'workshop') {
      boards.push({ project, id: 'artboard-1', descriptor: secondDescriptor, entrypoint });
      const overlay = path.join(dir, 'overlay/Workshop');
      for (const board of boards) {
        const raw = JSON.parse(await readFile(path.join(root, 'original/Workshop', board.descriptor), 'utf8'));
        await write(overlay, board.descriptor, { ...raw, entrypoint: { kind: 'html', path: entrypoint } });
      }
      await write(overlay, entrypoint, source);
      await write(dir, 'html-boards.json', boards);
    }
    await write(dir, 'boards.json', unit === 'workshop' ? boards.map(board => ({ ...board, entrypoint: 'src/main.tsx' })) : boards);
    await write(dir, 'rules.json', [{ selector: 'article', name: 'WorkItem' }]);
    const recipe = `recipes/${entrypoint}.screen.json`;
    await write(dir, 'report.json', {
      schemaVersion: 1, skipped: [], rules: [],
      boards: boards.map(board => ({ ...board, recipe, roundTrip: true, bytes: Buffer.byteLength(source), sha256: createHash('sha256').update(source).digest('hex'), components: 1 })),
      components: active ? [{ id: domainId, name: 'WorkItem', slots: 1, occurrences: 1 }] : [],
    });
    await write(dir, 'pool.json', active ? { [domainId]: parts } : {});
    if (active) await write(dir, recipe, { schemaVersion: 1, body: [{ use: domainId, slots: [['one']] }] });
  }
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('candidate assembly', () => {
  it('preserves project identity, review bytes and shared Workshop entrypoints across reproducible runs', async () => {
    const root = await fixture();
    const output = path.join(root, 'prepared');
    const history = '.system/history/registered/receipt.json';
    await write(root, `output/Workshop/${history}`, 'registered archive');
    const result = await assembleComponentCatalogs(root, output);
    expect(result.outcome).toBe('created');
    expect(result.report.projects.map(({ boards, htmlEntrypoints, themes, reusedDomainComponentCount }) =>
      [boards, htmlEntrypoints, themes.dark, reusedDomainComponentCount])).toEqual([[1, 1, 1, 0], [1, 1, 1, 0], [2, 1, 2, 0]]);
    expect(result.report.totals).toMatchObject({ boards: 4, htmlEntrypoints: 3, cssSidecars: 6, reusedDomainComponents: 1 });
    expect(result.report.reusedDomainComponents).toEqual([
      { id: domainId, name: 'WorkItem', distinctEntrypoints: 3, examples: ['Business/src/main.html', 'Works/src/main.html'] },
    ]);
    const manifest = JSON.parse(await readFile(path.join(output, 'Workshop/design.manifest.json'), 'utf8'));
    const original = JSON.parse(await readFile(path.join(root, 'original/Workshop/design.manifest.json'), 'utf8'));
    expect(manifest).toEqual({ ...original, extensions: { fixture: true, componentScreens: 1 } });
    expect(await readFile(path.join(output, 'Workshop/.system/review/receipt.json'), 'utf8')).toBe('review bytes\n');
    expect(await readdir(path.join(output, 'Workshop/.system'))).toEqual(['review']);
    expect(await readFile(path.join(output, 'Workshop/src/main.tsx'), 'utf8')).toBe(source);
    expect(await readFile(path.join(output, 'Workshop', entrypoint), 'utf8')).toBe(source);
    const shard = createHash('sha256').update(domainId).digest('hex').slice(0, 2);
    for (const project of ['Business', 'Works', 'Workshop']) {
      const candidate = path.join(output, project);
      expect(JSON.parse(await readFile(path.join(candidate, `components/archive-pool-${shard}.json`), 'utf8'))).toEqual({ [domainId]: parts });
      const constants = parseScreenConstants(JSON.parse(await readFile(path.join(candidate, SCREEN_CONSTANTS_PATH), 'utf8')));
      expect(constants).toMatchObject(defaultScreenConstants);
      const declared: Record<string, string[]> = JSON.parse(await readFile(path.join(candidate, 'components/screen-pool.json'), 'utf8'));
      expect(Object.keys(declared)).toEqual(expect.arrayContaining(screenPalette.map(entry => entry.id)));
      expect(declared['helpra.document']?.[0]).toContain('[[hd-token:');
      expect(Object.fromEntries(Object.entries(declared).map(([id, segments]) =>
        [id, segments.map(segment => resolveScreenConstants(segment, constants))]))).toEqual(publicScreenPool);
      expect(await readFile(path.join(candidate, 'src/screens', screenFontStylesName), 'utf8')).toContain('@font-face');
      const sidecar = JSON.parse(await readFile(path.join(candidate, `${css}.tokens.json`), 'utf8'));
      expect(sidecar.template).toContain('[[hd-token:');
      expect(resolveScreenConstants(sidecar.template, constants)).toBe(style);
      expect(await readFile(path.join(candidate, css), 'utf8')).toBe(style);
    }
    expect(await readFile(path.join(root, 'output/Workshop', history), 'utf8')).toBe('registered archive');
    expect(await readFile(path.join(output, 'Business', descriptor))).toEqual(await readFile(path.join(root, 'original/Business', descriptor)));
    const report = path.join(output, 'assembly-report.json');
    const first = await readFile(report, 'utf8');
    expect((await assembleComponentCatalogs(root, output)).outcome).toBe('identical');
    expect(await readFile(report, 'utf8')).toBe(first);
    const tokenization = JSON.parse(await readFile(path.join(output, 'tokenization-report.json'), 'utf8'));
    expect(tokenization.projects.map(({ project }: { project: string }) => project)).toEqual(['Business', 'Works', 'Workshop']);
    await write(output, 'Workshop/owner-note.md', 'edited candidate');
    await expect(assembleComponentCatalogs(root, output)).rejects.toThrow(/existing output differs/i);
    expect(await readFile(path.join(output, 'Workshop/owner-note.md'), 'utf8')).toBe('edited candidate');
  });

  it('accepts the prepared sibling through the CLI and protects unrelated paths', async () => {
    const root = await fixture();
    await expect(assembleComponentCatalogs(root, path.join(root, 'original'))).rejects.toThrow(/destination/i);
    const { stdout } = await run(process.execPath, ['--import', 'tsx', assemblyScript, root, '--output', 'prepared']);
    expect(stdout).toContain('created: Business');
    expect(await readdir(path.join(root, 'output'))).toEqual([]);
    expect(await readdir(path.join(root, 'prepared'))).toEqual(expect.arrayContaining(['Business', 'Works', 'Workshop', 'tokenization-report.json']));
  });

  it('assembles the public workspace from verified archive records and retires its replaced macro', async () => {
    const root = await fixture();
    const shell = '<div class="helpra-shell">';
    const menu = '<aside class="helpra-sidebar">Главная</aside>';
    const main = '<main class="helpra-stage">';
    const html = `${shell}${menu}${main}${source}</main></div>`;
    const unit = path.join(root, 'units/accounts');
    const recipe = `recipes/${entrypoint}.screen.json`;
    await write(root, `original/Business/${entrypoint}`, html);
    await write(unit, 'pool.json', { cabinet: [shell, main, '</main>', '</div>'], menu: [menu], [domainId]: parts });
    await write(unit, recipe, { schemaVersion: 1, body: [{ use: 'cabinet', slots: [
      [{ use: 'menu' }], [{ use: domainId, slots: [['one']] }], [],
    ] }] });
    await write(unit, 'report.json', {
      schemaVersion: 1, skipped: [],
      boards: [{ project: 'Business', id: 'artboard-0', entrypoint, recipe, roundTrip: true, bytes: Buffer.byteLength(html),
        sha256: createHash('sha256').update(html).digest('hex'), components: 3 }],
      components: [
        { id: 'cabinet', name: 'Cabinet', slots: 3, occurrences: 1 },
        { id: 'menu', name: 'Menu', slots: 0, occurrences: 1 },
        { id: domainId, name: 'WorkItem', slots: 1, occurrences: 1 },
      ],
    });
    const verifiedRecipe = await readFile(path.join(unit, recipe));
    const output = path.join(root, 'prepared');
    const { report } = await assembleComponentCatalogs(root, output);
    expect(report.totals.workspaceScreens).toEqual({ boards: 1, htmlEntrypoints: 1, unfoldedHtmlEntrypoints: 1 });
    const entry = report.projects.find(project => project.project === 'Business')?.workspaceScreens.matches[0];
    expect(entry).toMatchObject({ id: 'artboard-0', entrypoint, theme: 'dark', family: 'business-cabinet', unfolded: { original: 'cabinet' } });
    const candidate = path.join(output, 'Business');
    const palette = JSON.parse(await readFile(path.join(candidate, 'components/screen-pool.json'), 'utf8'));
    expect(palette[workspaceScreenId]).toEqual(['', '', '']);
    const outputRecipe = JSON.parse(await readFile(path.join(candidate, `${entrypoint}.screen.json`), 'utf8'));
    const [content, wrapper] = entry?.unfolded?.restored ?? [];
    expect(outputRecipe.body).toEqual([{ use: wrapper, slots: [[{
      use: workspaceScreenId, slots: [[{ use: 'menu' }], [{ use: content, slots: [[{ use: domainId, slots: [['one']] }]] }]],
    }]] }]);
    expect(await readFile(path.join(candidate, entrypoint), 'utf8')).toBe(html);
    expect(await readFile(path.join(unit, recipe))).toEqual(verifiedRecipe);
    expect((await assembleComponentCatalogs(root, output)).outcome).toBe('identical');
  });

  it('writes prepared-final beside current-inputs and preserves the frozen input root', async () => {
    const root = await fixture();
    const current = path.join(root, 'current-inputs');
    const final = path.join(root, 'prepared-final');
    await mkdir(current);
    for (const input of ['original', 'units']) await rename(path.join(root, input), path.join(current, input));
    await expect(assembleComponentCatalogs(current, 'output')).rejects.toThrow(/destination.*prepared-final/i);
    const { stdout } = await run(process.execPath, ['--import', 'tsx', assemblyScript, current, '--output', final]);
    expect(stdout).toContain('created: Business');
    expect((await readdir(current)).sort()).toEqual(['original', 'units']);
    expect(await readdir(path.join(root, 'output'))).toEqual([]);
    expect(await readdir(final)).toEqual(expect.arrayContaining(['Business', 'Works', 'Workshop', 'tokenization-report.json']));
  });

  it('rejects a stale CSS sidecar before installing any prepared project', async () => {
    const root = await fixture();
    await write(root, `original/Workshop/${css}.tokens.json`, { schemaVersion: 1, template: '.card { color: red }' });
    await expect(assembleComponentCatalogs(root, 'prepared')).rejects.toThrow(/CSS sidecar differs.*catalog\.css/iu);
    await expect(readdir(path.join(root, 'prepared'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(path.join(root, 'output'))).toEqual([]);
  });

  it.each([
    ['missing group report', 'units/works-v2/report.json', null, /works-v2/],
    ['incomplete report', 'units/accounts/report.json', { schemaVersion: 1, boards: [], components: [], skipped: [] }, /accounts/],
    ['conflicting definition', 'units/works-mvp/pool.json', { [domainId]: ['<section>', '</section>'] }, /[Cc]onflict/],
    ['unresolved use', `units/accounts/recipes/${entrypoint}.screen.json`, { schemaVersion: 1, body: [{ use: 'missing' }] }, /missing/],
    ['changed HTML', `units/accounts/recipes/${entrypoint}.screen.json`, { schemaVersion: 1, body: [{ use: domainId, slots: [['changed']] }] }, /round.trip/i],
    ['duplicate pool key', 'units/accounts/pool.json', `{"${domainId}":["a"],"${domainId}":["<article>","</article>"]}`, /duplicate/i],
  ])('rejects %s without exposing a partial output', async (_label, filename, content, error) => {
    const root = await fixture();
    if (content === null) await rm(path.join(root, filename));
    else await write(root, filename, content);
    await expect(assembleComponentCatalogs(root)).rejects.toThrow(error);
    expect(await readdir(path.join(root, 'output'))).toEqual([]);
  });

  it('rejects duplicate coverage across groups and unauthorized Workshop descriptor fields', async () => {
    const root = await fixture();
    const duplicate = await readFile(path.join(root, 'units/accounts/boards.json'), 'utf8');
    await write(root, 'units/admin/boards.json', duplicate);
    await expect(assembleComponentCatalogs(root)).rejects.toThrow(/duplicate catalog board.*Business\/artboard-0/i);
    await write(root, 'units/admin/boards.json', []);
    const overlay = `units/workshop/overlay/Workshop/${descriptor}`;
    const board = JSON.parse(await readFile(path.join(root, overlay), 'utf8'));
    await write(root, overlay, { ...board, theme: 'light' });
    await expect(assembleComponentCatalogs(root)).rejects.toThrow(/beyond the approved entrypoint/);
    expect(await readdir(path.join(root, 'output'))).toEqual([]);
  });
});
