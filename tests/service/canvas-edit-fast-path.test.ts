import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { artboardTopologyPatchSchema } from '../../src/contracts/artboard-topology.js';
import { DesignError } from '../../src/contracts/common.js';
import { artboardSchema, canvasSchema, manifestSchema, pageSchema, type WorkspaceEvent } from '../../src/contracts/project.js';
import * as projectPaths from '../../src/project/paths.js';
import { hashBytes } from '../../src/project/paths.js';
import { createDemoProject } from '../../src/project/demo.js';
import { createService } from '../../src/service/index.js';

const human = { kind: 'human' as const, trustedLocal: true };
const pagePath = 'canvases/landing/pages/main/page.json';

async function setup() {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-incremental-edits-'));
  const root = path.join(directory, 'project');
  await createDemoProject(root);
  const stateDir = path.join(directory, 'state');
  const service = await createService({ stateDir });
  const opened = await service.workspace.openProject({ rootPath: root });
  return { directory, root, stateDir, service, workingCopyId: opened.workingCopyId, revision: opened.contentRevision };
}

test('empty artboards use only a scoped topology edit and deletion restores an exact saved descriptor', async () => {
  const { directory, root, service, workingCopyId, revision } = await setup();
  const events: WorkspaceEvent[] = [];
  service.workspace.onChange(event => events.push(event));
  const fullWrite = vi.spyOn(service.workspace, 'applyFiles');
  const page = pageSchema.parse(JSON.parse(await readFile(path.join(root, pagePath), 'utf8')));
  const originalPath = page.artboardPaths[0];
  if (!originalPath) throw new Error('Missing demo board');
  const original = await readFile(path.join(root, originalPath));
  const board = artboardSchema.parse(JSON.parse(original.toString('utf8')));
  const source = await readFile(path.join(root, board.entrypoint.path));
  try {
    await service.workspace.ensureSnapshot(workingCopyId, revision);
    const input = { workingCopyId, expectedRevision: revision, operationId: randomUUID(),
      pageId: page.id, mode: 'empty_sketch', name: 'Fast sketch',
      placement: { mode: 'exact', x: 817, y: -254 }, viewport: { width: 500, height: 300 },
      background: { kind: 'solid', color: '#be795c' } };
    const created = await service.operations.execute('design_create_artboard', input, human);
    if (!created.ok) throw new Error(created.error.message);
    const result = z.object({ contentRevision: z.string(), artboardPatch: artboardTopologyPatchSchema }).parse(created.data);
    expect(result.artboardPatch.artboard).toMatchObject({
      position: { x: 817, y: -254 }, viewport: { width: 500, height: 300 }, background: { color: '#be795c' },
    });
    expect(await service.operations.execute('design_create_artboard', input, human)).toEqual(created);
    const deletion = { workingCopyId, expectedRevision: result.contentRevision, operationId: randomUUID(), artboardId: board.id };
    const deleted = await service.operations.execute('design_delete_artboard', deletion, human);
    if (!deleted.ok) throw new Error(deleted.error.message);
    await expect(readFile(path.join(root, originalPath))).rejects.toHaveProperty('code', 'ENOENT');
    const restored = await service.operations.execute('design_restore_artboard', {
      workingCopyId, expectedRevision: deleted.data.contentRevision, operationId: randomUUID(),
      deletionOperationId: deletion.operationId,
    }, human);
    if (!restored.ok) throw new Error(restored.error.message);
    expect(restored.data.artboardPatch?.artboard).toEqual(board);
    expect(await readFile(path.join(root, originalPath))).toEqual(original);
    expect(await readFile(path.join(root, board.entrypoint.path))).toEqual(source);
    expect(pageSchema.parse(JSON.parse(await readFile(path.join(root, pagePath), 'utf8'))).artboardPaths[0]).toBe(originalPath);
    expect(fullWrite).not.toHaveBeenCalled();
    expect(events.filter(event => event.type === 'project-changed')).toHaveLength(3);
    expect(events.some(event => event.type === 'preview-invalidated')).toBe(false);
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('renaming from a cold Home session never validates shared-component overrides and detects stale form edits', async () => {
  const { directory, root, service, stateDir, workingCopyId } = await setup();
  await service.close();
  const restarted = await createService({ stateDir });
  try {
    const guard = vi.fn(() => { throw new DesignError('invalid_input', 'Local shared-component overrides require a named variant or specialization'); });
    restarted.workspace.setMutationGuard(guard);
    const revision = vi.spyOn(restarted.workspace, 'revision');
    const old = await restarted.workspace.readManifest(workingCopyId);
    // A broken unrelated descriptor would also make a full topology load fail.
    await writeFile(path.join(root, pagePath), '{');
    const form = { workingCopyId, expectedMetadata: { name: old.name, description: old.description ?? null },
      name: 'Example Catalog', description: 'Обновлённое описание' };
    const save = await restarted.operations.execute('design_edit_project_metadata', form, human);
    expect(save).toEqual({ ok: true, data: { name: form.name, description: form.description } });
    const stale = await restarted.operations.execute('design_edit_project_metadata', { ...form, name: 'Stale' }, human);
    expect(stale).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    expect(await restarted.workspace.readManifest(workingCopyId)).toEqual({ ...old, name: form.name, description: form.description });
    expect(guard).not.toHaveBeenCalled();
    expect(revision).not.toHaveBeenCalled();
  } finally {
    await restarted.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('canvas and metadata CAS see external edits even with a cached topology', async () => {
  const { directory, root, service, workingCopyId, revision } = await setup();
  try {
    const first = await service.workspace.getProjectRevision(workingCopyId);
    expect(first.revision.contentRevision).toBe(revision);
    const source = path.join(root, 'src/landing.html');
    await writeFile(source, (await readFile(source, 'utf8')) + '<!-- external change -->');
    const edit = await service.operations.execute('design_create_artboard', {
      workingCopyId, expectedRevision: revision, operationId: randomUUID(), pageId: 'page-landing',
    }, human);
    const metadata = await service.operations.execute('design_update_project', {
      workingCopyId, expectedRevision: revision, name: 'Stale metadata',
    }, human);
    const current = await service.workspace.revision(workingCopyId);
    expect(current.contentRevision).not.toBe(revision);
    for (const result of [edit, metadata]) expect(result).toMatchObject({ ok: false, error: {
      code: 'source_conflict', details: { currentRevision: current.contentRevision },
    } });
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test('standalone deletion re-scans disk and Undo restores the detached entrypoint', async () => {
  const { directory, root, service, workingCopyId } = await setup();
  try {
    const savedPage = pageSchema.parse(JSON.parse(await readFile(path.join(root, pagePath), 'utf8')));
    const relative = savedPage.artboardPaths[0];
    if (!relative) throw new Error('Missing fixture descriptor');
    const filename = path.join(root, relative);
    const value = artboardSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
    const standalone = 'standalone.html';
    const stylesheet = 'standalone.css';
    await writeFile(path.join(root, standalone), '<!doctype html><link rel="stylesheet" href="./standalone.css"><h1>Standalone</h1>');
    await writeFile(path.join(root, stylesheet), 'h1 {color: red}');
    await writeFile(filename, JSON.stringify({ ...value, entrypoint: { kind: 'html', path: standalone } }));
    const before = await service.workspace.revision(workingCopyId);
    const operationId = randomUUID();
    const deleted = await service.operations.execute('design_delete_artboard', { workingCopyId,
      operationId, expectedRevision: before.contentRevision, artboardId: value.id }, human);
    if (!deleted.ok) throw new Error(JSON.stringify(deleted.error));
    const detached = await service.workspace.revision(workingCopyId);
    expect(detached.contentRevision).toBe(deleted.data.contentRevision);
    expect(detached.files.map(file => file.path)).not.toContain(standalone);
    expect(detached.files.map(file => file.path)).not.toContain(stylesheet);
    const restored = await service.operations.execute('design_restore_artboard', { workingCopyId,
      operationId: randomUUID(), expectedRevision: detached.contentRevision, deletionOperationId: operationId }, human);
    if (!restored.ok) throw new Error(JSON.stringify(restored.error));
    expect(restored.data.artboardPatch?.artboard?.entrypoint.path).toBe(standalone);
    const current = await service.workspace.revision(workingCopyId);
    expect(restored.data.contentRevision).toBe(current.contentRevision);
    expect(current.files.map(file => file.path)).toEqual(expect.arrayContaining([standalone, stylesheet]));
    expect(await readFile(path.join(root, standalone), 'utf8')).toContain('Standalone');
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test.each(['addition', 'deletion'] as const)('rejects a source inventory %s after the CAS read', async change => {
  const { directory, root, service, workingCopyId } = await setup();
  const relative = 'src/external.css';
  const external = path.join(root, relative);
  if (change === 'deletion') await writeFile(external, 'b { color: red }');
  const revision = await service.workspace.revision(workingCopyId);
  await service.workspace.ensureSnapshot(workingCopyId, revision.contentRevision);
  const page = await readFile(path.join(root, pagePath));
  const write = projectPaths.atomicProjectWrite;
  const spy = vi.spyOn(projectPaths, 'atomicProjectWrite').mockImplementation(async (target, file, bytes, internal) => {
    await write(target, file, bytes, internal);
    const inject = change === 'addition' ? file === pagePath : /^\.system\/history\/pending-[^/]+\/manifest\.json$/.test(file);
    if (target === root && inject) {
      spy.mockRestore();
      if (change === 'addition') await writeFile(external, 'b { color: red }');
      else await rm(external);
    }
  });
  try {
    const input = { workingCopyId, expectedRevision: revision.contentRevision, operationId: randomUUID(), pageId: 'page-landing' };
    const result = await service.operations.execute('design_create_artboard', input, human);
    expect(result).toMatchObject({ ok: false, error: { code: 'source_conflict', details: { path: relative } } });
    expect(await readFile(path.join(root, pagePath))).toEqual(page);
    const current = await service.workspace.revision(workingCopyId);
    expect(current.files.some(file => file.path === relative)).toBe(change === 'addition');
    expect(await service.operations.execute('design_create_artboard', { ...input, expectedRevision: current.contentRevision }, human)).toMatchObject({ ok: true });
  } finally { spy.mockRestore(); await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test('rejects generated IDs colliding across the topology and replays creation that adds a source root', async () => {
  const { directory, root, service, workingCopyId } = await setup();
  try {
    const operationId = randomUUID();
    const colliding = 'artboard-' + hashBytes(JSON.stringify([workingCopyId, operationId, 'artboard', 'created'])).slice(7, 39);
    const manifestPath = path.join(root, 'design.manifest.json');
    const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
    const canvasPath = path.join(root, 'canvases/landing/canvas.json');
    const canvas = canvasSchema.parse(JSON.parse(await readFile(canvasPath, 'utf8')));
    const pageFile = path.join(root, pagePath);
    const originalPage = pageSchema.parse(JSON.parse(await readFile(pageFile, 'utf8')));
    await writeFile(canvasPath, JSON.stringify({ ...canvas, id: colliding }));
    await writeFile(pageFile, JSON.stringify({ ...originalPage, canvasId: colliding }));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, sourceRoots: manifest.sourceRoots.filter(root => root !== 'src') }));
    const before = await service.workspace.revision(workingCopyId);
    const create = { workingCopyId, expectedRevision: before.contentRevision, operationId, pageId: originalPage.id };
    expect(await service.operations.execute('design_create_artboard', create, human)).toMatchObject({
      ok: false, error: { code: 'duplicate_id' },
    });
    const input = { ...create, operationId: randomUUID() };
    const created = await service.operations.execute('design_create_artboard', input, human);
    expect(created).toMatchObject({ ok: true, data: { changedPaths: expect.arrayContaining(['design.manifest.json']) } });
    expect(await service.operations.execute('design_create_artboard', input, human)).toEqual(created);
    const latest = await service.workspace.revision(workingCopyId);
    if (created.ok) expect(created.data.contentRevision).toBe(latest.contentRevision);
    const legacy = { ...create, expectedRevision: latest.contentRevision, operationId: randomUUID() };
    const oldReceipt = await service.operations.execute('design_create_artboard', legacy, { kind: 'agent', trustedLocal: false });
    expect(oldReceipt.ok, oldReceipt.ok ? undefined : JSON.stringify(oldReceipt.error)).toBe(true);
    expect(await service.operations.execute('design_create_artboard', legacy, human)).toEqual(oldReceipt);
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});
