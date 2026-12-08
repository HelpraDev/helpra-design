import { Buffer } from 'node:buffer';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, expect, it } from 'vitest';
import type { SetArtboardApprovalInput } from '../../src/contracts/artboard-approval.js';
import { artboardSchema } from '../../src/contracts/project.js';
import { readApprovalState } from '../../src/project/approval-state.js';
import { useConstructorArtboard } from '../fixtures/prototype-artboard.js';
import { fillApprovalReceiptWindow, renameApprovalNeighbor } from '../fixtures/approval-source-edit.js';
import { agentFixture, board } from './agent-harness.js';

let fixture: Awaited<ReturnType<typeof agentFixture>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

it('keeps a delayed approval retryable when an embedded descriptor changes and reverts', async () => {
  const descriptorPath = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
  const embedded = { status: 'needs_rework' as const, updatedAt: '2026-01-20T01:00:00.000Z', note: 'Original embedded approval' };
  const app = fixture = await agentFixture({}, undefined, async root => {
    const filename = path.join(root, descriptorPath);
    const board = artboardSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
    await writeFile(filename, JSON.stringify({ ...board, approval: embedded }));
  });
  const { workingCopyId, contentRevision } = app;
  const scope = { workingCopyId };
  const read = () => app.execute('design_list_artboard_approvals', scope);
  const initial = await read();
  const artboard = initial.artboards.find(item => item.artboardId === board);
  expect(artboard?.approval).toEqual(embedded);
  expect(artboard?.approvalVersion).toEqual(expect.any(String));
  const delayed = { ...scope, artboardId: board, operationId: 'interrupted-embedded-approval', status: 'needs_rework',
    note: 'Delayed approval', expectedRevision: contentRevision, expectedArtboardApprovalVersion: artboard?.approvalVersion,
    observedApprovalReviewSequence: initial.reviewSequence } satisfies SetArtboardApprovalInput;
  const original = await app.workspace.readFile(workingCopyId, descriptorPath);
  const edit = await app.execute('design_apply_changes', { ...scope, operationId: 'change-embedded-approval',
    expectedRevision: contentRevision, changeScope: { kind: 'project' }, changes: [{
      path: descriptorPath, expectedHash: original.hash, content: original.content.replace(embedded.note, 'Temporary embedded approval'),
    }] });
  const changed = await read();
  expect(changed.contentRevision).not.toBe(contentRevision);
  expect(changed.artboards.find(item => item.artboardId === board)?.approvalVersion).not.toBe(artboard?.approvalVersion);
  const retry = await app.request('/api/operations/design_set_artboard_approval', delayed);
  const rejection = await retry.json();
  const edited = await app.workspace.readFile(workingCopyId, descriptorPath);
  const restored = await app.execute('design_apply_changes', { ...scope, operationId: 'restore-embedded-approval',
    expectedRevision: edit.contentRevision, changeScope: { kind: 'project' }, changes: [{
      path: descriptorPath, expectedHash: edited.hash, content: original.content,
    }] });
  expect(restored.contentRevision).toBe(contentRevision);
  const committed = await app.execute('design_set_artboard_approval', delayed);
  expect(committed.updated[0]?.approval?.note).toBe(delayed.note);
  expect((await app.execute('design_set_artboard_approval', delayed)).reviewSequence).toBe(committed.reviewSequence);
  expect(retry.status).toBe(409);
  expect(rejection).toMatchObject({ error: { code: 'source_conflict', details: { currentRevision: edit.contentRevision } } });
  expect(rejection).not.toHaveProperty('error.details.supersededApprovalOperationId');
});

