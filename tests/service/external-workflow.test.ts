import { expect, test } from 'vitest';
import sharp from 'sharp';
import { approvalCommentResultSchema } from '../../src/contracts/approval-comment.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { errorCode, result } from '../fixtures/external-account.js';
import { useConstructorArtboard } from '../fixtures/prototype-artboard.js';
import { renameApprovalNeighbor } from '../fixtures/approval-source-edit.js';

const artboardIds = ['artboard-landing-desktop', 'artboard-landing-mobile'];

test.each(['legacy', 'workflow'] as const)('recovers %s receipts and proves supersession after a concurrent source edit', async kind => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('admin');
    const { headers: collaborator } = await fx.session('admin');
    const { workingCopyId } = fx.a;
    const [artboardId] = artboardIds;
    const ref = { workingCopyId };
    const read = () => fx.success('design_get_artboard_workflow', ref, headers);
    const initial = await read();
    const approval = (view: typeof initial, operationId: string, note: string) => ({
      ...ref, operationId, note, expectedRevision: view.contentRevision, expectedReviewRevision: view.reviewRevision,
      expectedArtboardApprovalVersion: view.items.find(item => item.artboardId === artboardId)?.approvalVersion,
    });
    const format = <T extends ReturnType<typeof approval>>(input: T) => kind === 'legacy'
      ? { approvalOperation: { ...input, artboardId, status: 'needs_rework' as const } }
      : { workflowOperation: { ...input, artboardIds: [artboardId], statusId: 'needs_rework', expectedWorkflowVersion: initial.workflowVersion } };
    const send = (input: ReturnType<typeof format>) => 'approvalOperation' in input
      ? fx.success('design_set_artboard_approval', input.approvalOperation, headers)
      : fx.success('design_set_artboard_workflow', input.workflowOperation, headers);
    const post = (input: ReturnType<typeof format>) => 'approvalOperation' in input
      ? fx.op('design_set_artboard_approval', input.approvalOperation, headers)
      : fx.op('design_set_artboard_workflow', input.workflowOperation, headers);
    const operation = format(approval(initial, 'lost-saved-reply', 'Approval from the original source'));
    const saved = await send(operation);
    const source = await fx.success('design_mutate_topology', renameApprovalNeighbor(workingCopyId, initial.contentRevision, 'Updated cloud source'), collaborator);
    expect(source.contentRevision).not.toBe(initial.contentRevision);
    const replayed = await send(operation);
    expect(replayed).toEqual(saved);
    const materialization = await fx.raw(`/api/working-copies/${workingCopyId}/artboards/${artboardId}/approval-comment`, headers, 'POST',
      { ...operation, expectedReviewRevision: replayed.reviewRevision });
    const discussion = result(materialization, approvalCommentResultSchema);
    const discussions = await fx.success('design_list_comments', { ...ref, threadId: discussion.threadId, waitForOriginals: false }, headers);
    expect(discussions.threads[0]?.thread).toMatchObject({
      observed: { contentRevision: initial.contentRevision }, messages: [{ body: 'Approval from the original source', id: discussion.messageId }],
    });
    const beforeNewer = await read();
    const neverSaved = { ...approval(beforeNewer, 'never-saved', 'Interrupted approval'), expectedRevision: initial.contentRevision };
    const onlySource = await post(format(neverSaved));
    expect(errorCode(onlySource)).toBe('source_conflict');
    await fx.success('design_set_artboard_workflow', { ...approval(beforeNewer, 'newer-note', 'Newer cloud note'),
      artboardIds: [artboardId], statusId: 'needs_rework', expectedWorkflowVersion: beforeNewer.workflowVersion }, collaborator);
    const conflict = await post(format(neverSaved));
    expect(conflict.status).toBe(409);
    expect(JSON.parse(conflict.body)).toMatchObject({ error: {
      code: 'review_conflict', details: { supersededApprovalOperationId: neverSaved.operationId },
    } });
  } finally { await fx.close(); }
});

