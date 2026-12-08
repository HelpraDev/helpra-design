import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { artboardSchema, pageSchema } from '../../src/contracts/project.js';
import { trashListSchema } from '../../src/contracts/trash.js';
import { hashBytes } from '../../src/project/paths.js';
import * as paths from '../../src/project/paths.js';
import { errorCode, result } from '../fixtures/external-account.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';

const desktop = 'artboard-landing-desktop';
const mobile = 'artboard-landing-mobile';
const pageId = 'page-landing';
const pagePath = 'canvases/landing/pages/main/page.json';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+aXYAAAAASUVORK5CYII=';

test('scoped source pages stay bounded with hidden canvases and reject stale visibility cursors', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, rootPath } = fx.a;
    const file = 'src/landing.html', target = path.join(rootPath, file), size = 4 * 1024 * 1024 + 1;
    const html = await readFile(target, 'utf8');
    await writeFile(target, html + 'a'.repeat(size - Buffer.byteLength(html)));
    const workspace = fx.editor.workspace;
    const { contentRevision } = await workspace.revision(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, contentRevision);
    const hide = (id: string) => fx.success('design_mutate_topology', {
      workingCopyId, expectedRevision: contentRevision, kind: 'delete', entity: 'canvas', id, operationId: `hide-${id}`,
    }, headers);
    await hide('canvas-admin');
    const request = { workingCopyId, contentRevision, artboardId: desktop, detail: 'files' as const, read: 'chunk' as const, paths: [file] };
    const buffered = vi.spyOn(paths, 'readProjectBytes');
    try {
      const first = await fx.success('design_get_context', request, headers);
      expect(first.chunk).toMatchObject({ size, offset: 0 });
      if (!first.nextCursor || !first.chunk) throw new Error('Expected a bounded source page');
      const next = { ...request, cursor: first.nextCursor };
      const continued = await fx.success('design_get_context', next, headers);
      expect(continued.chunk).toMatchObject({ size, offset: first.chunk.nextOffset });
      expect(buffered.mock.calls.some(([, member]) => member.endsWith('/' + file))).toBe(false);
      expect(errorCode(await fx.op('design_get_context', { ...request, paths: ['src/admin.html'] }, headers))).toBe('missing_reference');
      await hide('canvas-app');
      expect(errorCode(await fx.op('design_get_context', next, headers))).toBe('visibility_conflict');
    } finally { buffered.mockRestore(); }
  } finally { await fx.close(); }
});

