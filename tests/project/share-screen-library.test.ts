import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseScreenConstants, SCREEN_CONSTANTS_PATH } from '../../src/contracts/screen-constants.js';
import { archivedScreenPoolPath, publicScreenPoolPath } from '../../src/project/screen-definitions.js';
import { readSnapshot } from '../../src/project/revisions.js';
import { readSourceView } from '../../src/project/source-view.js';
import { hashBytes } from '../../src/project/paths.js';
import { applySharedLibrary, changedSources, sourceRevision, type ApplyPlan } from '../../scripts/shared-screen-library-apply.mjs';
import { projectNames, readProjectSet } from '../../scripts/shared-screen-library-projects.mjs';
import { copyPortableProject } from '../../scripts/shared-screen-library-snapshots.mjs';

const run = promisify(execFile);
const app = fileURLToPath(new URL('../../', import.meta.url));
const html = 'src/board.html';
const css = 'assets/shared.css';
const archiveCommon = 'archive-common';
const archiveUnused = 'archive-unused';
const initialConstants = { base: 'red', color: '[[hd-token:base]]' };
const initialPool = { Wrapper: ['<main style="color:[[hd-token:color]]">', '</main>'] };
const rendered = (project: string, color: string, tag: string, dash = '') =>
  `<main style="color:${color}"><${tag}>${project}</${tag}>${dash}</main>`;
const review = '.system/review/threads/comment.json';
const history = '.system/history/saved/files/src/board.html';