test('applies the artboard approval version to both external write APIs', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('admin');
    const { headers: otherEditor } = await fx.session('admin');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const [artboardId] = artboardIds;
    const load = () => fx.success('design_list_artboard_approvals', copy, headers);
    const initial = await load();
    const savedVersion = initial.artboards.find(item => item.artboardId === artboardId)?.approvalVersion;
    expect(savedVersion).toEqual(expect.any(String));
    async function upload(width: number) {
      const file = await sharp({ create: { width, height: 2, channels: 3, background: '#93654a' } }).png().toBuffer();
      return fx.success('design_upload_review_attachment', { ...copy, fileName: 'layout-' + width + '.png',
        mimeType: 'image/png', base64: file.toString('base64') }, headers);
    }
    const retained = await upload(2);
    const unrelated = await upload(3);
    await fx.success('design_set_artboard_approval', { ...copy, artboardId,
      operationId: 'parallel-approval', status: 'needs_rework', note: 'New server note',
      expectedRevision: initial.contentRevision, expectedReviewRevision: initial.reviewRevision, attachmentIds: [retained.id] }, headers);
    const latest = await load();
    expect(latest.artboards.find(item => item.artboardId === artboardId)?.approvalVersion).not.toBe(savedVersion);
    const base = { ...copy, expectedRevision: latest.contentRevision, expectedReviewRevision: latest.reviewRevision,
      expectedArtboardApprovalVersion: savedVersion, note: 'Stale edit', attachmentIds: [retained.id] };
    const legacy = await fx.op('design_set_artboard_approval',
      { ...base, operationId: 'stale-legacy', artboardId, status: 'needs_rework' }, otherEditor);
    const { workflowVersion } = await fx.success('design_get_artboard_workflow', copy, headers);
    const workflow = await fx.op('design_set_artboard_workflow',
      { ...base, operationId: 'stale-workflow', artboardIds: [artboardId], statusId: 'needs_rework', expectedWorkflowVersion: workflowVersion }, otherEditor);
    expect(legacy.status).toBe(409);
    expect(workflow.status).toBe(409);
    expect(JSON.parse(legacy.body)).toMatchObject({ error: {
      code: 'review_conflict', details: { supersededApprovalOperationId: 'stale-legacy' },
    } });
    expect(JSON.parse(workflow.body)).toMatchObject({ error: {
      code: 'review_conflict', details: { supersededApprovalOperationId: 'stale-workflow' },
    } });
    const withoutPhotos = await fx.op('design_set_artboard_workflow', { ...base, attachmentIds: [],
      operationId: 'stale-no-photos', artboardIds: [artboardId], statusId: 'needs_rework', expectedWorkflowVersion: workflowVersion }, otherEditor);
    expect(withoutPhotos.status).toBe(409);
    expect(JSON.parse(withoutPhotos.body)).toHaveProperty('error.details.supersededApprovalOperationId', 'stale-no-photos');
    expect((await load()).artboards.find(item => item.artboardId === artboardId)?.comment).toBe('New server note');
    const updated = { ...base, operationId: 'current-edit', artboardId, status: 'needs_rework', note: 'Updated server note',
      expectedArtboardApprovalVersion: latest.artboards.find(item => item.artboardId === artboardId)?.approvalVersion };
    const denied = await fx.op('design_set_artboard_approval', { ...updated, attachmentIds: [unrelated.id] }, otherEditor);
    expect(denied.status).toBe(404);
    const saved = await fx.success('design_set_artboard_approval', updated, otherEditor);
    expect(saved.updated[0]?.approval).toMatchObject({ note: 'Updated server note', attachmentIds: [retained.id] });
    const newer = await load();
    await fx.success('design_set_artboard_approval', { ...updated, operationId: 'newer-edit', note: 'Another revision',
      expectedReviewRevision: newer.reviewRevision,
      expectedArtboardApprovalVersion: newer.artboards.find(item => item.artboardId === artboardId)?.approvalVersion }, otherEditor);
    expect((await fx.success('design_set_artboard_approval', updated, otherEditor)).reviewRevision).toBe(saved.reviewRevision);
  } finally { await fx.close(); }
});