test.each(['admin', 'designer'] as const)('%s can delete and restore a canvas through external HTTP', async role => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session(role);
    const copy = { workingCopyId: fx.a.workingCopyId };
    const expectedRevision = fx.a.contentRevision;
    const remove = { ...copy, expectedRevision, operationId: 'delete-canvas', kind: 'delete', entity: 'canvas', id: 'canvas-admin' };
    const workingCopyRoute = `/api/working-copies/${copy.workingCopyId}`;
    const projectRoute = `/api/external/projects/${fx.a.projectKey}`;
    const prepare = await fx.raw(`${workingCopyRoute}/topology/batch`, headers, 'POST', {
      expectedRevision, operationId: 'prepare-two-visible-canvases', steps: [{ kind: 'delete', entity: 'canvas', id: 'canvas-app' }],
    });
    expect(prepare.status).toBe(200);
    const listCanvasTrash = () => fx.success('design_list_trash', { ...copy, entityKind: 'canvas' }, headers);
    const baseline = await listCanvasTrash();
    expect(baseline.items.map(item => item.entityId)).toEqual(['canvas-app']);
    const restricted = await Promise.all([fx.session('client'), fx.session('developer')]);
    for (const { headers: restrictedHeaders } of restricted) {
      const batch = { ...copy, expectedRevision, operationId: remove.operationId,
        steps: [{ kind: remove.kind, entity: remove.entity, id: remove.id }] };
      expect((await fx.op('design_mutate_topology', remove, restrictedHeaders)).status).toBe(403);
      expect((await fx.raw(`${workingCopyRoute}/topology/batch`, restrictedHeaders, 'POST', batch)).status).toBe(403);
    }
    expect(errorCode(await fx.op('design_mutate_topology', { ...remove, authorType: 'agent' }, headers))).toBe('invalid_input');
    expect(await fx.success('design_mutate_topology', remove, headers)).toMatchObject({ contentRevision: expectedRevision, changedPaths: [] });

    const remaining = await fx.op('design_mutate_topology', { ...remove, operationId: 'delete-last-canvas', id: 'canvas-landing' }, headers);
    expect(remaining.status).toBe(409);
    expect(errorCode(remaining)).toBe('visibility_conflict');
    const context = () => fx.success('design_get_context', { ...copy, detail: 'topology' }, headers);
    expect((await context()).topology?.canvases.map(({ value }) => value.id)).toEqual(['canvas-landing']);

    const trash = await listCanvasTrash();
    for (const route of [workingCopyRoute, projectRoute]) {
      expect(result(await fx.raw(`${route}/trash?entityKind=canvas`, headers), trashListSchema)).toEqual(trash);
    }
    const item = trash.items.find(item => item.entityId === remove.id);
    if (!item) throw new Error('Expected the deleted canvas in Trash');
    const restore = { expectedRevision, expectedVersion: item.version, expectedVisibilityVersion: trash.visibilityVersion,
      operationId: 'restore-canvas' };
    const workingCopyRestore = `${workingCopyRoute}/trash/${item.trashId}/restore`;
    const projectRestore = `${projectRoute}/trash/${item.trashId}/restore`;
    for (const { headers: restrictedHeaders } of restricted) {
      expect((await fx.raw(`${workingCopyRoute}/trash`, restrictedHeaders)).status).toBe(403);
      expect((await fx.raw(`${projectRoute}/trash`, restrictedHeaders)).status).toBe(403);
      expect((await fx.op('design_restore_entity', { ...copy, ...restore, trashId: item.trashId }, restrictedHeaders)).status).toBe(403);
      expect((await fx.raw(workingCopyRestore, restrictedHeaders, 'POST', restore)).status).toBe(403);
      expect((await fx.raw(projectRestore, restrictedHeaders, 'POST', restore)).status).toBe(403);
    }
    const route = role === 'admin' ? projectRestore : workingCopyRestore;
    expect(errorCode(await fx.raw(route, headers, 'POST', { ...restore, authorType: 'agent' }))).toBe('invalid_input');
    expect((await fx.raw(route, headers, 'POST', restore)).status).toBe(200);
    const restored = await context();
    expect(restored.contentRevision).toBe(expectedRevision);
    expect(restored.topology?.canvases.map(({ value }) => value.id)).toEqual(['canvas-landing', 'canvas-admin']);
    expect((await listCanvasTrash()).items).toEqual(baseline.items);
  } finally { await fx.close(); }
});

