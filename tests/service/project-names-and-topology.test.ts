import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { canvasSchema, manifestSchema } from '../../src/contracts/project.js';
import { createSkeleton } from '../../src/project/demo.js';
import { getTopology } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { createService } from '../../src/service/index.js';
import { LocalRegistry } from '../../src/project/registry.js';
import * as sourceView from '../../src/project/source-view.js';

const human = { kind: 'human' as const, trustedLocal: true };

test('rename responses respect the descriptor commit even when secondary writes fail', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-rename-failure-'));
  const projectRoot = path.join(directory, 'project');
  const service = await createService({ stateDir: path.join(directory, 'state') });
  const cacheWrite = vi.spyOn(LocalRegistry.prototype, 'updateName').mockRejectedValueOnce(new Error('registry unavailable'));
  const viewWrite = vi.spyOn(sourceView, 'publishSourceView');
  try {
    const { workspace, operations } = service;
    const { workingCopyId, contentRevision } = await workspace.openProject({ rootPath: projectRoot, create: true, name: 'Before' });
    const { canvases: [canvas] } = await getTopology(workspace, workingCopyId);
    if (!canvas) throw new Error('Expected a seeded canvas');
    const update = await operations.execute('design_update_project', {
      workingCopyId, expectedRevision: contentRevision, name: 'Committed name',
    }, human);
    if (!update.ok) throw new Error(update.error.message);
    expect(cacheWrite).toHaveBeenCalledWith(workingCopyId, 'Committed name');
    expect(update.data.diagnostics).toContainEqual(expect.objectContaining({ code: 'project_name_cache_update_failed' }));
    expect(await workspace.readManifest(workingCopyId)).toMatchObject({ name: 'Committed name' });
    expect((await workspace.revision(workingCopyId)).contentRevision).toBe(update.data.contentRevision);

    viewWrite.mockRejectedValueOnce(new Error('source view unavailable'));
    const rejectedProjectRename = await operations.execute('design_update_project', {
      workingCopyId, expectedRevision: update.data.contentRevision, name: 'Must roll back',
    }, human);
    expect(rejectedProjectRename).toMatchObject({ ok: false });
    expect(await workspace.readManifest(workingCopyId)).toMatchObject({ name: 'Committed name' });

    viewWrite.mockRejectedValueOnce(new Error('source view unavailable'));
    const input = { workingCopyId, expectedRevision: update.data.contentRevision, canvasId: canvas.value.id, name: 'Renamed canvas' };
    expect(await operations.execute('design_rename_canvas', input, human)).toMatchObject({ ok: false });
    expect((await workspace.revision(workingCopyId)).contentRevision).toBe(update.data.contentRevision);
    expect((await getTopology(workspace, workingCopyId)).canvases[0]?.value.name).toBe(canvas.value.name);
    expect(await operations.execute('design_rename_canvas', input, human)).toMatchObject({ ok: true, data: { name: 'Renamed canvas' } });
  } finally {
    viewWrite.mockRestore();
    cacheWrite.mockRestore();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('folder creation persists the supplied name, seeds one editable page and protects the last canvas and page', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-named-project-'));
  const stateDir = path.join(directory, 'state');
  const projectRoot = path.join(directory, 'project');
  const service = await createService({ stateDir });
  try {
    const { workspace, operations } = service;
    const opened = await operations.execute('design_open_project', { rootPath: projectRoot, create: true, name: '  Test  ' }, human);
    if (!opened.ok) throw new Error(opened.error.message);
    const { workingCopyId, contentRevision } = opened.data;
    const filename = path.join(projectRoot, 'design.manifest.json');
    const original = await readFile(filename, 'utf8');
    const manifest = manifestSchema.parse(JSON.parse(original));
    expect(manifest.name).toBe('Test');
    expect(manifest.canvases).toHaveLength(1);
    const registry = z.object({ entries: z.array(z.object({ workingCopyId: z.string(), name: z.string() })) })
      .parse(JSON.parse(await readFile(path.join(stateDir, 'registry.json'), 'utf8')));
    expect(registry.entries).toEqual([{ workingCopyId, name: 'Test' }]);
    const catalog = await operations.execute('design_list_projects', {}, human);
    expect(catalog).toMatchObject({ ok: true, data: { projects: [{ workingCopyId, name: 'Test', canvases: [{ name: 'Canvas 1', pageCount: 1 }] }] } });
    const { canvases, pages } = await getTopology(workspace, workingCopyId);
    expect(canvases).toHaveLength(1);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.value).toMatchObject({ name: 'Page 1', canvasId: canvases[0]?.value.id, artboardPaths: [] });
    for (const [entity, id] of [['canvas', canvases[0]?.value.id], ['page', pages[0]?.value.id]]) {
      const result = await operations.execute('design_mutate_topology', {
        workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(), kind: 'delete', entity, id,
      }, human);
      expect(result).toMatchObject({ ok: false, error: { code: 'invalid_input', message: expect.stringContaining('last') } });
    }
    await expect(workspace.applyFiles({
      workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(), changeScope: { kind: 'project' },
      changes: [{ path: 'design.manifest.json', expectedHash: hashBytes(original), content: JSON.stringify({ ...manifest, canvases: [] }) }],
    })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(await readFile(filename, 'utf8')).toBe(original);
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('opening a legacy empty project seeds its canvas and page exactly once', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-legacy-topology-'));
  const projectRoot = path.join(directory, 'project');
  await createSkeleton(projectRoot, 'Legacy project');
  const service = await createService({ stateDir: path.join(directory, 'state') });
  try {
    const first = await service.workspace.openProject({ rootPath: projectRoot });
    const second = await service.workspace.openProject({ rootPath: projectRoot });
    expect(second.contentRevision).toBe(first.contentRevision);
    const { canvases, pages } = await getTopology(service.workspace, first.workingCopyId);
    expect(canvases.map(({ value }) => value.name)).toEqual(['Canvas 1']);
    expect(pages.map(({ value }) => value.name)).toEqual(['Page 1']);
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('canvas rename only changes the canvas descriptor and preserves revision history', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-canvas-name-'));
  const projectRoot = path.join(directory, 'project');
  const service = await createService({ stateDir: path.join(directory, 'state') });
  try {
    const { workspace, operations } = service;
    const { workingCopyId, contentRevision } = await workspace.openProject({ rootPath: projectRoot, create: true });
    const { canvases: [canvas] } = await getTopology(workspace, workingCopyId);
    if (!canvas) throw new Error('Expected a seeded canvas');
    const guard = vi.fn(() => { throw new Error('Full project mutation guard called'); });
    workspace.setMutationGuard(guard);
    const fullWrite = vi.spyOn(workspace, 'applyFiles');
    const events = vi.fn();
    workspace.onChange(events);
    const input = { workingCopyId, expectedRevision: contentRevision, canvasId: canvas.value.id, name: ' Renamed canvas ' };
    const result = await operations.execute('design_rename_canvas', input, human);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.data).toEqual({ canvasId: canvas.value.id, name: 'Renamed canvas',
      previousRevision: contentRevision, contentRevision: expect.stringMatching(/^sha256:/) });
    expect(result.data.contentRevision).not.toBe(contentRevision);
    const output = canvasSchema.parse(JSON.parse(await readFile(path.join(projectRoot, canvas.path), 'utf8')));
    expect(output).toEqual({ ...canvas.value, name: 'Renamed canvas' });
    expect((await workspace.getProject(workingCopyId)).contentRevision).toBe(result.data.contentRevision);
    expect(await workspace.readFile(workingCopyId, canvas.path, contentRevision)).toMatchObject({ content: expect.stringContaining('Canvas 1') });
    expect(await workspace.readFile(workingCopyId, canvas.path, result.data.contentRevision)).toMatchObject({ content: expect.stringContaining('Renamed canvas') });
    expect(await operations.execute('design_rename_canvas', { ...input, name: 'Stale rename' }, human))
      .toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    expect(guard).not.toHaveBeenCalled();
    expect(fullWrite).not.toHaveBeenCalled();
    expect(events.mock.calls).toEqual([[expect.objectContaining({
      type: 'project-changed', changedPaths: [canvas.path], canvasNameEdit: result.data,
    })]]);
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});