test('uses the same constructor artboard version in cloud approvals and workflow', async () => {
  const fx = await externalEditorFixture({ prepareProject: useConstructorArtboard });
  try {
    const { headers } = await fx.session('admin');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const read = async () => {
      const list = await fx.success('design_list_artboard_approvals', copy, headers);
      const workflow = await fx.success('design_get_artboard_workflow', copy, headers);
      const version = list.artboards.find(item => item.artboardId === 'constructor')?.approvalVersion;
      expect(version).toEqual(expect.any(String));
      expect(workflow.items.find(item => item.artboardId === 'constructor')?.approvalVersion).toBe(version);
      return { version, list, workflow };
    };
    const before = await read();
    await fx.success('design_set_artboard_approval', { ...copy, artboardId: 'artboard-landing-mobile', operationId: 'neighbor-write',
      status: 'pending_approval', expectedRevision: before.list.contentRevision, expectedReviewRevision: before.list.reviewRevision }, headers);
    const after = await read();
    expect(after.version).toBe(before.version);
    const saved = await fx.success('design_set_artboard_approval', { ...copy, artboardId: 'constructor', operationId: 'constructor',
      status: 'needs_rework', note: 'First edit', expectedRevision: after.list.contentRevision, expectedReviewRevision: after.list.reviewRevision,
      expectedArtboardApprovalVersion: before.version }, headers);
    expect(saved.updated[0]?.artboardId).toBe('constructor');
    const latest = await read();
    const next = await fx.success('design_set_artboard_workflow', { ...copy, artboardIds: ['constructor'], operationId: 'toString',
      statusId: 'needs_rework', note: 'Second edit', expectedRevision: latest.list.contentRevision, expectedReviewRevision: latest.list.reviewRevision,
      expectedArtboardApprovalVersion: latest.version, expectedWorkflowVersion: latest.workflow.workflowVersion }, headers);
    expect(next.items[0]?.approval?.note).toBe('Second edit');
    expect((await read()).version).not.toBe(latest.version);
  } finally { await fx.close(); }
});

test('requires the approval permission for changes to the category of an assigned status', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers: admin } = await fx.session('admin');
    const { headers: editor } = await fx.session('developer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    expect(await fx.store.access({ action: 'saveRole', roleId: 'canvas-editor', name: 'Canvas editor',
      permissions: ['canvas.edit'], version: null, now: Date.now() })).toBe(true);
    expect(await fx.store.access({ action: 'setMembership', projectKey: fx.a.projectKey, userId: fx.memberIds.developer,
      expectedVersion: 1, overrideRole: 'canvas-editor', actorId: fx.memberIds.admin })).toMatchObject({ version: 2 });
    const first = await fx.success('design_get_artboard_workflow', copy, admin);
    const created = await fx.success('design_manage_workflow_statuses', { ...copy, action: 'create',
      operationId: 'create-review-status', expectedWorkflowVersion: first.workflowVersion,
      category: 'pending_approval', color: 'amber', name: 'Needs a decision' }, editor);
    const custom = created.statuses.find(row => row.name === 'Needs a decision');
    if (!custom) throw new Error('Expected a custom status.');
    const assignment = { ...copy, operationId: 'assign-review-status', artboardIds, statusId: custom.statusId,
      expectedRevision: first.contentRevision, expectedReviewRevision: first.reviewRevision, expectedWorkflowVersion: created.workflowVersion };
    const assigned = await fx.success('design_set_artboard_workflow', assignment, admin);
    expect((await fx.op('design_set_artboard_workflow', { ...assignment, statusId: 'approved' }, editor)).status).toBe(403);
    const renamed = await fx.success('design_manage_workflow_statuses', { ...copy, action: 'update', statusId: custom.statusId,
      operationId: 'rename-review-status', expectedWorkflowVersion: created.workflowVersion,
      name: 'Awaiting review', category: 'pending_approval' }, editor);
    const move = { ...copy, action: 'update', statusId: custom.statusId, operationId: 'change-review-category', category: 'approved',
      expectedWorkflowVersion: renamed.workflowVersion, expectedReviewRevision: assigned.reviewRevision, expectedAffectedCount: artboardIds.length };
    const events = await fx.success('design_list_project_events', copy, admin);
    expect((await fx.op('design_manage_workflow_statuses', move, editor)).status).toBe(403);
    const stillPending = await fx.success('design_get_artboard_workflow', copy, admin);
    expect(stillPending).toMatchObject({ workflowVersion: renamed.workflowVersion, reviewRevision: assigned.reviewRevision,
      countsByCategory: { pending_approval: artboardIds.length, approved: 0 } });
    expect(await fx.success('design_list_project_events', copy, admin)).toEqual(events);
    await fx.success('design_manage_workflow_statuses', move, admin);
    expect((await fx.success('design_get_artboard_workflow', copy, admin)).countsByCategory.approved).toBe(artboardIds.length);
  } finally { await fx.close(); }
});

