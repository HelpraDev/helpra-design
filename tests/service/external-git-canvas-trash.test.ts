import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect, test } from 'vitest';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { errorCode } from '../fixtures/external-account.js';
import { externalGitCanvasFixture, gitCanvasId } from '../fixtures/external-git-canvas.js';

test.each(['synced', 'conflict'] as const)('moves a canvas to external Trash with Git status %s', async state => {
  const { fx, headers, project, status, head, close } = await externalGitCanvasFixture(state);
  try {
    const remoteHead = await head();
    const copy = { workingCopyId: project.workingCopyId };
    const summary = await fx.success('design_get_context', { ...copy, detail: 'summary' }, headers);
    const request = { ...copy, expectedRevision: summary.contentRevision, operationId: 'trash-git-canvas',
      kind: 'delete', entity: 'canvas', id: gitCanvasId };
    const invalid = await fx.op('design_mutate_topology', { ...request, authorType: 'agent' }, headers);
    expect(invalid.status).toBe(400);
    expect(errorCode(invalid)).toBe('invalid_input');
    const deletion = await fx.op('design_mutate_topology', request, headers);
    expect(deletion.status, deletion.body).toBe(200);
    expect(JSON.parse(deletion.body)).toMatchObject({ ok: true, data: { contentRevision: summary.contentRevision, changedPaths: [] } });
    const trash = await fx.success('design_list_trash', { ...copy, entityKind: 'canvas' }, headers);
    expect(trash.items).toMatchObject([{ entityId: gitCanvasId }]);
    const topology = await fx.success('design_get_context', { ...copy, detail: 'topology' }, headers);
    expect(topology.topology?.canvases.map(({ value }) => value.id)).not.toContain(gitCanvasId);
    expect(topology.contentRevision).toBe(summary.contentRevision);
    expect(await head()).toBe(remoteHead);
    expect(await status()).toMatchObject({ status: state, lastErrorCode: state === 'conflict' ? 'git_non_fast_forward_conflict' : null });
    const db = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database), { readOnly: true });
    try {
      expect(db.prepare('SELECT count(*) AS intents FROM source_intents').get()).toEqual({ intents: 0 });
      expect(db.prepare('SELECT count(*) AS jobs FROM git_jobs').get()).toEqual({ jobs: 0 });
    } finally { db.close(); }
  } finally { await close(); }
});