it('reports a stale source before a missing approval target after deleting an artboard', async () => {
  const app = fixture = await agentFixture();
  const { workingCopyId, contentRevision } = app;
  const initial = await app.execute('design_list_artboard_approvals', { workingCopyId });
  const request = { workingCopyId, artboardId: board, operationId: 'approval-after-delete', status: 'approved',
    expectedRevision: initial.contentRevision,
    expectedArtboardApprovalVersion: initial.artboards.find(item => item.artboardId === board)?.approvalVersion,
    observedApprovalReviewSequence: initial.reviewSequence };
  const deleted = await app.execute('design_mutate_topology', { workingCopyId, operationId: 'delete-approval-target',
    expectedRevision: contentRevision, entity: 'artboard', kind: 'delete', id: board });
  expect(deleted.contentRevision).not.toBe(contentRevision);
  const stale = await app.request('/api/operations/design_set_artboard_approval', request);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: 'source_conflict', details: { currentRevision: deleted.contentRevision } } });
  for (const expectedRevision of [deleted.contentRevision, undefined]) {
    const missing = await app.request('/api/operations/design_set_artboard_approval', { ...request, expectedRevision });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'missing_reference', details: { targetId: board } } });
  }
});

it('replays a persisted approval and proves an unsaved attempt is superseded after a source edit', async () => {
  const app = fixture = await agentFixture();
  const { workingCopyId, contentRevision } = app;
  const initial = await app.execute('design_list_artboard_approvals', { workingCopyId });
  const stale = { workingCopyId, artboardId: board, status: 'needs_rework', expectedRevision: contentRevision,
    expectedArtboardApprovalVersion: initial.artboards.find(item => item.artboardId === board)?.approvalVersion,
    observedApprovalReviewSequence: initial.reviewSequence, operationId: 'never-saved', note: 'Interrupted draft' } satisfies SetArtboardApprovalInput;
  const saved = await app.approval({ ...stale, operationId: 'already-saved', note: 'First saved note' });
  const source = await app.execute('design_mutate_topology', renameApprovalNeighbor(workingCopyId, contentRevision, 'Updated source'));
  expect(source.contentRevision).not.toBe(contentRevision);
  const replay = await app.execute('design_set_artboard_approval', saved.operation);
  expect(replay.savedApprovalReviewRevision).toBe(saved.result.savedApprovalReviewRevision);
  const discussion = await app.materialize({ approvalOperation: saved.operation, expectedReviewRevision: replay.savedApprovalReviewRevision ?? replay.reviewRevision });
  const comments = await app.execute('design_list_comments', { workingCopyId, threadId: discussion.threadId });
  expect(comments.threads[0]?.thread).toMatchObject({
    observed: { contentRevision }, messages: [{ body: saved.operation.note, id: discussion.messageId }],
  });
  const current = await app.execute('design_list_artboard_approvals', { workingCopyId });
  const newWrite = await app.request('/api/operations/design_set_artboard_approval', { ...stale, operationId: 'new-write',
    expectedArtboardApprovalVersion: current.artboards.find(item => item.artboardId === board)?.approvalVersion });
  expect(await newWrite.json()).toMatchObject({ error: { code: 'source_conflict' } });
  await app.approval({ expectedRevision: source.contentRevision, note: 'Later saved note' });
  const conflict = await app.request('/api/operations/design_set_artboard_approval', stale);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: {
    code: 'review_conflict', details: { supersededApprovalOperationId: stale.operationId },
  } });
  const withoutObservation = await app.request('/api/operations/design_set_artboard_approval', {
    ...stale, operationId: 'saved-version-without-observation', observedApprovalReviewSequence: undefined,
  });
  expect(await withoutObservation.json()).toMatchObject({ error: { code: 'source_conflict' } });
  const reused = await app.request('/api/operations/design_set_artboard_approval', { ...saved.operation, note: 'Different request' });
  expect(reused.status).toBe(409);
  expect(await reused.json()).toMatchObject({ error: { code: 'operation_conflict' } });
});