test('configures fixed workflow categories and moves and archives assigned custom statuses atomically', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const workingCopyId = fx.a.workingCopyId;
    const copy = { workingCopyId };
    const get = () => fx.success('design_get_artboard_workflow', copy, headers);
    const initial = await fx.success('design_list_workflow_statuses', copy, headers);
    expect(initial.categories).toEqual(['in_progress', 'pending_approval', 'needs_rework', 'approved']);
    expect(initial.statuses.map(item => [item.statusId, item.category, item.isDefault]))
      .toEqual(initial.categories.map(category => [category, category, true]));
    const create = { ...copy, action: 'create', operationId: 'create-status', expectedWorkflowVersion: initial.workflowVersion,
      name: 'Waiting', color: '#aabbcc', category: 'pending_approval' };
    const catalog = await fx.success('design_manage_workflow_statuses', create, headers);
    const custom = catalog.statuses.find(status => status.name === 'Waiting');
    if (!custom) throw new Error('The workflow status was not created.');
    expect(custom).toMatchObject({ color: '#AABBCC', isDefault: false, sortKey: 1 });
    expect(await fx.success('design_manage_workflow_statuses', create, headers)).toEqual(catalog);
    expect(errorCode(await fx.op('design_manage_workflow_statuses',
      { ...create, operationId: 'duplicate-name', name: 'ｗＡＩＴＩＮＧ', expectedWorkflowVersion: catalog.workflowVersion }, headers))).toBe('workflow_conflict');
    const order = { ...copy, action: 'reorder', operationId: 'reorder-statuses', expectedWorkflowVersion: catalog.workflowVersion,
      category: 'pending_approval', statusIds: [custom.statusId, 'pending_approval'] };
    const sorted = await fx.success('design_manage_workflow_statuses', order, headers);
    expect(sorted.statuses.filter(status => status.category === 'pending_approval').map(status => status.statusId)).toEqual(order.statusIds);
    expect(errorCode(await fx.op('design_manage_workflow_statuses', {
      ...order, operationId: 'partial-reorder', expectedWorkflowVersion: sorted.workflowVersion, statusIds: [custom.statusId],
    }, headers))).toBe('workflow_conflict');

    const before = await get();
    const assignment = { ...copy, artboardIds, statusId: custom.statusId, note: 'Review this',
      operationId: 'assign-batch', expectedRevision: before.contentRevision, expectedReviewRevision: before.reviewRevision,
      expectedWorkflowVersion: before.workflowVersion };
    expect(errorCode(await fx.op('design_set_artboard_workflow', { ...assignment, artboardIds: [...artboardIds, 'missing'] }, headers))).toBe('missing_reference');
    expect((await get()).reviewRevision).toBe(before.reviewRevision);
    const saved = await fx.success('design_set_artboard_workflow', assignment, headers);
    expect(saved.reviewSequence).toBe(before.reviewSequence + 1);
    expect(saved.items).toHaveLength(2);
    expect(saved.items[0]).toMatchObject({ explicitStatusId: custom.statusId, status: 'pending_approval', updatedById: fx.memberIds.designer });
    const moved = { ...copy, action: 'update', operationId: 'move-status', statusId: custom.statusId, category: 'needs_rework',
      name: 'Needs changes', color: 'red', expectedWorkflowVersion: sorted.workflowVersion,
      expectedReviewRevision: saved.reviewRevision, expectedAffectedCount: 2 };
    expect(errorCode(await fx.op('design_manage_workflow_statuses', { ...moved, expectedAffectedCount: 1 }, headers))).toBe('workflow_conflict');
    const changed = await fx.success('design_manage_workflow_statuses', moved, headers);
    const transferred = await get();
    expect(transferred.countsByCategory.needs_rework).toBe(2);
    expect(transferred.reviewSequence).toBe(saved.reviewSequence + 1);
    expect(await fx.success('design_set_artboard_workflow', assignment, headers)).toEqual(saved);
    expect(errorCode(await fx.op('design_set_artboard_workflow', { ...assignment, note: 'Other' }, headers))).toBe('operation_conflict');
    const hiddenId = artboardIds[1];
    await fx.success('design_delete_artboard', { ...copy, artboardId: hiddenId, operationId: 'archive-hidden-artboard',
      expectedRevision: before.contentRevision }, headers);
    const refreshed = await fx.success('design_get_context', { ...copy, detail: 'topology', navigationArtboardId: hiddenId }, headers);
    expect(refreshed.topology?.artboards.map(board => board.value.id)).not.toContain(hiddenId);
    expect(refreshed).not.toHaveProperty('navigationSelection');
    expect((await fx.op('design_render', { ...copy, artboardId: hiddenId }, headers)).status).toBe(404);
    expect(await fx.success('design_list_workflow_statuses', { ...copy, includeUsage: true }, headers)).toMatchObject({
      usage: { reviewRevision: transferred.reviewRevision, countsByStatus: { [custom.statusId]: 2 } },
    });
    const client = await fx.session('client');
    expect((await fx.op('design_list_workflow_statuses', { ...copy, includeUsage: true }, client.headers)).status).toBe(403);
    expect(await fx.success('design_list_workflow_statuses', copy, client.headers)).not.toHaveProperty('usage');
    expect(await fx.success('design_list_trash', { ...copy, includeDetails: true }, headers)).toMatchObject({
      items: [{ entityId: hiddenId, displayName: expect.any(String), parentInTrash: false }],
    });
    const archive = { ...copy, action: 'archive', statusId: custom.statusId, operationId: 'archive-status',
      expectedWorkflowVersion: changed.workflowVersion, expectedReviewRevision: transferred.reviewRevision };
    expect(errorCode(await fx.op('design_manage_workflow_statuses', archive, headers))).toBe('workflow_conflict');
    const archived = await fx.success('design_manage_workflow_statuses', { ...archive, replacementStatusId: 'needs_rework' }, headers);
    expect(archived.statuses.find(status => status.statusId === custom.statusId)?.archivedAt).toBeTruthy();
    expect((await get()).countsByStatus.needs_rework).toBe(1);
    await fx.success('design_restore_artboard', { ...copy, expectedRevision: before.contentRevision, operationId: 'restore-hidden-artboard',
      deletionOperationId: 'archive-hidden-artboard' }, headers);
    const final = await get();
    expect(final.countsByStatus.needs_rework).toBe(2);
    expect(final.contentRevision).toBe(before.contentRevision);
    expect(await fx.success('design_list_artboard_approvals', copy, headers)).toMatchObject({ counts: { needs_rework: 2 },
      artboards: expect.arrayContaining([expect.objectContaining({ artboardId: artboardIds[0], explicitStatus: 'needs_rework', comment: 'Review this' })]) });
    const history = await fx.success('design_list_project_events', { ...copy, actions: ['artboard_status_changed'], entityId: hiddenId }, headers);
    expect(history.items[0]).toMatchObject({ operationId: archive.operationId, from: { statusId: custom.statusId }, to: { statusId: 'needs_rework' } });
    expect(errorCode(await fx.op('design_manage_workflow_statuses', { ...archive, operationId: 'archive-default', statusId: 'needs_rework',
      expectedWorkflowVersion: final.workflowVersion }, headers))).toBe('workflow_conflict');
  } finally { await fx.close(); }
});