test('canvas deletion and Trash restoration cannot use identifiers from another working copy', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('admin');
    const alpha = { workingCopyId: fx.a.workingCopyId };
    const beta = { workingCopyId: fx.b.workingCopyId };
    const created = await fx.success('design_batch_topology', { ...alpha, expectedRevision: fx.a.contentRevision,
      operationId: 'create-private-canvas', steps: [{ kind: 'create', entity: 'canvas', value: { name: 'Alpha-only canvas' } }] }, headers);
    const canvasId = created.steps[0]?.[0]?.id;
    if (!canvasId) throw new Error('Expected the new canvas ID');
    await fx.success('design_mutate_topology', { ...alpha, expectedRevision: created.contentRevision,
      operationId: 'delete-alpha-canvas', kind: 'delete', entity: 'canvas', id: canvasId }, headers);
    const alphaTrash = await fx.success('design_list_trash', { ...alpha, entityKind: 'canvas' }, headers);
    const foreign = alphaTrash.items.find(item => item.entityId === canvasId);
    if (!foreign) throw new Error('Expected Alpha’s Trash entry');
    const betaTrash = () => fx.success('design_list_trash', { ...beta, entityKind: 'canvas' }, headers);
    const before = await betaTrash();

    const expectedRevision = fx.b.contentRevision;
    const foreignRestore = { expectedRevision, expectedVisibilityVersion: before.visibilityVersion,
      expectedVersion: foreign.version, operationId: 'restore-foreign-canvas' };
    for (const route of [`/api/working-copies/${beta.workingCopyId}`, `/api/external/projects/${fx.b.projectKey}`]) {
      const denied = await fx.raw(`${route}/trash/${foreign.trashId}/restore`, headers, 'POST', foreignRestore);
      expect(denied.status).toBe(404);
      expect(errorCode(denied)).toBe('missing_reference');
    }
    const direct = await fx.op('design_restore_entity', { ...beta, ...foreignRestore, trashId: foreign.trashId }, headers);
    expect(direct.status).toBe(404);
    expect(errorCode(direct)).toBe('missing_reference');
    for (const id of [canvasId, foreign.trashId]) {
      const denied = await fx.op('design_mutate_topology', { ...beta, expectedRevision,
        operationId: `delete-foreign-${id}`, kind: 'delete', entity: 'canvas', id }, headers);
      expect(denied.status).toBe(404);
      expect(errorCode(denied)).toBe('missing_reference');
    }
    expect(await betaTrash()).toEqual(before);
    expect(await fx.success('design_list_trash', { ...alpha, entityKind: 'canvas' }, headers)).toEqual(alphaTrash);
  } finally { await fx.close(); }
});

test('concurrent deletion of the two remaining canvases leaves one visible', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('admin');
    const { headers: designer } = await fx.session('designer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const remove = { ...copy, expectedRevision: fx.a.contentRevision, kind: 'delete', entity: 'canvas' };
    await fx.success('design_mutate_topology', { ...remove, operationId: 'prepare-delete-race', id: 'canvas-app' }, headers);
    const contenders = ['canvas-landing', 'canvas-admin'];
    const responses = await Promise.all(contenders.map((id, index) => fx.op('design_mutate_topology',
      { ...remove, operationId: `race-delete-${id}`, id }, index === 0 ? headers : designer)));
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    const loser = responses.find(response => response.status === 409);
    if (!loser) throw new Error('Expected a last-canvas conflict');
    expect(errorCode(loser)).toBe('visibility_conflict');
    const topology = await fx.success('design_get_context', { ...copy, detail: 'topology' }, headers);
    expect(topology.topology?.canvases.map(({ value }) => value.id)).toEqual([contenders[responses.indexOf(loser)]]);
  } finally { await fx.close(); }
});

test.each(['design_apply_changes', 'design_patch_files'] as const)('%s accepts the current visible page hash and keeps its trashed child', async action => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const expectedRevision = fx.a.contentRevision;
    const file = path.join(fx.a.rootPath, pagePath);
    const original = pageSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    await fx.success('design_delete_artboard', { ...copy, operationId: 'trash-page-child', expectedRevision, artboardId: desktop }, headers);
    const visiblePage = async (contentRevision: string) => {
      const result = await fx.success('design_get_context', { ...copy, detail: 'files', read: 'full', paths: [pagePath], contentRevision }, headers);
      if (!result.chunk) throw new Error('Page source is unavailable.');
      return result.chunk;
    };
    const visible = await visiblePage(expectedRevision);
    const page = pageSchema.parse(JSON.parse(visible.content));
    expect(page.artboardPaths).toEqual(original.artboardPaths.slice(1));
    const replacement = JSON.stringify({ ...page, name: 'Edited visible page' });
    const request = { ...copy, expectedRevision, operationId: 'edit-visible-page', changeScope: { kind: 'project' },
      ...(action === 'design_apply_changes' ? { changes: [{ path: pagePath, expectedHash: visible.hash, content: replacement }] }
        : { patches: [{ path: pagePath, expectedHash: visible.hash, hunks: [{ oldText: visible.content, newText: replacement }] }] }) };
    const saved = await fx.success(action, request, headers);
    expect(saved.contentRevision).not.toBe(expectedRevision);
    expect(pageSchema.parse(JSON.parse(await readFile(file, 'utf8')))).toMatchObject({ name: 'Edited visible page', artboardPaths: original.artboardPaths });
    expect(pageSchema.parse(JSON.parse((await visiblePage(saved.contentRevision)).content))).toMatchObject({
      name: 'Edited visible page', artboardPaths: original.artboardPaths.slice(1),
    });
    const trash = await fx.success('design_list_trash', copy, headers);
    expect(trash.items.map(row => row.entityId)).toEqual([desktop]);
    await fx.success('design_restore_artboard', { ...copy, operationId: 'restore-page-child', expectedRevision: saved.contentRevision,
      deletionOperationId: 'trash-page-child' }, headers);
    expect(await fx.success(action, request, headers)).toEqual(saved);
    expect((await fx.op(action, { ...request, operationId: 'stale-file-hash', expectedRevision: saved.contentRevision }, headers)).status).toBe(409);
    expect(pageSchema.parse(JSON.parse((await visiblePage(saved.contentRevision)).content)).artboardPaths).toEqual(original.artboardPaths);
  } finally { await fx.close(); }
});