it('withholds proof for a retry older than the local receipt window', async () => {
  const app = fixture = await agentFixture({}, undefined, fillApprovalReceiptWindow);
  const { workingCopyId, contentRevision } = app;
  const initial = await app.execute('design_list_artboard_approvals', { workingCopyId });
  await app.approval();
  const source = await app.execute('design_mutate_topology', renameApprovalNeighbor(workingCopyId, contentRevision, 'Changed during receipt rollover'));
  const request = {
    workingCopyId, artboardId: board, status: 'needs_rework', expectedRevision: contentRevision,
    expectedArtboardApprovalVersion: initial.artboards.find(item => item.artboardId === board)?.approvalVersion,
  };
  const stale = await app.request('/api/operations/design_set_artboard_approval',
    { ...request, operationId: 'outside-window', observedApprovalReviewSequence: 0 });
  expect(stale.status).toBe(409);
  const rejection = await stale.json();
  expect(rejection).toMatchObject({ error: { code: 'source_conflict', details: { currentRevision: source.contentRevision } } });
  expect(rejection).not.toHaveProperty('error.details.supersededApprovalOperationId');
  const recent = await app.request('/api/operations/design_set_artboard_approval',
    { ...request, operationId: 'inside-window', observedApprovalReviewSequence: initial.reviewSequence });
  expect(recent.status).toBe(409);
  expect(await recent.json()).toHaveProperty('error.details.supersededApprovalOperationId', 'inside-window');
});

it('proves a local Workflow V2 batch supersedes an interrupted V1 approval after a source edit', async () => {
  const app = fixture = await agentFixture({}, undefined, useConstructorArtboard);
  const { workingCopyId, contentRevision } = app;
  const artboardId = 'constructor', neighbor = 'artboard-landing-mobile', untouched = 'artboard-app-desktop';
  const scope = { workingCopyId };
  await app.approval({ artboardId, note: 'Original V1 note' });
  await app.approval({ artboardId: untouched, note: 'Unrelated V1 note' });
  const before = await readApprovalState(app.projectRoot);
  const initial = await app.execute('design_list_artboard_approvals', scope);
  expect(initial.reviewSequence).toBe(before.sequence);
  const original = { ...scope, artboardId, status: 'needs_rework', expectedRevision: contentRevision,
    expectedArtboardApprovalVersion: initial.artboards.find(item => item.artboardId === artboardId)?.approvalVersion,
    observedApprovalReviewSequence: initial.reviewSequence, operationId: 'v1-interrupted-before-write',
    note: 'Interrupted V1 note' } satisfies SetArtboardApprovalInput;
  const source = await app.execute('design_mutate_topology', renameApprovalNeighbor(workingCopyId, contentRevision, 'Source edited before V2 save'));
  const workflow = await app.execute('design_get_artboard_workflow', scope);
  expect(workflow.contentRevision).toBe(source.contentRevision);
  await app.execute('design_set_artboard_workflow', { ...scope, artboardIds: [artboardId, neighbor],
    statusId: 'needs_rework', note: 'New V2 note', operationId: 'save-v2-batch',
    expectedRevision: workflow.contentRevision, expectedReviewRevision: workflow.reviewRevision, expectedWorkflowVersion: workflow.workflowVersion });
  const retry = await app.request('/api/operations/design_set_artboard_approval', original);
  expect(retry.status).toBe(409);
  expect(await retry.json()).toMatchObject({ error: {
    code: 'review_conflict', details: { supersededApprovalOperationId: original.operationId },
  } });
  const persisted = await readApprovalState(app.projectRoot);
  expect(persisted.sequence).toBeGreaterThan(before.sequence);
  expect(persisted.approvalVersions).toEqual({ [artboardId]: persisted.sequence, [neighbor]: persisted.sequence, [untouched]: before.sequence });
  expect(persisted.approvals[artboardId]?.note).toBe('New V2 note');
  expect(persisted.receipts).not.toHaveProperty(original.operationId);
});

it('keeps an imported constructor artboard version stable across a neighboring write and recognizes its own receipt', async () => {
  const app = fixture = await agentFixture({}, undefined, useConstructorArtboard);
  const { workingCopyId, contentRevision } = app;
  const version = async () => (await app.execute('design_list_artboard_approvals', { workingCopyId }))
    .artboards.find(item => item.artboardId === 'constructor')?.approvalVersion;
  const first = await version();
  expect(first).toEqual(expect.any(String));
  await app.approval({ artboardId: 'artboard-landing-mobile' });
  expect(await version()).toBe(first);
  const saved = await app.approval({ artboardId: 'constructor', operationId: 'constructor',
    expectedRevision: contentRevision, expectedArtboardApprovalVersion: first });
  expect(saved.result.updated[0]?.artboardId).toBe('constructor');
  expect(await version()).not.toBe(first);
  const replay = await app.execute('design_set_artboard_approval', saved.operation);
  expect(replay.reviewSequence).toBe(saved.result.reviewSequence);
});