test('stamps the authorized v1 reviewer and materializes a saved note exactly once after later approval', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const designer = await fx.session('designer');
    const reviewer = await fx.session('reviewer');
    const developer = await fx.session('developer');
    const workingCopyId = fx.a.workingCopyId;
    const artboardId = artboardIds[0];
    if (!artboardId) throw new Error('Expected a fixture artboard.');
    const copy = { workingCopyId };
    const read = () => fx.success('design_list_artboard_approvals', copy, designer.headers);
    const before = await read();
    const operation = { ...copy, artboardId, status: 'needs_rework', note: 'Please revise the action',
      updatedBy: 'Impersonated reviewer', operationId: 'saved-note', expectedRevision: before.contentRevision, expectedReviewRevision: before.reviewRevision };
    expect((await fx.op('design_set_artboard_approval', operation, developer.headers)).status).toBe(403);
    expect((await fx.op('design_set_artboard_approval', { ...operation, status: 'pending_approval' }, reviewer.headers)).status).toBe(403);
    const saved = await fx.success('design_set_artboard_approval', operation, designer.headers);
    expect(saved.updated[0]?.approval?.updatedBy).toBe('designer');
    const frame = await fx.success('design_render', { ...copy, artboardId }, designer.headers);
    const route = `/api/working-copies/${workingCopyId}/artboards/${artboardId}/approval-comment`;
    const request = { approvalOperation: operation, expectedReviewRevision: saved.reviewRevision, observedRenderId: frame.renderId };
    expect((await fx.raw(route, reviewer.headers, 'POST', request)).status).toBe(403);
    const materialize = () => fx.raw(route, designer.headers, 'POST', request).then(response => result(response, approvalCommentResultSchema));
    const thread = await materialize();
    const latest = await fx.success('design_set_artboard_approval', { ...operation, status: 'approved', operationId: 'later-approval',
      note: undefined, expectedReviewRevision: saved.reviewRevision }, designer.headers);
    await fx.restart();
    expect(await materialize()).toEqual(thread);
    expect((await read()).reviewRevision).toBe(latest.reviewRevision);
    const discussions = await fx.success('design_list_comments', { ...copy, waitForOriginals: false }, designer.headers);
    expect(discussions.threads.map(item => item.thread)).toMatchObject([{ id: thread.threadId, messages: [{ body: operation.note, id: thread.messageId }] }]);
  } finally { await fx.close(); }
});

