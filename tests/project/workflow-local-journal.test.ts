import { access, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import type { OperationName, OperationOutput } from '../../src/contracts/operations.js';
import { legacyApprovalPath, readApprovalState, type LegacyApprovalState } from '../../src/project/approval-state.js';
import { createDemoProject } from '../../src/project/demo.js';
import { sourceJournalPath, sourceReceiptRecord } from '../../src/project/transactions.js';
import * as lifecycleJournal from '../../src/project/workflow/lifecycle-journal.js';
import { localJournalTables, localTransaction, prepareLegacyJournal, recoverLocalWorkflowJournal } from '../../src/project/workflow/local-journal.js';
import { hasLocalWorkflow } from '../../src/project/workflow/local-store.js';
import { createService } from '../../src/service/index.js';

const updatedAt = '2026-01-20T01:00:00.000Z';

const board = 'artboard-landing-desktop';
const boardFile = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
const deletions = [
  { name: 'design_delete_artboard', input: { artboardId: board } },
  { name: 'design_mutate_topology', input: { kind: 'delete', entity: 'artboard', id: board } },
  { name: 'design_batch_topology', input: { steps: [{ kind: 'delete', entity: 'artboard', id: board }] } },
] as const;
test.each(deletions)('$name rejects workflow receipt collisions before editing the source', async ({ name, input }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-local-lifecycle-receipt-'));
  const root = path.join(directory, 'project');
  const uiDir = path.join(directory, 'ui');
  await Promise.all([createDemoProject(root), mkdir(uiDir)]);
  await writeFile(path.join(uiDir, 'index.html'), '<!doctype html>');
  const service = await createService({ stateDir: path.join(directory, 'state'), uiDir, controlPort: 0, previewPort: 0 });
  try {
    const { workingCopyId, contentRevision } = await service.workspace.openProject({ rootPath: root });
    const invoke = (action: OperationName, body = {}) => service.operations.execute(action, { ...body, workingCopyId }, {
      kind: 'human', trustedLocal: true,
    });
    const file = path.join(root, boardFile);
    const bytes = await readFile(file);
    const initial = await lstat(file, { bigint: true });
    const operationId = 'operation-used-by-workflow';
    expect(await invoke('design_manage_workflow_statuses', { action: 'create', category: 'in_progress',
      name: 'Sketching', color: 'muted', expectedWorkflowVersion: 1, operationId })).toMatchObject({ ok: true });
    expect(await invoke(name, { ...input, expectedRevision: contentRevision, operationId }))
      .toMatchObject({ ok: false, error: { code: 'operation_conflict' } });
    expect(await readFile(file)).toEqual(bytes);
    expect(await lstat(file, { bigint: true })).toMatchObject({ ino: initial.ino, mtimeNs: initial.mtimeNs });
    await expect(access(path.join(root, sourceJournalPath))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await sourceReceiptRecord(root, operationId)).toBeUndefined();
    expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(contentRevision);
    expect(await invoke('design_list_trash')).toMatchObject({ ok: true, data: { items: [] } });
    const retry = { ...input, expectedRevision: contentRevision, operationId: 'new-delete-operation' };
    const deleted = await invoke(name, retry);
    expect(deleted).toMatchObject({ ok: true });
    expect(await invoke(name, retry)).toEqual(deleted);
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test.each(['preimage', 'postimage', 'diverged'] as const)('recovers a committed journal against the %s on disk', async phase => {
  const root = await mkdtemp(path.join(tmpdir(), 'helpra-workflow-journal-'));
  const journal = new DatabaseSync(':memory:');
  try {
    journal.exec(localJournalTables);
    const before = await readApprovalState(root);
    const after: LegacyApprovalState = { ...before, sequence: 1, approvals: { 'example-board': { status: 'approved', updatedAt } },
      approvalVersions: { 'example-board': 1 } };
    localTransaction(journal, () => prepareLegacyJournal(journal, before, after));
    const file = path.join(root, legacyApprovalPath);
    if (phase !== 'preimage') {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(phase === 'postimage' ? after : { ...before, sequence: 2 }));
    } else {
      await expect(recoverLocalWorkflowJournal(journal, root, async () => { throw new Error('Interrupted before JSON write'); }))
        .rejects.toThrow('Interrupted before JSON write');
    }
    if (phase === 'diverged') {
      const bytes = await readFile(file, 'utf8');
      await expect(recoverLocalWorkflowJournal(journal, root)).rejects.toMatchObject({ code: 'review_conflict' });
      expect(await readFile(file, 'utf8')).toBe(bytes);
      expect(journal.prepare('SELECT * FROM local_workflow_journal').all()).toHaveLength(1);
      return;
    }
    await recoverLocalWorkflowJournal(journal, root);
    await recoverLocalWorkflowJournal(journal, root);
    expect(await readApprovalState(root)).toEqual(after);
    expect(journal.prepare('SELECT * FROM local_workflow_journal').all()).toHaveLength(0);
  } finally { journal.close(); await rm(root, { recursive: true, force: true }); }
});

test('retains v1 JSON for downgrade, observes older edits, and restores a page from local history', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-workflow-local-'));
  const root = path.join(directory, 'project');
  const uiDir = path.join(directory, 'ui');
  await Promise.all([createDemoProject(root), mkdir(uiDir)]);
  await writeFile(path.join(uiDir, 'index.html'), '<!doctype html>');
  const service = await createService({ stateDir: path.join(directory, 'state'), uiDir, controlPort: 0, previewPort: 0 });
  try {
    const { workingCopyId } = await service.workspace.openProject({ rootPath: root });
    const invoke = async <N extends OperationName>(name: N, input = {}): Promise<OperationOutput<N>> => {
      const response = await fetch(service.controlOrigin + '/api/operations/' + name, {
        method: 'POST', headers: { Authorization: 'Bearer ' + service.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, workingCopyId }),
      });
      const reply = await response.json() as { ok: boolean; data: OperationOutput<N> };
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      return reply.data;
    };
    const catalog = await invoke('design_list_workflow_statuses');
    expect(await hasLocalWorkflow(root)).toBe(false);
    const created = await invoke('design_manage_workflow_statuses', { action: 'create', category: 'pending_approval',
      name: 'Needs sign-off', color: 'copper', operationId: 'new-custom-status', expectedWorkflowVersion: catalog.workflowVersion });
    const custom = created.statuses.find(row => row.name === 'Needs sign-off');
    const artboardId = 'artboard-landing-desktop';
    const old = await invoke('design_get_artboard_workflow');
    if (!custom) throw new Error('Expected a custom workflow status.');
    const assignment = await invoke('design_set_artboard_workflow', { artboardIds: [artboardId], statusId: custom.statusId, note: 'Saved for v1',
      operationId: 'assign-custom', expectedRevision: old.contentRevision, expectedReviewRevision: old.reviewRevision, expectedWorkflowVersion: old.workflowVersion });
    const v1 = await readApprovalState(root);
    expect(v1.approvals[artboardId]).toMatchObject({ status: 'pending_approval', note: 'Saved for v1' });
    expect(v1.approvalVersions?.[artboardId]).toBe(v1.sequence);
    await writeFile(path.join(root, legacyApprovalPath), JSON.stringify({ ...v1, sequence: v1.sequence + 1,
      approvals: { ...v1.approvals, [artboardId]: { status: 'approved', updatedAt } } }));
    const seen = await invoke('design_get_artboard_workflow', { artboardIds: [artboardId] });
    expect(seen.items[0]).toMatchObject({ statusId: 'approved', updatedById: null });
    expect((await invoke('design_list_project_events', { entityId: artboardId })).items[0]).toMatchObject({
      actorKind: 'legacy', from: { statusId: custom.statusId }, to: { statusId: 'approved' },
    });
    const createdPage = await invoke('design_mutate_topology', { kind: 'create', entity: 'page', parentId: 'canvas-landing',
      operationId: 'add-local-page', expectedRevision: assignment.contentRevision, value: { name: 'Local sibling' } });
    const deletion = { kind: 'delete', entity: 'page', id: 'page-landing', operationId: 'delete-local-page', expectedRevision: createdPage.contentRevision };
    const fault = vi.spyOn(lifecycleJournal, 'finishLocalLifecycle').mockRejectedValueOnce(new Error('Interrupted before lifecycle commit'));
    try { await expect(invoke('design_mutate_topology', deletion)).rejects.toThrow(); }
    finally { fault.mockRestore(); }
    const recovered = await invoke('design_list_trash', { entityKind: 'page' });
    const removed = await invoke('design_mutate_topology', deletion);
    expect(await invoke('design_mutate_topology', deletion)).toEqual(removed);
    const trash = await invoke('design_list_trash', { entityKind: 'page' });
    expect(trash).toEqual(recovered);
    const entry = trash.items[0];
    if (!entry) throw new Error('Expected a local page in trash.');
    const restore = { trashId: entry.trashId, operationId: 'restore-local-page', expectedRevision: removed.contentRevision,
      expectedVersion: entry.version, expectedVisibilityVersion: trash.visibilityVersion };
    const restored = await invoke('design_restore_entity', restore);
    expect(await invoke('design_restore_entity', restore)).toEqual(restored);
    expect(restored.restored.map(row => row.entityId)).toContain(artboardId);
    expect(restored.contentRevision).toBe(createdPage.contentRevision);
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});