test('replays a projected source deletion after the visible membership has changed', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const expectedRevision = fx.a.contentRevision;
    await fx.success('design_delete_artboard', { ...copy, operationId: 'trash-first', expectedRevision, artboardId: desktop }, headers);
    const { chunk } = await fx.success('design_get_context',
      { ...copy, detail: 'files', read: 'full', paths: [pagePath], contentRevision: expectedRevision }, headers);
    if (!chunk) throw new Error('Page source is unavailable.');
    const page = pageSchema.parse(JSON.parse(chunk.content));
    const remove = { ...copy, expectedRevision, operationId: 'remove-visible-child', changeScope: { kind: 'project' }, changes: [{
      path: pagePath, expectedHash: chunk.hash, content: JSON.stringify({ ...page, artboardPaths: [] }),
    }] };
    const deleted = await fx.success('design_apply_changes', remove, headers);
    expect(deleted.contentRevision).toBe(expectedRevision);
    const trash = await fx.success('design_list_trash', copy, headers);
    expect(trash.items.map(row => row.entityId)).toEqual([mobile, desktop]);
    expect(await fx.success('design_apply_changes', remove, headers)).toEqual(deleted);
    expect(await fx.success('design_list_trash', copy, headers)).toEqual(trash);
  } finally { await fx.close(); }
});