it('materializes one saved note under concurrent requests and recovers from the stored thread on reload', async () => {
  const app = fixture = await agentFixture();
  const approved = await app.approval();
  const record = await app.render();
  const request = { ...approved.request, observedRenderId: record.renderId };
  const [one, two] = await Promise.all([app.materialize(request), app.materialize(request)]);
  expect(one).toEqual(two);
  expect(one.sourceApprovalOperationId).toBe(approved.operation.operationId);
  let saved = await app.execute('design_list_comments', { workingCopyId: app.workingCopyId, threadId: one.threadId });
  expect(saved.threads[0]?.thread).toMatchObject({
    id: one.threadId, observed: { contentRevision: app.contentRevision, renderId: record.renderId },
    target: { kind: 'region', artboardId: board, rect: { ...record.viewport, x: 0, y: 0 } },
    messages: [{ id: one.messageId, body: approved.operation.note }],
    extensions: { approvalNote: { observation: 'observed-render' } },
  });
  const next = await app.approval({ note: 'A newer approval note' });
  expect(next.result.contentRevision).toBe(app.contentRevision);
  await app.restart();
  expect(await app.materialize(request)).toEqual(one);
  saved = await app.execute('design_list_comments', { workingCopyId: app.workingCopyId });
  expect(saved.threads).toHaveLength(1);
  expect(saved.threads[0]?.thread.messages).toHaveLength(1);
  await app.execute('design_delete_comment', { workingCopyId: app.workingCopyId, threadId: one.threadId, expectedThreadVersion: one.threadVersion });
  expect((await app.request(app.approvalPath, request)).status).toBe(404);
});

it('rejects a different fingerprint or an obsolete first materialization', async () => {
  const app = fixture = await agentFixture();
  const approved = await app.approval();
  const forged = { ...approved.request, approvalOperation: { ...approved.operation, note: 'Different text' } };
  const forgedResponse = await app.request(app.approvalPath, forged);
  expect(forgedResponse.status).toBe(409);
  expect(await forgedResponse.json()).not.toHaveProperty('error.details.supersededApprovalOperationId');
  await app.approval({ status: 'approved', note: undefined });
  const conflict = await app.request(app.approvalPath, approved.request);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: {
    code: 'review_conflict', details: { supersededApprovalOperationId: approved.operation.operationId },
  } });
  expect((await app.execute('design_list_comments', { workingCopyId: app.workingCopyId })).threads).toHaveLength(0);
});

it('rejects a stale approval attachment set while allowing unrelated artboard edits', async () => {
  const app = fixture = await agentFixture();
  const upload = async (width: number) => app.execute('design_upload_review_attachment', {
    workingCopyId: app.workingCopyId, fileName: 'layout-' + width + '.png', mimeType: 'image/png',
    base64: (await sharp({ create: { width, height: 1, channels: 3, background: '#94654a' } }).png().toBuffer()).toString('base64'),
  });
  const first = await upload(1);
  const second = await upload(2);
  const { operation } = await app.approval({ attachmentIds: [first.id] });
  const approvalInput = { workingCopyId: app.workingCopyId, artboardId: board };
  const readVersion = async () => {
    const { artboards } = await app.execute('design_list_artboard_approvals', { workingCopyId: app.workingCopyId });
    return artboards.find(item => item.artboardId === board);
  };
  const before = await readVersion();
  expect(before?.approvalVersion).toEqual(expect.any(String));
  await app.execute('design_set_artboard_approval', { ...approvalInput, artboardId: 'artboard-landing-mobile', status: 'in_progress' });
  expect((await readVersion())?.approvalVersion).toBe(before?.approvalVersion);
  await app.approval({ attachmentIds: [first.id, second.id] });
  const stale = await app.request('/api/operations/design_set_artboard_approval', {
    ...operation, operationId: 'stale-edit', expectedArtboardApprovalVersion: before?.approvalVersion, note: 'Edit the note',
  });
  expect(stale.status).toBe(409);
  expect(await readVersion()).toMatchObject({ approval: { attachmentIds: [first.id, second.id] } });
  const current = await readVersion();
  expect(current?.approvalVersion).not.toBe(before?.approvalVersion);
  const updated = await app.execute('design_set_artboard_approval', {
    ...operation, operationId: 'fresh-edit', expectedArtboardApprovalVersion: current?.approvalVersion,
    note: 'Edit the note', attachmentIds: [first.id, second.id],
  });
  expect(updated.updated[0]?.approval).toMatchObject({ note: 'Edit the note', attachmentIds: [first.id, second.id] });
});