test('enforces review and workflow CAS for concurrent requests and keeps null distinct from an explicit default', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const client = await fx.session('client');
    const developer = await fx.session('developer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const fresh = () => fx.success('design_get_artboard_workflow', copy, headers);
    const before = await fresh();
    const input = { ...copy, artboardIds, statusId: 'in_progress', operationId: 'first',
      expectedRevision: before.contentRevision, expectedReviewRevision: before.reviewRevision,
      expectedWorkflowVersion: before.workflowVersion };
    expect((await fx.op('design_set_artboard_workflow', input, developer.headers)).status).toBe(403);
    expect((await fx.op('design_set_artboard_workflow', input, client.headers)).status).toBe(403);
    expect((await fx.op('design_set_artboard_workflow', { ...input, expectedRevision: 'sha256:' + 'f'.repeat(64) }, headers)).status).toBe(409);
    expect((await fx.op('design_set_artboard_workflow', { ...input, expectedWorkflowVersion: 9 }, headers)).status).toBe(409);
    const writes = await Promise.all([fx.op('design_set_artboard_workflow', input, headers),
      fx.op('design_set_artboard_workflow', { ...input, operationId: 'second' }, headers)]);
    expect(writes.map(response => response.status).sort()).toEqual([200, 409]);
    const explicit = await fresh();
    expect(explicit.items.filter(item => artboardIds.includes(item.artboardId)).map(item => item.explicitStatusId)).toEqual(['in_progress', 'in_progress']);
    const clear = { ...input, statusId: null, operationId: 'clear', expectedReviewRevision: explicit.reviewRevision };
    const cleared = await fx.success('design_set_artboard_workflow', clear, headers);
    expect(cleared.items.map(item => [item.statusId, item.explicitStatusId])).toEqual([['in_progress', null], ['in_progress', null]]);
    const noop = await fx.success('design_set_artboard_workflow', { ...clear, operationId: 'clear-again', expectedReviewRevision: cleared.reviewRevision }, headers);
    expect(noop.reviewSequence).toBe(cleared.reviewSequence);
  } finally { await fx.close(); }
});