test('keeps independently deleted children in trash, restores comments, and invalidates old preview grants', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const developer = await fx.session('developer');
    const workingCopyId = fx.a.workingCopyId;
    const copy = { workingCopyId };
    const started = await fx.success('design_mutate_topology', { ...copy, operationId: 'add-page', expectedRevision: fx.a.contentRevision,
      kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Sibling page' } }, headers);
    const expectedRevision = started.contentRevision;
    const frame = await fx.success('design_render', { ...copy, artboardId: desktop }, headers);
    const attachment = await fx.success('design_upload_review_attachment', { ...copy, fileName: 'note.png', mimeType: 'image/png', base64: png }, headers);
    const thread = await fx.success('design_create_comment', { ...copy, body: 'Keep this discussion',
      target: { kind: 'node', projectId: fx.a.projectId, artboardId: desktop, nodeId: 'landing-cta' }, attachmentIds: [attachment.attachmentId],
      observed: { renderId: frame.renderId, contentRevision: frame.contentRevision, theme: frame.theme, scenario: frame.scenario,
        viewport: frame.viewport, scroll: { x: 0, y: 0 } } }, headers);
    if (!frame.previewUrl) throw new Error('Preview was unavailable.');
    const preview = new URL(frame.previewUrl).pathname;
    expect((await fx.raw(preview, {}, 'GET', undefined, true)).status).toBe(200);
    const artboardDelete = { ...copy, operationId: 'delete-desktop', expectedRevision, artboardId: desktop };
    expect((await fx.op('design_delete_artboard', artboardDelete, developer.headers)).status).toBe(403);
    const firstDelete = await fx.success('design_delete_artboard', artboardDelete, headers);
    expect(firstDelete).toMatchObject({ contentRevision: expectedRevision, changedPaths: [], artboardPatch: { artboardId: desktop, artboard: null } });
    expect(await fx.success('design_delete_artboard', artboardDelete, headers)).toEqual(firstDelete);
    expect((await fx.raw(preview, {}, 'GET', undefined, true)).status).toBe(404);
    expect((await fx.op('design_render', { ...copy, artboardId: desktop, contentRevision: expectedRevision }, developer.headers)).status).toBe(404);
    expect((await fx.op('design_get_comment_evidence', { ...copy, threadId: thread.id }, developer.headers)).status).toBe(404);
    const visible = await fx.success('design_list_artboard_approvals', { ...copy, pageId }, developer.headers);
    expect(visible.artboards.map(board => board.artboardId)).toEqual([mobile]);
    expect((await fx.success('design_list_comments', { ...copy, pageId, waitForOriginals: false }, developer.headers)).threads).toEqual([]);

    await fx.success('design_mutate_topology', { ...copy, operationId: 'delete-page', expectedRevision, kind: 'delete', entity: 'page', id: pageId }, headers);
    expect((await fx.op('design_list_trash', copy, developer.headers)).status).toBe(403);
    const trash = () => fx.success('design_list_trash', copy, headers);
    const removed = await trash();
    const page = removed.items.find(item => item.entityId === pageId);
    const board = removed.items.find(item => item.entityId === desktop);
    if (!page || !board) throw new Error('Expected a page and an independently deleted board.');
    expect(removed.items.find(item => item.entityId === mobile)?.cascadeId).toBe(page.cascadeId);
    expect(board.cascadeId).not.toBe(page.cascadeId);
    const restorePage = { ...copy, trashId: page.trashId, expectedVersion: page.version, expectedRevision,
      expectedVisibilityVersion: removed.visibilityVersion, operationId: 'restore-page' };
    expect((await fx.op('design_restore_entity', restorePage, developer.headers)).status).toBe(403);
    expect(errorCode(await fx.op('design_restore_entity', { ...restorePage, trashId: board.trashId, operationId: 'restore-child-early' }, headers)))
      .toBe('visibility_conflict');
    const restored = await fx.success('design_restore_entity', restorePage, headers);
    expect(restored.restored.map(item => item.entityId)).toEqual([pageId, mobile]);
    expect(await fx.success('design_restore_entity', restorePage, headers)).toEqual(restored);
    expect((await trash()).items.map(item => item.entityId)).toEqual([desktop]);
    const restoreBoard = await fx.success('design_restore_artboard', { ...copy, operationId: 'restore-desktop', expectedRevision,
      deletionOperationId: artboardDelete.operationId }, headers);
    expect(restoreBoard.artboardPatch).toMatchObject({ index: 0, artboard: { id: desktop } });
    const discussed = await fx.success('design_list_comments', { ...copy, threadId: thread.id, waitForOriginals: false }, headers);
    expect(discussed.threads[0]?.thread).toMatchObject({ id: thread.id, messages: [{ body: 'Keep this discussion',
      attachments: [{ id: attachment.id }] }] });

    await fx.success('design_mutate_topology', { ...copy, operationId: 'delete-canvas', expectedRevision, kind: 'delete', entity: 'canvas', id: 'canvas-admin' }, headers);
    const canvasTrash = await trash();
    const canvas = canvasTrash.items.find(item => item.entityId === 'canvas-admin');
    if (!canvas) throw new Error('Expected a canvas in trash.');
    expect(canvasTrash.items).toHaveLength(4);
    await fx.success('design_restore_entity', { ...copy, trashId: canvas.trashId, expectedVersion: canvas.version, expectedRevision,
      expectedVisibilityVersion: canvasTrash.visibilityVersion, operationId: 'restore-canvas' }, headers);
    expect((await trash()).items).toEqual([]);
    const topology = await fx.success('design_get_context', { ...copy, detail: 'topology' }, headers);
    expect(topology.topology?.artboards.filter(board => board.value.pageId === pageId).map(board => board.value.id)).toEqual([desktop, mobile]);
    expect((await fx.editor.workspace.revision(workingCopyId)).contentRevision).toBe(expectedRevision);
  } finally { await fx.close(); }
});

