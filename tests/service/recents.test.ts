import { mkdtemp, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { LocalRecents } from '../../src/project/recents.js';
import { createDemoProject } from '../../src/project/demo.js';
import { createDesignSystem } from '../../src/project/design-system-seed.js';
import { ProjectWorkspace } from '../../src/project/workspace.js';
import { listRecentsOutputSchema, newestRecents, type RecentItem } from '../../src/contracts/recents.js';
import { listValidatedRecents, type ProjectCatalogSummary } from '../../src/project/catalog-summary.js';
import type { RegistryEntry } from '../../src/contracts/project.js';
import { DesignError } from '../../src/contracts/design-error.js';
import { SystemArtifacts } from '../../src/render/system-artifacts.js';
import { browseStandaloneDesignSystem } from '../../src/system/browser.js';

vi.mock('node:fs/promises', async () => {
  const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return { ...original, open: vi.fn(original.open), opendir: vi.fn(original.opendir), readdir: vi.fn(original.readdir) };
});

function canvas(workingCopyId: string, canvasId: string, openedAt: string, projectId = 'shared-project'): RecentItem {
  return { kind: 'canvas', workingCopyId, projectId, projectName: 'Workspace', canvasId, canvasName: canvasId, openedAt };
}

const first = canvas('copy-a', 'canvas-a', '2026-01-01T00:00:00.000Z');
const next = canvas('copy-b', 'canvas-b', '2026-01-02T00:00:00.000Z');
const noRegisteredSystem = async () => undefined;

function summary(canvasId: string): ProjectCatalogSummary {
  return {
    manifest: { schemaVersion: 1, projectId: 'shared-project', name: 'Workspace', designSystem: 'design-system/system.json',
      components: 'components', canvases: [], sourceRoots: [], assetRoots: [] },
    canvases: [{ id: canvasId, name: canvasId, pageCount: 1, artboardCount: 1, pendingApprovalCount: 0 }],
    pendingApprovalCount: 0, selectableIds: new Set(), pageIds: new Set(), pagesById: new Map(),
  };
}

const available = (workingCopyId: string): RegistryEntry => ({
  workingCopyId, projectId: 'shared-project', rootPath: '/fixture', lastOpenedAt: first.openedAt,
});

test('migrates older copies without projectId and saves one latest visit per project and system', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'design-recents-'));
  const file = join(directory, 'recents.json');
  const system: RecentItem = { kind: 'design_system', systemId: 'design-system', name: 'Длинное имя дизайн-системы '.repeat(10), openedAt: first.openedAt };
  const newestSystem = { ...system, openedAt: '2026-01-03T00:00:00.000Z' };
  try {
    await writeFile(file, JSON.stringify({ schemaVersion: 1, items: [first, system, { ...next, projectId: undefined }, newestSystem] }));
    const recents = new LocalRecents(directory);
    await recents.load(new Map([['copy-a', 'shared-project'], ['copy-b', 'shared-project']]), async entries => newestRecents(entries));
    expect(recents.list()).toEqual([newestSystem, next]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ schemaVersion: 1, items: [newestSystem, next] });

    await recents.touch(first); // A slower read can finish after a newer visit.
    expect(recents.list()).toEqual([newestSystem, next]);
    const changedPage = { ...first, pageId: 'page-new', pageName: 'Длинное имя страницы '.repeat(12), openedAt: '2026-01-04T00:00:00.000Z' };
    await recents.touch(changedPage);
    expect(listRecentsOutputSchema.parse({ items: recents.list() }).items).toEqual([changedPage, newestSystem]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('chooses the latest available copy and stops reading topologies once the limit is met', async () => {
  const visited = [next, first, canvas('copy-other', 'other-canvas', first.openedAt, 'other-project')];
  const reads: string[] = [];
  const summarize = async (id: string): Promise<ProjectCatalogSummary> => {
    reads.push(id);
    if (id !== 'copy-a') throw new DesignError('not_found', 'Working copy was removed');
    return summary('canvas-a');
  };
  await expect(listValidatedRecents(visited, ['copy-a', 'copy-b', 'copy-other'].map(available), noRegisteredSystem, summarize, 1))
    .resolves.toMatchObject([{ kind: 'canvas', workingCopyId: 'copy-a', canvasName: 'canvas-a' }]);
  expect(reads).toEqual(['copy-b', 'copy-a']);
});

test.each(['missing', 'source_conflict', 'missing_reference', 'ENOENT'] as const)('persists only confirmed cleanup when catalog validation is %s', async failure => {
  const directory = await mkdtemp(join(tmpdir(), 'design-recents-'));
  const file = join(directory, 'recents.json');
  const copies = ['copy-a', 'copy-b'].map(available);
  const projects = new Map(copies.map(copy => [copy.workingCopyId, copy.projectId]));
  try {
    await writeFile(file, JSON.stringify({ schemaVersion: 1, items: [next, first] }));
    const recents = new LocalRecents(directory);
    const summarize = async (id: string) => {
      if (id === 'copy-a') return summary('canvas-a');
      if (failure === 'missing') return summary('another-canvas');
      if (failure === 'ENOENT') throw Object.assign(new Error('Descriptor is missing during a write'), { code: failure });
      throw new DesignError(failure, 'Descriptor is being updated');
    };
    await recents.load(projects, async items => {
      const deferred: RecentItem[] = [];
      const valid = await listValidatedRecents(items, copies, noRegisteredSystem, summarize, undefined, item => deferred.push(item));
      return [...valid, ...deferred];
    });
    const system: RecentItem = { kind: 'design_system', systemId: 'unrelated-system', name: 'Design', openedAt: next.openedAt };
    await recents.touch(system);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      items: failure === 'missing' ? [system, first] : [system, next, first],
    });
    const restored = await listValidatedRecents(recents.list(), copies, noRegisteredSystem, async id => summary(id.replace('copy-', 'canvas-')));
    expect(restored).toMatchObject([failure === 'missing' ? first : next]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('keeps a registered system visit in history while its descriptor is unavailable, including across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'design-recents-'));
  const projectRoot = join(directory, 'project');
  const systemRoot = join(projectRoot, 'design-system');
  const descriptor = join(systemRoot, 'system.json');
  const stateDir = join(directory, 'registry');
  const workspace = new ProjectWorkspace({ stateDir });
  const restarted = new ProjectWorkspace({ stateDir });
  try {
    await createDemoProject(projectRoot);
    await workspace.initialize();
    const { workingCopyId } = await workspace.openProject({ rootPath: projectRoot });
    const { systemId } = await workspace.registerDesignSystem({ rootPath: systemRoot });
    const project = await workspace.touchRecent({ kind: 'canvas', workingCopyId, canvasId: 'canvas-landing' });
    const system = await workspace.touchRecent({ kind: 'design_system', systemId });
    await expect(workspace.listRecents(1)).resolves.toMatchObject([system]);
    await rename(descriptor, descriptor + '.bak');
    await expect(workspace.listRecents(1)).resolves.toMatchObject([project]);
    await workspace.close();

    await restarted.initialize();
    await expect(restarted.listRecents(1)).resolves.toMatchObject([project]);
    await rename(descriptor + '.bak', descriptor);
    await expect(restarted.listRecents(1)).resolves.toMatchObject([system]);
  } finally {
    await workspace.close();
    await restarted.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('keeps every distinct project and design system, with kind-specific IDs', () => {
  const items = Array.from({ length: 120 }, (_, index) => canvas('copy-' + index, 'canvas', first.openedAt, 'project-' + index));
  const system: RecentItem = { kind: 'design_system', systemId: 'project-0', name: 'Design', openedAt: next.openedAt };
  expect(newestRecents([first, next, system, ...items])).toEqual([next, system, ...items]);
});

test.each(['tokens.json', 'canonical-tokens.json', 'asset.bin'])('backfills local recents when opening fails because of %s', async (file) => {
  const directory = await mkdtemp(join(tmpdir(), 'design-recents-'));
  const projectRoot = join(directory, 'project');
  const stateDir = join(directory, 'registry');
  const workspace = new ProjectWorkspace({ stateDir });
  const restarted = new ProjectWorkspace({ stateDir });
  try {
    await createDemoProject(projectRoot);
    await workspace.initialize();
    const { workingCopyId } = await workspace.openProject({ rootPath: projectRoot });
    const oldest = await workspace.touchRecent({ kind: 'canvas', workingCopyId, canvasId: 'canvas-landing' });
    const visits = [];
    for (let index = 0; index < 4; index++) {
      const { systemId } = await createDesignSystem(workspace, { name: `Recent system ${index}`, preset: 'blank' });
      visits.unshift(await workspace.touchRecent({ kind: 'design_system', systemId }));
    }
    const [latest, ...otherSystems] = visits;
    if (!latest || latest.kind !== 'design_system') throw new Error('The new system visit is missing');
    const root = workspace.designSystemRoot(latest.systemId);
    const member = join(root, file);
    const asset = file === 'asset.bin';
    const healthy = asset ? '' : await readFile(join(root, 'tokens.json'), 'utf8');
    if (file === 'canonical-tokens.json') {
      const { system } = await workspace.resolveRegisteredDesignSystem(latest.systemId, false);
      await writeFile(join(root, 'system.json'), JSON.stringify({
        ...system, extensions: { ...system.extensions, canonical: { tokens: `design-system/${file}` } },
      }));
    }
    await writeFile(member, healthy);
    await expect(workspace.listRecents(4)).resolves.toMatchObject(visits);
    if (asset) await truncate(member, 16 * 1024 * 1024 + 1);
    else await writeFile(member, '{');
    await expect(browseStandaloneDesignSystem(workspace, new SystemArtifacts(stateDir),
      { systemId: latest.systemId, browser: { kind: 'catalog' } }, 'http://preview.invalid'))
      .rejects.toMatchObject({ code: asset ? 'resource_limit' : 'invalid_input' });
    await expect(workspace.listRecents(4)).resolves.toMatchObject([...otherSystems, oldest]);
    await expect(workspace.readRecentHistory(4)).resolves.toMatchObject({ unavailableSystemIds: [latest.systemId] });
    expect((await workspace.listDesignSystems()).find(system => system.systemId === latest.systemId)?.available).toBe(false);
    await workspace.close();

    await restarted.initialize();
    await expect(restarted.listRecents(4)).resolves.toMatchObject([...otherSystems, oldest]);
    await writeFile(member, healthy);
    await expect(restarted.listRecents(4)).resolves.toMatchObject(visits);
  } finally {
    await workspace.close();
    await restarted.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('keeps a system with malformed optional foundation when the Local browser can open it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'design-recents-'));
  const workspace = new ProjectWorkspace({ stateDir: directory });
  try {
    await workspace.initialize();
    const { systemId } = await createDesignSystem(workspace, { name: 'Local system', preset: 'blank' });
    const visit = await workspace.touchRecent({ kind: 'design_system', systemId });
    const foundation = join(workspace.designSystemRoot(systemId), 'tokens', 'foundation.tokens.json');
    await writeFile(foundation, '{');

    await expect(browseStandaloneDesignSystem(workspace, new SystemArtifacts(directory),
      { systemId, browser: { kind: 'catalog' } }, 'http://preview.invalid')).resolves.toMatchObject({
      projectId: systemId, browser: { kind: 'catalog' },
    });
    await expect(workspace.readRecentHistory(4)).resolves.toEqual({ items: [visit] });
    await expect(workspace.listDesignSystems()).resolves.toMatchObject([{ systemId, available: true }]);
  } finally {
    await workspace.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('startup skips inventory and Home checks only eligible metadata without opening assets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'design-recents-'));
  const workspace = new ProjectWorkspace({ stateDir: directory });
  const restarted = new ProjectWorkspace({ stateDir: directory });
  const roots: string[] = [];
  try {
    await workspace.initialize();
    for (let index = 0; index < 6; index++) {
      const { systemId } = await createDesignSystem(workspace, { name: `System ${index}`, preset: 'blank' });
      const root = workspace.designSystemRoot(systemId);
      roots.push(root);
      await writeFile(join(root, 'unrelated.txt'), 'An asset not used by Recents');
      await workspace.touchRecent({ kind: 'design_system', systemId });
    }
    await workspace.close();
    const browse = vi.spyOn(restarted, 'resolveBrowsableDesignSystem');
    const enumerate = vi.mocked(fs.opendir).mockClear();
    const open = vi.mocked(fs.open).mockClear();
    try {
      await restarted.initialize();
      expect(browse).not.toHaveBeenCalled();
      expect(enumerate.mock.calls.some(([filename]) => roots.includes(String(filename)))).toBe(false);
      await expect(restarted.listRecents(4)).resolves.toHaveLength(4);
      expect(browse).toHaveBeenCalledTimes(4);
      expect(enumerate.mock.calls.map(([filename]) => String(filename)).filter(filename => roots.includes(filename)))
        .toEqual(roots.slice(-4).reverse());
      expect(await restarted.listDesignSystems()).toHaveLength(6);
      expect(open.mock.calls.some(([filename]) => String(filename).endsWith('unrelated.txt'))).toBe(false);
    } finally {
      browse.mockRestore();
    }
  } finally {
    await workspace.close();
    await restarted.close();
    await rm(directory, { recursive: true, force: true });
  }
});
