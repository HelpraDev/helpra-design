import { expect, test, vi } from 'vitest';
import * as revisions from '../../src/project/revisions.js';
import { errorCode } from '../fixtures/external-account.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';

test('projects a saved revision consistently across source reads, graph, context and catalog', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const workingCopyId = fx.a.workingCopyId;
    const copy = { workingCopyId };
    const { contentRevision } = await fx.editor.workspace.revision(workingCopyId);
    await fx.editor.workspace.ensureSnapshot(workingCopyId, contentRevision);
    const first = await fx.success('design_query_graph', { ...copy, kind: 'artboard', limit: 1, contentRevision }, headers);
    const context = await fx.success('design_get_context', { ...copy, detail: 'topology', limit: 2, contentRevision }, headers);
    expect(first.nextCursor).toBeTruthy();
    expect(context.nextCursor).toBeTruthy();
    await fx.success('design_save_ui_state', { ...copy,
      camera: { x: 0, y: 0, zoom: 1 }, pageId: 'page-admin', selectedIds: ['artboard-admin-desktop'],
    }, headers);
    await fx.success('design_mutate_topology', { ...copy, operationId: 'hide-admin-canvas', expectedRevision: contentRevision,
      kind: 'delete', entity: 'canvas', id: 'canvas-admin' }, headers);
    for (const detail of ['summary', 'topology', 'files'] as const) {
      const data = await fx.success('design_get_context', { ...copy, detail }, headers);
      expect(JSON.stringify(data)).not.toMatch(/canvas-admin|src\/admin\.html|canvases\/admin\//);
    }
    const changes = { ...copy, detail: 'files', read: 'full', contentRevision, paths: ['src/admin.html'] };
    expect(errorCode(await fx.op('design_get_context', changes, headers))).toBe('missing_reference');
    const shared = await fx.success('design_get_context', { ...changes, paths: ['src/layout.css'] }, headers);
    expect(shared.chunk?.content).toBeTruthy();
    expect(errorCode(await fx.op('design_query_graph', { ...copy, kind: 'artboard', limit: 1, contentRevision, cursor: first.nextCursor }, headers)))
      .toBe('visibility_conflict');
    expect(errorCode(await fx.op('design_get_context', { ...copy, detail: 'topology', limit: 2, contentRevision, cursor: context.nextCursor }, headers)))
      .toBe('visibility_conflict');
    const blockedExport = await fx.op('design_export', { ...copy, scope: { kind: 'project' }, format: 'source' }, headers);
    expect(errorCode(blockedExport)).toBe('visibility_conflict');
    const scan = vi.spyOn(revisions, 'scanRevision');
    try {
      const catalog = await fx.success('design_list_projects', {}, headers);
      const card = catalog.projects.find(row => row.workingCopyId === workingCopyId);
      expect(card?.canvases?.map(row => row.id)).toEqual(['canvas-landing', 'canvas-app']);
      expect(card?.uiState?.selectedIds).toEqual([]);
      expect(card?.uiState?.pageId).toBeUndefined();
      await fx.success('design_list_design_systems', {}, headers);
      expect(scan).not.toHaveBeenCalled();
    } finally { scan.mockRestore(); }
    const canonical = await fx.editor.workspace.openCanonicalSnapshot(workingCopyId, contentRevision, { requireSaved: true });
    expect(canonical.members.has('src/admin.html')).toBe(true);
  } finally { await fx.close(); }
});