test('routes raw topology deltas, text patches, and snapshot restores through trash and rejects mixed writes', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const expectedRevision = fx.a.contentRevision;
    const bytes = await readFile(path.join(fx.a.rootPath, pagePath), 'utf8');
    const page = pageSchema.parse(JSON.parse(bytes));
    const patch = { path: pagePath, expectedHash: hashBytes(bytes),
      content: JSON.stringify({ ...page, artboardPaths: page.artboardPaths.slice(1) }) };
    const mixed = await fx.op('design_apply_changes', { ...copy, operationId: 'mixed', expectedRevision, changeScope: { kind: 'project' },
      changes: [patch, { path: 'src/unrelated.css', expectedHash: null, content: 'body {}' }] }, headers);
    expect(mixed.status).toBe(409);
    expect(errorCode(mixed)).toBe('split_source_and_lifecycle');
    expect(errorCode(await fx.op('design_batch_topology', { ...copy, operationId: 'mixed-batch', expectedRevision, steps: [
      { kind: 'delete', entity: 'artboard', id: desktop }, { kind: 'rename', entity: 'page', id: pageId, value: { name: 'new' } },
    ] }, headers))).toBe('split_source_and_lifecycle');
    const rawDelete = { ...copy, operationId: 'delete-raw', expectedRevision, changeScope: { kind: 'project' }, changes: [patch] };
    const applied = await fx.success('design_apply_changes', rawDelete, headers);
    expect(await fx.success('design_apply_changes', rawDelete, headers)).toEqual(applied);
    expect(applied.contentRevision).toBe(expectedRevision);
    expect(await readFile(path.join(fx.a.rootPath, pagePath), 'utf8')).toBe(bytes);
    const archived = await fx.success('design_list_trash', copy, headers);
    const removed = archived.items[0];
    if (!removed) throw new Error('Expected raw removal in the trash.');
    await fx.success('design_restore_entity', { ...copy, operationId: 'restore-raw', trashId: removed.trashId, expectedVersion: removed.version,
      expectedVisibilityVersion: archived.visibilityVersion, expectedRevision }, headers);
    const patched = await fx.success('design_patch_files', { ...copy, operationId: 'delete-patch', expectedRevision,
      changeScope: { kind: 'project' }, patches: [{ path: pagePath, hunks: [{ oldText: bytes, newText: patch.content }] }] }, headers);
    expect(patched.contentRevision).toBe(expectedRevision);
    const afterPatch = await fx.success('design_list_trash', copy, headers);
    expect(afterPatch.items.map(item => item.entityId)).toEqual([desktop]);
    const source = await fx.success('design_create_artboard', { ...copy, expectedRevision, pageId, operationId: 'extra-board' }, headers);
    const restore = await fx.success('design_restore_snapshot', { ...copy, operationId: 'rewind-visible', snapshotRevision: expectedRevision,
      expectedRevision: source.contentRevision }, headers);
    expect(restore.contentRevision).toBe(source.contentRevision);
    expect((await fx.success('design_list_trash', copy, headers)).items.map(item => item.entityId)).toEqual([source.artboardId, desktop]);
    if (!source.artboardPatch) throw new Error('Expected a saved descriptor.');
    expect(artboardSchema.parse(JSON.parse(await readFile(path.join(fx.a.rootPath, source.artboardPatch.path), 'utf8'))).id).toBe(source.artboardId);
  } finally { await fx.close(); }
});