test('materializes a custom-status note once from its verified receipt', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const designer = await fx.session('designer');
    const another = await fx.session('client');
    const { headers } = designer;
    const workingCopyId = fx.a.workingCopyId;
    const copy = { workingCopyId };
    const artboardId = 'artboard-landing-desktop';
    const original = await fx.success('design_get_artboard_workflow', copy, headers);
    const catalog = await fx.success('design_manage_workflow_statuses', { ...copy, action: 'create',
      category: 'needs_rework', name: 'Copy edits', color: 'purple', operationId: 'add-copy-edits',
      expectedWorkflowVersion: original.workflowVersion }, headers);
    const status = catalog.statuses.find(item => item.name === 'Copy edits');
    if (!status) throw new Error('Missing custom status.');
    const screenshot = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#443388' } }).png().toBuffer();
    const attachment = await fx.success('design_upload_review_attachment', { ...copy, fileName: 'example.png',
      mimeType: 'image/png', base64: screenshot.toString('base64') }, headers);
    const operation = { ...copy, artboardIds: [artboardId], statusId: status.statusId, note: 'Keep the custom status',
      operationId: 'wf-discussion', expectedRevision: original.contentRevision, expectedReviewRevision: original.reviewRevision,
      expectedWorkflowVersion: catalog.workflowVersion, attachmentIds: [attachment.attachmentId] };
    const saved = await fx.success('design_set_artboard_workflow', operation, headers);
    expect(saved.items[0]?.attachments).toMatchObject([{ id: attachment.attachmentId, mimeType: 'image/png' }]);
    const frame = await fx.success('design_render', { ...copy, artboardId }, headers);
    const route = `/api/working-copies/${workingCopyId}/artboards/${artboardId}/approval-comment`;
    const request = { workflowOperation: operation, expectedReviewRevision: saved.reviewRevision, observedRenderId: frame.renderId };
    expect((await fx.raw(route, another.headers, 'POST', request)).status).toBe(404);
    expect((await fx.raw(route, headers, 'POST', { ...request, workflowOperation: { ...operation, note: 'Substitution' } })).status).toBe(409);
    const materialize = () => fx.raw(route, headers, 'POST', request).then(response => result(response, approvalCommentResultSchema));
    const thread = await materialize();
    expect(await materialize()).toEqual(thread);
    const discussions = await fx.success('design_list_comments', { ...copy, threadId: thread.threadId, waitForOriginals: false }, headers);
    expect(discussions.threads[0]?.thread.messages[0]?.attachments).toMatchObject([{ id: attachment.attachmentId }]);
    const current = await fx.success('design_get_artboard_workflow', { ...copy, artboardIds: [artboardId] }, headers);
    expect(current.items[0]).toMatchObject({ statusId: status.statusId, comment: operation.note });
    const events = await fx.success('design_list_project_events', { ...copy, entityKind: 'artboard', entityId: artboardId }, headers);
    expect(events.items).toMatchObject([{ action: 'artboard_status_changed', to: { statusId: status.statusId } }]);
  } finally { await fx.close(); }
});