describe('share-screen-library CLI', () => {
  let root: string;
  const save = async (name: string, content: string) => {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  const json = (name: string, value: unknown) => save(name, JSON.stringify(value));
  const read = (name: string) => readFile(path.join(root, name), 'utf8');
  const readJson = async (name: string): Promise<unknown> => JSON.parse(await read(name));
  const launch = (mode: string, ...args: string[]) => run(process.execPath, [
    '--import', import.meta.resolve('tsx'),
    path.join(app, 'scripts/share-screen-library.mts'), mode, path.join(root, 'input'), ...args,
  ], { cwd: root, timeout: 90_000 });
  const destination = (name = 'candidate') => path.join(root, name);
  const sync = (name = 'candidate') => launch('sync', '--to', destination(name));
  const check = (name?: string) => launch('sync', '--check', ...(name ? ['--to', destination(name)] : []));
  const shared = (file: string) => `input/shared-library/${file}`;

  const localProjects = { Business: '../example-commerce/design', Works: '../design' };
  async function useLocalProjects() {
    await mkdir(path.join(root, 'example-commerce'), { recursive: true });
    await rename(path.join(root, 'input/Business'), path.resolve(root, 'input', localProjects.Business));
    await rename(path.join(root, 'input/Works'), path.resolve(root, 'input', localProjects.Works));
    await json('input/projects.local.json', localProjects);
  }

  async function fixture(project: string) {
    const base = `input/${project}`;
    const archive = `archive-${project}`;
    await json(`${base}/design.manifest.json`, {
      schemaVersion: 1, projectId: project.toLowerCase(), name: project, designSystem: 'design-system/system.json', components: 'components',
      canvases: ['canvases/canvas.json'], sourceRoots: ['src'], assetRoots: ['assets'], extensions: { componentScreens: 1 },
    });
    await json(`${base}/design.lock.json`, { schemaVersion: 1, renderer: { name: 'helpra-web', version: '1' }, tokenProfile: 'dtcg-2025.10-core-v1', dependencies: {} });
    await json(`${base}/canvases/canvas.json`, { schemaVersion: 1, id: 'canvas', name: 'Canvas', order: 0, pagePaths: ['canvases/page.json'] });
    await json(`${base}/canvases/page.json`, { schemaVersion: 1, id: 'page', canvasId: 'canvas', name: 'Page', artboardPaths: ['canvases/board.json'], order: 0 });
    await json(`${base}/canvases/board.json`, {
      schemaVersion: 1, id: 'board', pageId: 'page', name: 'Board', order: 0, position: { x: 0, y: 0 },
      viewport: { width: 200, height: 200 }, theme: 'light', entrypoint: { kind: 'html', path: html }, scenario: { id: 'case' },
    });
    await json(`${base}/${SCREEN_CONSTANTS_PATH}`, { ...initialConstants, [`accent-${project}`]: 'gray' });
    await json(`${base}/${publicScreenPoolPath}`, { ...initialPool, [`Public${project}`]: ['<hr>'] });
    const archives = new Map<string, Record<string, string[]>>();
    for (const [id, parts] of [[archive, ['<small>', '</small>']], [archiveCommon, ['<b>', '</b>']], [archiveUnused, ['<aside>']]] as const) {
      const file = archivedScreenPoolPath(id);
      const entries = archives.get(file) ?? {};
      entries[id] = [...parts];
      archives.set(file, entries);
    }
    for (const [file, entries] of archives) await json(`${base}/${file}`, entries);
    await json(`${base}/${html}.screen.json`, {
      schemaVersion: 1, body: [{ use: 'Wrapper', slots: [[{ use: archiveCommon, slots: [[project]] }, { use: archive, slots: [['!']] }]] }],
    });
    await save(`${base}/${html}`, rendered(project, 'red', 'b', '<small>!</small>'));
    await save(`${base}/${css}`, '.board{color:red}');
    await json(`${base}/${css}.tokens.json`, { schemaVersion: 1, template: '.board{color:[[hd-token:color]]}' });
    await save(`${base}/${review}`, `review for ${project}`);
    await save(`${base}/${history}`, `old version of ${project}`);
    await save(`${base}/.system/local/source-view`, 'this belongs to the original working copy');
  }

  async function prepareCssPlans(): Promise<ApplyPlan[]> {
    const plans: ApplyPlan[] = [];
    const set = await readProjectSet(path.join(root, 'input'));
    for (const { project, root: directory } of set.projects) {
      const candidate = path.join(root, 'stage', project);
      await mkdir(path.dirname(candidate), { recursive: true });
      const verifySource = await copyPortableProject(directory, candidate);
      const before = await sourceRevision(candidate);
      await save(`stage/${project}/${css}`, '.board{color:blue}');
      const after = await sourceRevision(candidate);
      plans.push({ project, root: directory, candidate, before, after, changes: changedSources(before, after, [css]), verifySource });
    }
    return plans;
  }

  async function testCommit(verify: () => Promise<void>) {
    const contents = await read(shared('baseline.json'));
    return {
      root: path.join(root, 'input', 'shared-library'), baselineBefore: hashBytes(contents), baselineContent: `${contents}\n`, verify,
    };
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'helpra share screens '));
    await Promise.all(projectNames.map(fixture));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it.each(['local', 'git'] as const)('synchronizes only Business and Works from a %s set', async layout => {
    if (layout === 'local') await useLocalProjects();
    else {
      await rename(path.join(root, 'input/Business'), path.join(root, 'input/business'));
      await rename(path.join(root, 'input/Works'), path.join(root, 'input/works'));
    }
    const business = layout === 'local' ? 'example-commerce/design' : 'input/business';
    const works = layout === 'local' ? 'design' : 'input/works';
    const workshop = `input/Workshop/${html}`;
    await save(workshop, 'unrelated working copy');
    await launch('init');
    expect(await readJson(shared('baseline.json'))).toEqual({
      schemaVersion: 1, projects: { Business: expect.any(Object), Works: expect.any(Object) },
    });
    expect(await readJson(shared(publicScreenPoolPath))).toEqual({ ...initialPool, PublicBusiness: ['<hr>'], PublicWorks: ['<hr>'] });
    expect(await readJson(shared(archivedScreenPoolPath('archive-Business')))).toHaveProperty('archive-Business');
    expect(await readJson(shared(archivedScreenPoolPath('archive-Works')))).toHaveProperty('archive-Works');
    for (const id of [archiveUnused, 'archive-Workshop']) {
      await expect(read(shared(archivedScreenPoolPath(id)))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    await json(shared(SCREEN_CONSTANTS_PATH), { ...initialConstants, base: 'blue', 'accent-Business': 'gray', 'accent-Works': 'gray' });
    await sync();
    expect(await readdir(destination())).toEqual(['business', 'works']);
    expect(await read('candidate/business/assets/shared.css')).toBe('.board{color:blue}');
    expect(await read(`${business}/${css}`)).toBe('.board{color:red}');
    expect((await check('candidate')).stdout).toMatch(/current/);
    await rename(path.join(root, 'candidate/business'), path.join(root, 'candidate/business-copy'));
    await rename(path.join(root, 'candidate/works'), path.join(root, 'candidate/business'));
    await rename(path.join(root, 'candidate/business-copy'), path.join(root, 'candidate/works'));
    await expect(check('candidate')).rejects.toMatchObject({ code: 1, stderr: /Business.*project identity/i });
    await launch('sync', '--apply');
    for (const [project, directory] of [['Business', business], ['Works', works]] as const) {
      expect(await read(`${directory}/${html}`)).toBe(rendered(project, 'blue', 'b', '<small>!</small>'));
      expect(await read(`${directory}/${review}`)).toBe(`review for ${project}`);
    }
    expect(await read(workshop)).toBe('unrelated working copy');
    expect((await check()).stdout).toMatch(/current/);
    expect((await launch('recover')).stdout).toMatch(/No library apply/);
  }, 120_000);

  it('can publish a saved recipe after it drops the last use of an installed archive component', async () => {
    await useLocalProjects();
    await launch('init');
    await launch('sync', '--apply');
    await sync();

    const id = 'archive-Business';
    const shard = archivedScreenPoolPath(id);
    const project = 'example-commerce/design';
    const recipe = { schemaVersion: 1, body: [{ use: 'Wrapper', slots: [[{ use: archiveCommon, slots: [['Business']] }]] }] };
    const output = rendered('Business', 'red', 'b');
    for (const base of [project, 'candidate/business']) {
      await json(`${base}/${html}.screen.json`, recipe);
      await save(`${base}/${html}`, output);
    }
    expect((await check()).stdout).toMatch(/current/);
    await expect(check('candidate')).rejects.toMatchObject({ stderr: /Stale library projection/ });

    const canonical = await read(shared(shard));
    await json(shared(shard), { ...JSON.parse(canonical), [id]: ['<em>', '</em>'] });
    await expect(check()).rejects.toMatchObject({ stderr: /Stale library projection/ });
    await save(shared(shard), canonical);
    await launch('sync', '--apply');
    await expect(read(`${project}/${shard}`)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await read(`${project}/${html}`)).toBe(output);
    expect((await check()).stdout).toMatch(/current/);
  }, 120_000);

  it('rejects local aliases, overlaps, duplicate identities and candidate paths entering external roots', async () => {
    await useLocalProjects();
    const map = 'input/projects.local.json';
    await json(map, { Business: localProjects.Business, Works: localProjects.Business });
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: /overlap/i });
    await mkdir(path.join(root, 'design/nested'));
    await json(map, { Business: '../design/nested', Works: localProjects.Works });
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: /overlap/i });
    await json(map, { Business: './Workshop', Works: localProjects.Works });
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: /outside the input/i });
    await symlink(path.join(root, 'design'), path.join(root, 'linked-design'));
    await json(map, { ...localProjects, Works: '../linked-design' });
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: /ordinary directory/i });
    await save(map, `{"Business":"ignored","Business":"${localProjects.Business}","Works":"${localProjects.Works}"}`);
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: /Duplicate JSON key.*projects.local.json/ });
    await json(map, localProjects);
    const manifest = 'design/design.manifest.json';
    const before = await read(manifest);
    await save(manifest, await read('example-commerce/design/design.manifest.json'));
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: /duplicate project identity/i });
    await save(manifest, before);
    await launch('init');
    await expect(sync('design/nested/candidate')).rejects.toMatchObject({ code: 1, stderr: /outside.*project roots/i });
    await expect(check('example-commerce')).rejects.toMatchObject({ code: 1, stderr: /outside.*project roots/i });
    const baseline = shared('baseline.json');
    const original = JSON.parse(await read(baseline));
    await json(baseline, { ...original, projects: { ...original.projects, Workshop: {} } });
    await expect(check()).rejects.toMatchObject({ code: 1, stderr: /baseline project set/i });
  }, 120_000);

  it('recovers interrupted writes only in the external copies bound to the journal', async () => {
    await useLocalProjects();
    await launch('init');
    const plans = await prepareCssPlans();
    const set = await readProjectSet(path.join(root, 'input'));
    let checks = 0;
    const external = '.board{color:gold}';
    const commit = await testCommit(async () => {
      if (++checks === 1) return;
      await save(`design/${css}`, external);
      throw new Error('Interrupted before baseline update');
    });
    await expect(applySharedLibrary(plans, path.join(root, 'backups'), { ...commit, projectSet: set.identity })).rejects.toThrow(/Works\/assets\/shared\.css/);
    const journal = await read(shared('apply-journal.json'));
    expect(JSON.parse(journal).projects.map((entry: { project: string }) => entry.project)).toEqual(['Business', 'Works']);
    await expect(check()).rejects.toMatchObject({ code: 1, stderr: /interrupted library apply/ });
    await cp(path.join(root, 'design'), path.join(root, 'different-copy'), { recursive: true });
    await json('input/projects.local.json', { ...localProjects, Works: '../different-copy' });
    await expect(launch('recover')).rejects.toMatchObject({ code: 1, stderr: /different project set/ });
    expect(await read(`different-copy/${css}`)).toBe(external);
    expect(await read(shared('apply-journal.json'))).toBe(journal);
    await json('input/projects.local.json', localProjects);
    await expect(launch('recover')).rejects.toMatchObject({ code: 1, stderr: /Source conflict for Works/ });
    expect(await read(`design/${css}`)).toBe(external);
    await save(`design/${css}`, '.board{color:blue}');
    expect((await launch('recover')).stdout).toContain('Recovered');
    expect(await read(`design/${css}`)).toBe('.board{color:red}');
    expect(await read(`example-commerce/design/${css}`)).toBe('.board{color:red}');
    expect(await read(`input/Workshop/${css}`)).toBe('.board{color:red}');
    await expect(read(shared('apply-journal.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 120_000);

  it('bootstraps a union and produces repeatable portable candidates from edits to one library', async () => {
    await launch('init');
    expect(await readJson(shared(SCREEN_CONSTANTS_PATH))).toEqual({
      ...initialConstants, 'accent-Business': 'gray', 'accent-Works': 'gray', 'accent-Workshop': 'gray',
    });
    expect(await readJson(shared(archivedScreenPoolPath(archiveUnused)))).toHaveProperty(archiveUnused, ['<aside>']);
    await expect(check()).rejects.toMatchObject({ code: 1, stderr: /Stale library projection/ });
    await json(shared(SCREEN_CONSTANTS_PATH), { ...initialConstants, base: 'blue', 'accent-Business': 'gray', 'accent-Works': 'gray', 'accent-Workshop': 'gray' });
    const publicPool = {
      Wrapper: ['<main style="color:[[hd-token:color]]">', '</main>'],
      PublicBusiness: ['<hr>'], PublicWorks: ['<hr>'], PublicWorkshop: ['<hr>'], NewPublic: ['<i>'],
    };
    await json(shared(publicScreenPoolPath), publicPool);
    await json(shared(archivedScreenPoolPath(archiveCommon)), { [archiveCommon]: ['<strong>', '</strong>'] });

    await sync();
    for (const project of projectNames) {
      expect(await readJson(`candidate/${project}/${publicScreenPoolPath}`)).toEqual(publicPool);
      expect(await read(`candidate/${project}/${html}`)).toBe(rendered(project, 'blue', 'strong', '<small>!</small>'));
      expect(await read(`candidate/${project}/${css}`)).toBe('.board{color:blue}');
      await expect(read(`candidate/${project}/${review}`)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(read(`candidate/${project}/${history}`)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await read(`input/${project}/${review}`)).toBe(`review for ${project}`);
      expect(await read(`input/${project}/${history}`)).toBe(`old version of ${project}`);
      await expect(read(`candidate/${project}/.system/local/source-view`)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(read(`candidate/${project}/${archivedScreenPoolPath(archiveUnused)}`)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await read(`input/${project}/${html}`)).toBe(rendered(project, 'red', 'b', '<small>!</small>'));
      const foreign = project === 'Works' ? 'Business' : 'Works';
      await expect(read(`candidate/${project}/${archivedScreenPoolPath(`archive-${foreign}`)}`)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect((await check('candidate')).stdout).toMatch(/current/);
    await expect(sync()).rejects.toMatchObject({ code: 1, stderr: /already exists/ });
    await json(shared(SCREEN_CONSTANTS_PATH), { ...initialConstants, base: 'green', 'accent-Business': 'gray', 'accent-Works': 'gray', 'accent-Workshop': 'gray' });
    await sync('next');
    expect(await read(`next/Works/${css}`)).toBe('.board{color:green}');
    await expect(check('candidate')).rejects.toMatchObject({ code: 1, stderr: /Stale library projection/ });
    expect(await read(`candidate/Works/${css}`)).toBe('.board{color:blue}');
  }, 120_000);

  it.each([
    [publicScreenPoolPath, { Wrapper: ['<aside>', '</aside>'] }, 'Wrapper'],
    [SCREEN_CONSTANTS_PATH, { base: 'green' }, 'base'],
    [archivedScreenPoolPath(archiveCommon), { [archiveCommon]: ['<a>', '</a>'] }, archiveCommon],
  ])('reports bootstrap conflicts in %s with both owners', async (file, contents, id) => {
    await json(`input/Workshop/${file}`, contents);
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(`Conflicting definition of ${id} in Business and Workshop`) });
    expect(await readdir(path.join(root, 'input'))).not.toContain('shared-library');
  });

  it('rejects duplicate JSON keys and permits a retry after their resolution', async () => {
    const file = `input/Works/${SCREEN_CONSTANTS_PATH}`;
    await save(file, String.raw`{"base":"red","\u0062ase":"green"}`);
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: /Duplicate JSON key.*screen-constants/ });
    await json(file, initialConstants);
    await launch('init');
    await expect(launch('init')).rejects.toMatchObject({ code: 1, stderr: /already exists/ });
  });

  it('detects local definition and generated edits without overwriting either', async () => {
    await launch('init');
    const file = `input/Works/${publicScreenPoolPath}`;
    const original = await read(file);
    const edit = JSON.stringify({ ...initialPool, Local: ['<section>'] });
    await save(file, edit);
    await expect(sync()).rejects.toMatchObject({ code: 1, stderr: /Library conflict for Works\/components\/screen-pool\.json/ });
    expect(await read(file)).toBe(edit);
    await save(file, original);
    await save(`input/Workshop/${html}`, '<p>Hand-edited source</p>');
    await expect(sync()).rejects.toMatchObject({ code: 1, stderr: /Workshop.*generated output is stale[\s\S]*src\/board\.html/ });
    expect(await read(`input/Workshop/${html}`)).toBe('<p>Hand-edited source</p>');
    expect(await readdir(root)).toEqual(['input']);
  }, 60_000);

  it('validates shared entries even when unused and leaves no partially rebuilt candidate', async () => {
    await launch('init');
    await json(shared(archivedScreenPoolPath(archiveUnused)), { [archiveUnused]: ['<p>[[hd-token:missing]]</p>'] });
    await expect(sync()).rejects.toMatchObject({ code: 1, stderr: new RegExp(archiveUnused) });
    await json(shared(archivedScreenPoolPath(archiveUnused)), { [archiveUnused]: ['<aside>'] });
    await json(shared(archivedScreenPoolPath('archive-Workshop')), { 'archive-Workshop': ['<small>'] });
    await expect(sync()).rejects.toMatchObject({ code: 1, stderr: /Workshop[\s\S]*archive-Workshop/ });
    expect(await readdir(root)).toEqual(['input']);
    expect(await read(`input/Business/${html}`)).toBe(rendered('Business', 'red', 'b', '<small>!</small>'));
  }, 60_000);

  it('rejects a destination inside the source and a symlink in the portable tree', async () => {
    await launch('init');
    await expect(launch('sync', '--to', path.join(root, 'input/Works/candidate'))).rejects.toMatchObject({ code: 1, stderr: /outside the input/ });
    await symlink(path.join(root, 'input/Business', html), path.join(root, 'input/Works/link.html'));
    await expect(sync()).rejects.toMatchObject({ code: 1, stderr: /ordinary file or directory.*Works\/link\.html/ });
    expect(await readdir(root)).toEqual(['input']);
  }, 60_000);

  it('applies one alias change in place, preserves reviewed history, and advances the baseline', async () => {
    await launch('init');
    const before = await Promise.all(projectNames.map(async project => {
      const directory = path.join(root, 'input', project);
      return { project, directory, inode: (await stat(directory)).ino, revision: await sourceRevision(directory) };
    }));
    const initialShared = parseScreenConstants(await readJson(shared(SCREEN_CONSTANTS_PATH)));
    await json(shared(SCREEN_CONSTANTS_PATH), { ...initialShared, color: '[[hd-token:accent-Works]]' });
    expect((await launch('sync', '--apply')).stdout).toMatch(/Applied shared library across three projects/);
    for (const { project, directory, inode, revision } of before) {
      expect((await stat(directory)).ino).toBe(inode);
      expect(await read(`input/${project}/${html}`)).toBe(rendered(project, 'gray', 'b', '<small>!</small>'));
      expect(await read(`input/${project}/${css}`)).toBe('.board{color:gray}');
      expect(await read(`input/${project}/${review}`)).toBe(`review for ${project}`);
      expect(await read(`input/${project}/${history}`)).toBe(`old version of ${project}`);
      expect((await readSnapshot(directory, revision.contentRevision)).contentRevision).toBe(revision.contentRevision);
      const after = await sourceRevision(directory);
      expect(after.contentRevision).not.toBe(revision.contentRevision);
      expect((await readSnapshot(directory, after.contentRevision)).contentRevision).toBe(after.contentRevision);
      expect(await readSourceView(directory, () => Promise.resolve('live'), () => Promise.resolve('pinned'))).toBe('live');
    }
    expect((await check()).stdout).toMatch(/current/);
    expect((await launch('sync', '--apply')).stdout).toMatch(/0 changed files/);
    const projection = parseScreenConstants(await readJson(shared(SCREEN_CONSTANTS_PATH)));
    await json(shared(SCREEN_CONSTANTS_PATH), { ...projection, color: '[[hd-token:base]]' });
    await launch('sync', '--apply');
    expect(await read(`input/Business/${css}`)).toBe('.board{color:red}');
    expect((await check()).stdout).toMatch(/current/);
  }, 120_000);

  it('rolls back the three roots when committing the baseline fails and leaves new review edits in place', async () => {
    const plans = await prepareCssPlans();
    await launch('init');
    let checks = 0;
    const commit = await testCommit(async () => {
      if (++checks === 1) return;
      for (const { project, root: directory, before } of plans) {
        expect(await read(`input/${project}/${css}`)).toBe('.board{color:blue}');
        expect(await readSourceView(directory, () => Promise.resolve('live'), revision => Promise.resolve(revision))).toBe(before.contentRevision);
      }
      await save(`input/Works/${review}`, 'new review while source is pinned');
      throw new Error('Injected baseline commit failure');
    });
    await expect(applySharedLibrary(plans, path.join(root, 'backups'), commit)).rejects.toThrow('Injected baseline commit failure');
    for (const { project, root: directory, before } of plans) {
      expect(await read(`input/${project}/${css}`)).toBe('.board{color:red}');
      expect((await sourceRevision(directory)).contentRevision).toBe(before.contentRevision);
      expect(await readSourceView(directory, () => Promise.resolve('live'), () => Promise.resolve('pinned'))).toBe('live');
    }
    expect(await read(`input/Works/${review}`)).toBe('new review while source is pinned');
    await expect(read(shared('apply-journal.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60_000);

  it('rejects source changes after preflight before writing any working copy', async () => {
    await launch('init');
    const plans = await prepareCssPlans();
    const commit = await testCommit(async () => {});
    await save(`input/Workshop/${html}`, 'source changed after preflight');
    await expect(applySharedLibrary(plans, path.join(root, 'backups'), commit)).rejects.toThrow(/changed while preparing.*Workshop\/src\/board\.html/);
    for (const project of projectNames) expect(await read(`input/${project}/${css}`)).toBe('.board{color:red}');
    expect(await read(`input/Workshop/${html}`)).toBe('source changed after preflight');
    await expect(read(shared('apply-journal.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60_000);

  it('retains the before view for recovery when rollback encounters an external edit', async () => {
    await launch('init');
    const plans = await prepareCssPlans();
    let checks = 0;
    const external = '.board{color:gold}';
    const commit = await testCommit(async () => {
      if (++checks === 1) return;
      await save(`input/Works/${css}`, external);
      throw new Error('Interrupted before baseline update');
    });
    await expect(applySharedLibrary(plans, path.join(root, 'backups'), commit)).rejects.toThrow(/Works\/assets\/shared\.css/);
    expect(await read(`input/Works/${css}`)).toBe(external);
    const works = path.join(root, 'input', 'Works');
    expect(await readSourceView(works, () => Promise.resolve('live'), () => Promise.resolve('pinned'))).toBe('pinned');
    await expect(launch('recover')).rejects.toMatchObject({ code: 1, stderr: /Source conflict for Works/ });
    expect(await read(`input/Works/${css}`)).toBe(external);
    await save(`input/Works/${css}`, '.board{color:blue}');
    expect((await launch('recover')).stdout).toContain('Recovered');
    for (const project of projectNames) expect(await read(`input/${project}/${css}`)).toBe('.board{color:red}');
    expect(await readSourceView(works, () => Promise.resolve('live'), () => Promise.resolve('pinned'))).toBe('live');
    await expect(read(shared('apply-journal.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60_000);
});
