import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { setArtboardApprovalInputSchema } from '../../src/contracts/artboard-approval.js';
import { approvalOperationFingerprint, approvalRevision, legacyApprovalPath, readApprovalState, storeApprovalChange, type LegacyApprovalState } from '../../src/project/approval-state.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { loadProject } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { portableWorkflowPath } from '../../src/project/workflow/portable.js';
import { errorCode } from '../fixtures/external-account.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';

const desktop = 'artboard-landing-desktop';
const mobile = 'artboard-landing-mobile';
const descriptorDir = 'canvases/landing/pages/main/artboards';
const inlineApproval = { status: 'approved' as const, note: 'Legacy note', updatedAt: '2026-01-20T01:00:00.000Z', updatedBy: 'Previous reviewer' };

test('reserves imported v1 receipt IDs even when a request matches the saved fingerprint', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const root = fx.a.rootPath;
    const { topology } = await loadProject(root);
    const operationId = 'legacy-operation';
    const request = setArtboardApprovalInputSchema.parse({ ...copy, operationId, artboardId: desktop, status: 'needs_rework',
      expectedRevision: fx.a.contentRevision, expectedReviewRevision: approvalRevision(await readApprovalState(root), topology) });
    const original = await storeApprovalChange(root, topology, fx.a.contentRevision, request, 'Legacy reviewer');
    await storeApprovalChange(root, topology, fx.a.contentRevision, { ...request, operationId: 'later-legacy-operation', status: 'approved',
      expectedReviewRevision: original.reviewRevision }, 'Legacy reviewer');
    expect((await readApprovalState(root)).receipts[operationId]?.fingerprint).toBe(approvalOperationFingerprint(request));
    const before = await fx.success('design_get_artboard_workflow', copy, headers);
    const events = await fx.success('design_list_project_events', copy, headers);
    for (const variant of [request, { ...request, expectedReviewRevision: before.reviewRevision }]) {
      const response = await fx.op('design_set_artboard_approval', variant, headers);
      expect(response.status).toBe(409);
      expect(errorCode(response)).toBe('operation_conflict');
    }
    expect(await fx.success('design_get_artboard_workflow', copy, headers)).toEqual(before);
    expect(await fx.success('design_list_project_events', copy, headers)).toEqual(events);
    const fresh = await fx.success('design_set_artboard_approval', { ...request, operationId: 'new-approval',
      expectedReviewRevision: before.reviewRevision }, headers);
    expect(fresh.updated[0]?.status).toBe('needs_rework');
  } finally { await fx.close(); }
});

test('imports inline assignments and explicit null once, preserving v1 digests, receipts and legacy authors', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    for (const layout of ['desktop', 'mobile']) {
      const file = path.join(fx.a.rootPath, descriptorDir, layout, 'artboard.json');
      const original = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      await writeFile(file, JSON.stringify({ ...original, approval: inlineApproval }));
    }
    const reviewFile = path.join(fx.a.rootPath, legacyApprovalPath);
    const legacy: LegacyApprovalState = { version: 1, sequence: 7, approvals: { [mobile]: null },
      receipts: { 'previous-approval': { fingerprint: hashBytes('receipt'), sequence: 5 } }, sourceReceipts: { 'previous-source': 7 } };
    const original = JSON.stringify(legacy);
    await mkdir(path.dirname(reviewFile), { recursive: true });
    await writeFile(reviewFile, original);
    const { topology } = await loadProject(fx.a.rootPath);
    const digest = approvalRevision(legacy, topology);
    const current = await fx.editor.workspace.revision(copy.workingCopyId);
    const v1 = await fx.success('design_list_artboard_approvals', copy, headers);
    expect(v1).toMatchObject({ reviewRevision: digest, contentRevision: current.contentRevision,
      counts: { approved: 1, pending_approval: 0, needs_rework: 0, in_progress: topology.artboards.length - 1 } });
    const v2 = await fx.success('design_get_artboard_workflow', copy, headers);
    expect(v2.reviewSequence).toBe(7);
    expect(v2.items.find(row => row.artboardId === desktop)).toMatchObject({
      approval: inlineApproval, statusId: 'approved', updatedById: null,
    });
    expect(v2.items.find(row => row.artboardId === mobile)).toMatchObject({ approval: null, statusId: 'in_progress', explicitStatusId: null });
    await fx.restart();
    expect(await fx.success('design_get_artboard_workflow', copy, headers)).toEqual(v2);
    expect(await readFile(reviewFile, 'utf8')).toBe(original);
    const events = await fx.success('design_list_project_events', { ...copy, actions: ['imported_baseline'] }, headers);
    expect(events.items).toHaveLength(1);
    expect(events.items[0]).toMatchObject({ actorId: null, actorKind: 'legacy', contentRevision: current.contentRevision,
      to: { reviewDigest: digest, importedSequence: 7, assignments: 2 } });
    const db = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database), { readOnly: true });
    try {
      expect(db.prepare('SELECT review_digest AS digest, legacy_state AS state FROM workflow_imports WHERE wc_id = ?').get(copy.workingCopyId))
        .toMatchObject({ digest, state: original });
      expect(db.prepare('SELECT explicit, status_id AS statusId FROM artboard_states WHERE wc_id = ? AND artboard_id = ?').get(copy.workingCopyId, mobile))
        .toMatchObject({ explicit: 0, statusId: null });
    } finally { db.close(); }
  } finally { await fx.close(); }
});

