import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectContext, TopologyInput } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/demo.js';
import { getTopology } from '../../src/project/format.js';
import { mutateTopology } from '../../src/project/topology.js';
import { createWorkspaceService, type ProjectWorkspace } from '../../src/project/workspace.js';

describe('topology mutations', () => {
  let directory: string;
  let root: string;
  let workspace: ProjectWorkspace;
  let context: ProjectContext;
  let operation = 0;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra-topology-'));
    root = path.join(directory, 'project');
    await createDemoProject(root);
    workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
    context = await workspace.openProject({ rootPath: root });
    operation = 0;
  });
  afterEach(async () => { await workspace?.close(); await rm(directory, { recursive: true, force: true }); });

  const input = (value: Omit<TopologyInput, 'workingCopyId' | 'operationId' | 'expectedRevision'>): TopologyInput => ({ workingCopyId: context.workingCopyId, operationId: `topology-${++operation}`, expectedRevision: context.contentRevision, ...value });
  const mutate = async (value: Omit<TopologyInput, 'workingCopyId' | 'operationId' | 'expectedRevision'>) => {
    const result = await mutateTopology(workspace, input(value));
    context = await workspace.getProject(context.workingCopyId);
    return result;
  };
  const topology = () => getTopology(workspace, context.workingCopyId);

  it('creates a canvas, page and source-sharing artboard with valid defaults', async () => {
    await mutate({ kind: 'create', entity: 'canvas', value: { name: 'Prototype' } });
    const canvas = (await topology()).canvases.find((entry) => entry.value.name === 'Prototype');
    expect(canvas?.value.order).toBe(3);
    await mutate({ kind: 'create', entity: 'page', parentId: canvas?.value.id, value: { route: '/prototype' } });
    const pages = (await topology()).pages.filter((entry) => entry.value.canvasId === canvas?.value.id);
    const page = pages.find(({ value }) => value.route === '/prototype');
    expect(pages[0]?.value).toMatchObject({ name: 'Page 1', order: 0, artboardPaths: [] });
    expect(page?.value).toMatchObject({ name: 'Untitled page', order: 1, route: '/prototype' });
    await mutate({ kind: 'create', entity: 'artboard', parentId: page?.value.id, value: { entrypoint: { kind: 'html', path: 'src/landing.html' } } });
    const current = await topology();
    const board = current.artboards.find((entry) => entry.value.pageId === page?.value.id);
    expect(board?.value).toMatchObject({ name: 'Untitled artboard', position: { x: 0, y: 0 }, viewport: { width: 1120, height: 800 }, theme: 'light', scenario: { id: 'default' } });
    expect(current.canvases.find((entry) => entry.value.id === canvas?.value.id)?.value.pagePaths).toEqual([pages[0]?.path, page?.path]);
    expect(current.pages.find((entry) => entry.value.id === page?.value.id)?.value.artboardPaths).toEqual([board?.path]);
    expect(context.manifest.designSystem).toBe('design-system/system.json');
  });

  it('keeps stable IDs and paths when renaming and moving, and edits presentation metadata only', async () => {
    const before = await topology();
    const page = before.pages.find((entry) => entry.value.id === 'page-landing');
    const board = before.artboards.find((entry) => entry.value.id === 'artboard-landing-desktop');
    const css = await readFile(path.join(root, 'src/layout.css'), 'utf8');
    await mutate({ kind: 'rename', entity: 'canvas', id: 'canvas-landing', value: { name: 'Marketing' } });
    await mutate({ kind: 'rename', entity: 'page', id: 'page-landing', value: { name: 'Home' } });
    await mutate({ kind: 'rename', entity: 'artboard', id: 'artboard-landing-desktop', value: { name: 'Wide' } });
    await mutate({ kind: 'move', entity: 'canvas', id: 'canvas-landing', value: { order: 9 } });
    await mutate({ kind: 'move', entity: 'page', id: 'page-landing', parentId: 'canvas-app', value: { order: 5 } });
    await mutate({ kind: 'move', entity: 'artboard', id: 'artboard-landing-desktop', parentId: 'page-admin', value: { order: 7, position: { x: -40, y: 225 }, viewport: { width: 900, height: 700 }, theme: 'dark', scenario: { id: 'empty', fixturePath: 'fixtures/empty.json' } } });
    const current = await topology();
    expect(current.pages.find((entry) => entry.value.id === 'page-landing')).toMatchObject({ path: page?.path, value: { name: 'Home', canvasId: 'canvas-app', order: 5 } });
    expect(current.canvases.find((entry) => entry.value.id === 'canvas-landing')?.value).toMatchObject({ name: 'Marketing', order: 9, pagePaths: [expect.any(String)] });
    expect(current.pages.find(({ value }) => value.canvasId === 'canvas-landing')?.value).toMatchObject({ name: 'Page 1', artboardPaths: [] });
    expect(current.canvases.find((entry) => entry.value.id === 'canvas-app')?.value.pagePaths).toContain(page?.path);
    expect(current.pages.find((entry) => entry.value.id === 'page-admin')?.value.artboardPaths).toContain(board?.path);
    expect(current.pages.find((entry) => entry.value.id === 'page-landing')?.value.artboardPaths).not.toContain(board?.path);
    expect(current.artboards.find((entry) => entry.value.id === 'artboard-landing-desktop')).toMatchObject({ path: board?.path, value: { name: 'Wide', pageId: 'page-admin', position: { x: -40, y: 225 }, viewport: { width: 900, height: 700 }, theme: 'dark', scenario: { id: 'empty' } } });
    expect(await readFile(path.join(root, 'src/layout.css'), 'utf8')).toBe(css);
  });

  it('duplicates a whole canvas with new nested IDs and independently editable sources, retaining original review metadata', async () => {
    await mkdir(path.join(root, '.system/review/threads'), { recursive: true });
    const discussion = '{"target":{"artboardId":"artboard-landing-desktop"}}';
    await writeFile(path.join(root, '.system/review/threads/original.json'), discussion);
    await writeFile(path.join(root, '.system/review/anchor-map.json'), '{"original":"anchor"}');
    const before = await topology();
    const receipt = await mutate({ kind: 'duplicate', entity: 'canvas', id: 'canvas-landing' });
    const current = await topology();
    const copy = current.canvases.find((entry) => entry.value.name === 'Landing copy');
    const copiedPages = current.pages.filter((entry) => entry.value.canvasId === copy?.value.id);
    const copiedBoards = current.artboards.filter((entry) => copiedPages.some((page) => page.value.id === entry.value.pageId));
    expect(copy?.value.id).not.toBe('canvas-landing');
    expect(copiedPages).toHaveLength(1);
    expect(copiedBoards).toHaveLength(2);
    const originalIds = new Set([...before.canvases, ...before.pages, ...before.artboards].map((entry) => entry.value.id));
    expect([...copiedPages, ...copiedBoards].every((entry) => !originalIds.has(entry.value.id))).toBe(true);
    expect(copiedPages[0]?.value.name).toBe('Overview');
    for (const { value } of copiedBoards) {
      expect(value.entrypoint).toEqual({ kind: 'html', path: `src/screens/${value.id}.html` });
      expect(receipt.changedPaths).toContain(value.entrypoint.path);
    }
    expect(await readFile(path.join(root, '.system/review/threads/original.json'), 'utf8')).toBe(discussion);
    expect(await readFile(path.join(root, '.system/review/anchor-map.json'), 'utf8')).toBe('{"original":"anchor"}');
  });

  it('duplicates pages and artboards into the selected parent', async () => {
    await mutate({ kind: 'duplicate', entity: 'page', id: 'page-landing', parentId: 'canvas-admin', value: { name: 'Campaign', route: '/campaign' } });
    let current = await topology();
    const page = current.pages.find((entry) => entry.value.name === 'Campaign');
    expect(page?.value).toMatchObject({ canvasId: 'canvas-admin', route: '/campaign' });
    expect(current.artboards.filter((entry) => entry.value.pageId === page?.value.id)).toHaveLength(2);
    await mutate({ kind: 'duplicate', entity: 'artboard', id: 'artboard-app-desktop', parentId: page?.value.id, value: { name: 'Client variant', position: { x: 300, y: 40 } } });
    current = await topology();
    const board = current.artboards.find((entry) => entry.value.name === 'Client variant');
    expect(board?.value).toMatchObject({ pageId: page?.value.id, entrypoint: { kind: 'html', path: `src/screens/${board?.value.id}.html` } });
    expect(board?.value.position).toEqual({ x: 300, y: 40 });
    expect(await readFile(path.join(root, 'src', `${board?.value.id}.tsx`), 'utf8')).toBe(await readFile(path.join(root, 'src/client.tsx'), 'utf8'));
    expect(board?.value.id).not.toBe('artboard-app-desktop');
    expect(current.pages.find((entry) => entry.value.id === page?.value.id)?.value.artboardPaths).toContain(board?.path);
  });

  it('tracks source references to empty pages and rejects deleting a referenced page', async () => {
    const { steps } = await mutate({ kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Temporary page' } });
    const temporary = (await topology()).pages.find(page => page.value.id === steps[0]?.[0]?.id);
    if (!temporary) throw new Error('Temporary page was not created');
    const sourcePath = 'src/landing.html';
    const snapshot = await workspace.openSnapshot(context.workingCopyId, context.contentRevision);
    const source = await snapshot.readFile(sourcePath);
    const updated = await workspace.applyFiles({
      workingCopyId: context.workingCopyId, expectedRevision: context.contentRevision, operationId: 'reference-page',
      changeScope: { kind: 'project' },
      changes: [{
        path: sourcePath, expectedHash: source.hash,
        content: source.content.replace('</head>', `<link rel="alternate" href="/${temporary.path}" type="application/json"></head>`),
      }],
    });
    context = { ...context, contentRevision: updated.contentRevision };
    const renamed = await mutate({ kind: 'rename', entity: 'page', id: temporary.value.id, value: { name: 'Reference page' } });
    expect(renamed.impact.artboardIds).toEqual(['artboard-landing-desktop', 'artboard-landing-mobile']);
    await expect(mutate({ kind: 'delete', entity: 'page', id: temporary.value.id })).rejects.toMatchObject({ code: 'missing_reference' });
    expect((await topology()).pages.some(page => page.value.id === temporary.value.id)).toBe(true);
  });

  it('deletes descriptor subtrees while preserving source, discussions and prior snapshot bytes', async () => {
    await mkdir(path.join(root, '.system/review/threads'), { recursive: true });
    await writeFile(path.join(root, '.system/review/threads/original.json'), '{"artboardId":"artboard-landing-desktop"}');
    const before = context.contentRevision;
    const original = (await topology()).artboards.find((entry) => entry.value.id === 'artboard-landing-desktop');
    await mutate({ kind: 'delete', entity: 'artboard', id: 'artboard-landing-desktop' });
    expect((await topology()).artboards.some((entry) => entry.value.id === 'artboard-landing-desktop')).toBe(false);
    expect(context.diagnostics.some((diagnostic) => diagnostic.code === 'missing_example_target')).toBe(true);
    expect(await readFile(path.join(root, '.system/review/threads/original.json'), 'utf8')).toContain('artboard-landing-desktop');
    expect((await workspace.readFile(context.workingCopyId, original?.path ?? '', before)).content).toContain('artboard-landing-desktop');
    await expect(mutate({ kind: 'delete', entity: 'page', id: 'page-landing' })).rejects.toMatchObject({ code: 'invalid_input' });
    await mutate({ kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Secondary' } });
    await mutate({ kind: 'delete', entity: 'page', id: 'page-landing' });
    expect((await topology()).artboards.some((entry) => entry.value.pageId === 'page-landing')).toBe(false);
    await mutate({ kind: 'delete', entity: 'canvas', id: 'canvas-app' });
    const current = await topology();
    expect(current.canvases.map((entry) => entry.value.id)).toEqual(['canvas-landing', 'canvas-admin']);
    expect(current.pages.some((entry) => entry.value.id === 'page-app')).toBe(false);
    expect(await readFile(path.join(root, 'src/client.tsx'), 'utf8')).toContain('export default function Client');
  });

  it('rejects unknown parents, invalid metadata, extra system roots and missing targets without source writes', async () => {
    const cases: Omit<TopologyInput, 'workingCopyId' | 'operationId' | 'expectedRevision'>[] = [
      { kind: 'create', entity: 'page' },
      { kind: 'create', entity: 'page', parentId: 'page-app' },
      { kind: 'create', entity: 'artboard', parentId: 'page-app' },
      { kind: 'create', entity: 'canvas', value: { designSystem: 'other/system.json' } },
      { kind: 'rename', entity: 'canvas', id: 'canvas-app', value: { name: '' } },
      { kind: 'move', entity: 'artboard', id: 'artboard-app-desktop', value: { viewport: { width: 0, height: 600 } } },
      { kind: 'delete', entity: 'page', id: 'missing' },
    ];
    const before = context.contentRevision;
    for (const value of cases) await expect(mutate(value)).rejects.toMatchObject({ code: expect.stringMatching(/invalid_input|missing_reference/) });
    expect((await workspace.revision(context.workingCopyId)).contentRevision).toBe(before);
  });

  it('uses workspace CAS to reject external edits and retains the edited bytes', async () => {
    await workspace.ensureSnapshot(context.workingCopyId, context.contentRevision);
    const request = input({ kind: 'rename', entity: 'canvas', id: 'canvas-app', value: { name: 'Renamed' } });
    const filename = path.join(root, 'src/layout.css');
    const changed = `${await readFile(filename, 'utf8')}\n/* external edit */\n`;
    await writeFile(filename, changed);
    await expect(mutateTopology(workspace, request)).rejects.toMatchObject({ code: 'source_conflict' });
    expect(await readFile(filename, 'utf8')).toBe(changed);
    expect((await topology()).canvases.find((entry) => entry.value.id === 'canvas-app')?.value.name).toBe('Client app');
  });

  it('reports a stale expected revision as a conflict even when that revision has no snapshot', async () => {
    const request = input({ kind: 'rename', entity: 'canvas', id: 'canvas-app', value: { name: 'Stale' } });
    await writeFile(path.join(root, 'src/layout.css'), 'body { color: red; }');
    await expect(mutateTopology(workspace, request)).rejects.toMatchObject({ code: 'source_conflict', details: { currentRevision: expect.stringMatching(/^sha256:/) } });
    expect((await topology()).canvases.find((entry) => entry.value.id === 'canvas-app')?.value.name).toBe('Client app');
  });

  it('replays the original receipt for a retried create and rejects changed operation payloads', async () => {
    const request = input({ kind: 'create', entity: 'canvas', value: { name: 'Retry' } });
    const first = await mutateTopology(workspace, request);
    expect(await mutateTopology(workspace, request)).toEqual(first);
    expect((await topology()).canvases.filter((entry) => entry.value.name === 'Retry')).toHaveLength(1);
    await expect(mutateTopology(workspace, { ...request, value: { name: 'Different' } })).rejects.toMatchObject({ code: 'operation_conflict' });
  });
});
