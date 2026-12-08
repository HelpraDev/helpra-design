import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalMcp } from '../fixtures/external-mcp.js';
import { bindGitFixture, externalSyncProvider } from '../fixtures/external-sync-git.js';

const desktop = 'artboard-landing-desktop';
const mobile = 'artboard-landing-mobile';

function jobs(fx: ExternalEditorFixture) {
  const db = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database), { readOnly: true });
  try { return db.prepare('SELECT i.op_id AS operationId, j.state FROM git_jobs j JOIN source_intents i ON i.id = j.intent_id ORDER BY j.sequence').all(); }
  finally { db.close(); }
}

test('assigns statuses and archives entities outside Git and recovers a scoped MCP reset with the source receipt', async () => {
  const provider = await externalSyncProvider();
  const fx = await externalEditorFixture({ integrationNetwork: provider.network, tls: true });
  try {
    const remote = await provider.seed(10, fx, fx.a, 'design');
    await bindGitFixture(fx);
    const initial = await remote.head();
    const { headers } = await fx.session('designer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const get = () => fx.success('design_get_artboard_workflow', { ...copy, artboardIds: [desktop, mobile] }, headers);
    const approve = async (operationId: string) => {
      const status = await get();
      return fx.success('design_set_artboard_workflow', { ...copy, operationId, artboardIds: [desktop, mobile], statusId: 'approved',
        expectedRevision: status.contentRevision, expectedReviewRevision: status.reviewRevision, expectedWorkflowVersion: status.workflowVersion }, headers);
    };
    const approved = await approve('review-before-edit');
    const deletion = { ...copy, operationId: 'archive-admin', expectedRevision: approved.contentRevision,
      kind: 'delete', entity: 'canvas', id: 'canvas-admin' };
    await fx.success('design_mutate_topology', deletion, headers);
    const trash = await fx.success('design_list_trash', { ...copy, entityKind: 'canvas' }, headers);
    const entry = trash.items[0];
    if (!entry) throw new Error('Expected a canvas in the trash.');
    await fx.success('design_restore_entity', { ...copy, operationId: 'restore-admin', trashId: entry.trashId,
      expectedVisibilityVersion: trash.visibilityVersion, expectedVersion: entry.version, expectedRevision: approved.contentRevision }, headers);
    await fx.success('design_mutate_topology', { ...deletion, operationId: 'archive-admin-again' }, headers);
    expect(jobs(fx)).toEqual([]);
    expect(await remote.head()).toBe(initial);
    const edit = { ...copy, artboardId: desktop, expectedRevision: approved.contentRevision,
      isReference: true, operationId: 'mcp-review-impact', referenceNote: 'Scope this change to the selected layout' };
    const mcp = await externalMcp(fx, 'designer');
    const gitSync = fx.store.gitSync.bind(fx.store);
    fx.store.gitSync = async command => {
      if (command.action === 'finishIntent') throw new Error('Interrupted after writing the durable source receipt');
      return gitSync(command);
    };
    expect((await mcp.call('design_set_artboard_reference', edit)).ok).toBe(false);
    expect(jobs(fx)).toEqual([]);
    await fx.restart();
    const recovered = await get();
    expect(recovered.contentRevision).not.toBe(approved.contentRevision);
    expect(recovered.items.map(row => [row.artboardId, row.statusId])).toEqual([[desktop, 'in_progress'], [mobile, 'approved']]);
    const history = await fx.success('design_list_project_events', { ...copy, entityId: desktop, actions: ['artboard_status_changed'] }, headers);
    expect(history.items[0]).toMatchObject({ operationId: edit.operationId, actorId: fx.memberIds.designer,
      actorKind: 'agent', channel: 'mcp', from: { statusId: 'approved' }, to: { statusId: 'in_progress' } });
    const renewed = await approve('review-after-edit');
    const resumed = await externalMcp(fx, 'designer');
    expect((await resumed.call('design_set_artboard_reference', edit)).ok).toBe(true);
    expect((await get()).reviewRevision).toBe(renewed.reviewRevision);
    await expect.poll(() => jobs(fx), { timeout: 20_000, interval: 150 }).toEqual([{ operationId: edit.operationId, state: 'synced' }]);
    expect(await remote.git('rev-list', '--count', initial + '..main')).toBe('1');
    expect(await remote.git('diff', '--name-only', initial, 'main')).toBe('design/canvases/landing/pages/main/artboards/desktop/artboard.json');
    expect(await remote.git('show', 'main:design/src/admin.html')).toBe((await readFile(path.join(fx.a.rootPath, 'src/admin.html'), 'utf8')).trim());
  } finally {
    try { await fx.close(); } finally { await provider.close(); }
  }
});