test('fails a corrupt v1 import without marking a baseline and can retry after source recovery', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('admin');
    const copy = { workingCopyId: fx.b.workingCopyId };
    const reviewFile = path.join(fx.b.rootPath, legacyApprovalPath);
    await mkdir(path.dirname(reviewFile), { recursive: true });
    await writeFile(reviewFile, '{"version":1,"sequence":');
    expect(errorCode(await fx.op('design_list_workflow_statuses', copy, headers))).toBe('review_unavailable');
    expect(await fx.store.workflow({ action: 'read', projectKey: fx.b.projectKey, workingCopyId: copy.workingCopyId })).toBeNull();
    await writeFile(reviewFile, JSON.stringify({ version: 1, sequence: 0, approvals: {}, receipts: {} }));
    expect((await fx.success('design_list_workflow_statuses', copy, headers)).statuses).toHaveLength(4);
    expect((await fx.success('design_list_project_events', copy, headers)).items.map(row => row.action)).toEqual(['imported_baseline']);
  } finally { await fx.close(); }
});

test('restores custom status identities from a portable checkpoint bound to the saved v1 image', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('admin');
    const copy = { workingCopyId: fx.b.workingCopyId };
    const seed = await fx.success('design_list_workflow_statuses', { workingCopyId: fx.a.workingCopyId }, headers);
    const custom = { statusId: 'custom-approved', category: 'approved', name: 'Signed off', color: 'purple', sortKey: 1,
      isDefault: false, archivedAt: null } as const;
    const legacy: LegacyApprovalState = { version: 1, sequence: 3, receipts: {}, approvals: { [desktop]: inlineApproval } };
    const { topology } = await loadProject(fx.b.rootPath);
    const root = fx.b.rootPath;
    await mkdir(path.dirname(path.join(root, legacyApprovalPath)), { recursive: true });
    const { contentRevision } = await fx.editor.workspace.revision(copy.workingCopyId);
    await writeFile(path.join(root, legacyApprovalPath), JSON.stringify(legacy));
    await writeFile(path.join(root, portableWorkflowPath), JSON.stringify({ schemaVersion: 1, contentRevision,
      reviewDigest: approvalRevision(await readApprovalState(root), topology), assignments: { [desktop]: custom.statusId },
      statuses: [...seed.statuses.map(({ version: _version, ...status }) => status), custom] }));
    const review = await fx.success('design_get_artboard_workflow', { ...copy, artboardIds: [desktop] }, headers);
    expect(review.items[0]).toMatchObject({ statusId: custom.statusId, approval: inlineApproval, statusDetails: { name: custom.name } });
    expect((await fx.success('design_list_artboard_approvals', copy, headers)).counts.approved).toBe(1);
  } finally { await fx.close(); }
});