it('recovers the saved note receipt and materializes it after another artboard changes', async () => {
  const app = fixture = await agentFixture();
  const image = await app.execute('design_upload_review_attachment', {
    workingCopyId: app.workingCopyId, fileName: 'saved-photo.png', mimeType: 'image/png',
    base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=',
  });
  const approved = await app.approval({ attachmentIds: [image.id] });
  const neighboring = await app.request('/api/operations/design_set_artboard_approval', {
    workingCopyId: app.workingCopyId, artboardId: 'artboard-landing-mobile', status: 'pending_approval',
    expectedRevision: app.contentRevision,
  }, { Authorization: 'Bearer ' + app.agentToken });
  expect(neighboring.status).toBe(200);
  const replayed = await app.execute('design_set_artboard_approval', approved.operation);
  expect(replayed.reviewRevision).not.toBe(approved.result.reviewRevision);
  expect(replayed.savedApprovalReviewRevision).toBe(approved.result.reviewRevision);
  const saved = await app.materialize({
    ...approved.request, expectedReviewRevision: replayed.savedApprovalReviewRevision ?? replayed.reviewRevision,
  });
  expect(await app.materialize(approved.request)).toEqual(saved);
  const comments = await app.execute('design_list_comments', { workingCopyId: app.workingCopyId });
  expect(comments.threads).toHaveLength(1);
  expect(comments.threads[0]?.thread).toMatchObject({
    observed: { contentRevision: app.contentRevision },
    messages: [{ body: approved.operation.note, attachments: [{ id: image.id }] }],
  });
});

it('prepares an attachment-only handoff with generated observation when the original render is unavailable', async () => {
  const app = fixture = await agentFixture();
  const image = await app.execute('design_upload_review_attachment', {
    workingCopyId: app.workingCopyId, fileName: 'fixture.png', mimeType: 'image/png',
    base64: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64').toString('base64'),
  });
  const { request } = await app.approval({ note: undefined, attachmentIds: [image.id] });
  const result = await app.materialize({ ...request, observedRenderId: 'expired-fixture-render' });
  const saved = await app.execute('design_list_comments', { workingCopyId: app.workingCopyId, threadId: result.threadId });
  expect(saved.threads[0]?.thread).toMatchObject({ messages: [{ body: '', attachments: [{ id: image.id }] }],
    extensions: { approvalNote: { observation: 'generated-handoff-preview' } } });
});

it('preserves the frozen journal across a failed create and resumes without reading a newer note', async () => {
  const app = fixture = await agentFixture();
  const approved = await app.approval();
  // Prevent the deterministic thread write after the frozen note journal has committed.
  const threads = path.join(app.projectRoot, '.system', 'review', 'threads');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(path.dirname(threads), { recursive: true });
  await writeFile(threads, 'owned fixture obstruction');
  expect((await app.request(app.approvalPath, approved.request)).ok).toBe(false);
  expect(await readdir(path.join(app.projectRoot, '.system', 'review', 'approval-comments'))).toHaveLength(1);
  await rm(threads);
  await app.approval({ note: 'A subsequent note' });
  const result = await app.materialize(approved.request);
  const saved = await app.execute('design_list_comments', { workingCopyId: app.workingCopyId, threadId: result.threadId });
  expect(saved.threads[0]?.thread.messages[0]?.body).toBe(approved.operation.note);
});
