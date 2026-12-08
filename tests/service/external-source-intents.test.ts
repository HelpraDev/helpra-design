import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { duplicateArtboardInputSchema } from '../../src/contracts/artboard-topology.js';
import { artboardSchema, pageSchema } from '../../src/contracts/project.js';
import { duplicateArtboard } from '../../src/project/artboard-operations.js';
import { hashBytes } from '../../src/project/paths.js';
import { sourceReceiptRecord } from '../../src/project/transactions.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { errorCode } from '../fixtures/external-account.js';
import { bindGitFixture, externalSyncProvider, gitFixtureCommand } from '../fixtures/external-sync-git.js';

const boardId = 'artboard-landing-desktop';
const boardPath = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
const pagePath = 'canvases/landing/pages/main/page.json';
const wait = { timeout: 20_000, interval: 150 };
const localApproval = { status: 'approved', note: 'Review data stays on the server', updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'Local reviewer' };

test('records authoritative source intents and emits only verified portable source', async () => {
  const provider = await externalSyncProvider();
  const fx = await externalEditorFixture({ integrationNetwork: provider.network, tls: true });
  const root = fx.a.rootPath;
  try {
    const board = artboardSchema.parse(JSON.parse(await readFile(path.join(root, boardPath), 'utf8')) as unknown);
    await writeFile(path.join(root, boardPath), JSON.stringify({ ...board, approval: localApproval }));
    const remote = await provider.seed(10, fx, fx.a, 'design');
    const binding = await bindGitFixture(fx);
    const initial = await remote.head();
    await gitFixtureCommand(root, 'init', '--initial-branch=main');
    await writeFile(path.join(root, 'unrelated.txt'), 'Already staged on the VPS');
    await gitFixtureCommand(root, 'add', '--', 'unrelated.txt');
    await writeFile(path.join(root, 'scratch.log'), 'Transient log');

    const workingCopyId = fx.a.workingCopyId;
    const { headers } = await fx.session('designer');
    const before = await fx.editor.workspace.revision(workingCopyId);
    const rendered = await fx.success('design_render', { workingCopyId, artboardId: boardId }, headers);
    await fx.success('design_create_comment', { workingCopyId, observed: { renderId: rendered.renderId,
      contentRevision: rendered.contentRevision, theme: rendered.theme, scenario: rendered.scenario, viewport: rendered.viewport, scroll: { x: 0, y: 0 } },
    target: { kind: 'node', projectId: fx.a.projectId, artboardId: boardId, nodeId: 'landing-cta' }, body: 'Only a comment' }, headers);
    const view = { workingCopyId, camera: { x: 10, y: 20, zoom: 1 }, selectedIds: [boardId, 'canvas-landing'] };
    await fx.success('design_save_ui_state', view, headers);
    const saved = (await fx.success('design_list_projects', {}, headers)).projects.find(entry => entry.workingCopyId === workingCopyId);
    expect(saved?.uiState?.selectedIds).toEqual(view.selectedIds);
    expect((await fx.op('design_save_ui_state', { ...view, selectedIds: ['missing-canvas'] }, headers)).status).toBe(404);
    await fx.store.access({ action: 'setMembership', projectKey: fx.a.projectKey, userId: fx.memberIds.developer,
      expectedVersion: 1, overrideRole: 'client', actorId: fx.memberIds.admin });
    expect(await remote.head()).toBe(initial);
    expect((await binding.status()).binding?.pending).toBe(0);

    const noop = { workingCopyId, operationId: 'zero-delta', expectedRevision: before.contentRevision, changeScope: { kind: 'project' },
      changes: [{ path: 'src/landing.html', expectedHash: before.files.find(file => file.path === 'src/landing.html')?.hash,
        content: await readFile(path.join(root, 'src/landing.html'), 'utf8') }] };
    expect((await fx.success('design_apply_changes', noop, headers)).contentRevision).toBe(before.contentRevision);
    const noQueue = await binding.status();
    expect(noQueue.binding).toMatchObject({ pending: 0, sync: 'waiting' });

    const raw = async (file: string, content: string | null, operationId: string) => fx.op('design_apply_changes', {
      workingCopyId, operationId, expectedRevision: before.contentRevision, changeScope: { kind: 'project' },
      changes: [{ path: file, content, expectedHash: before.files.find(member => member.path === file)?.hash ?? null }],
    }, headers);
    expect(errorCode(await raw('src/landing.html', null, 'generic-removal'))).toBe('forbidden');
    expect(errorCode(await raw('src/sessions.sqlite-wal', 'unsafe local data', 'state-bypass'))).toBe('git_source_paths');
    const page = pageSchema.parse(JSON.parse(await readFile(path.join(root, pagePath), 'utf8')) as unknown);
    expect(errorCode(await raw(pagePath, JSON.stringify({ ...page, name: 'Mixed change', artboardPaths: page.artboardPaths.slice(1) }), 'mixed-removal')))
      .toBe('split_source_and_lifecycle');
    expect(errorCode(await raw(boardPath, JSON.stringify({ ...board, approval: { ...localApproval, status: 'needs_rework' } }), 'status-bypass'))).toBe('forbidden');
    expect((await fx.op('design_set_artboard_approval', { workingCopyId, artboardId: boardId, status: 'needs_rework' }, binding.headers)).status).toBe(428);
    expect((await fx.editor.workspace.revision(workingCopyId)).contentRevision).toBe(before.contentRevision);

    const edits = await Promise.all(['src/landing.html', 'components/button/button.js', 'design-system/tokens/semantic.light.tokens.json'].map(async file => {
      const previous = await readFile(path.join(root, file), 'utf8');
      const suffix = file.endsWith('.json') ? '\n ' : file.endsWith('.js') ? '\n/* Shared source */' : '\n<!-- Authored HTML -->';
      return { path: file, content: previous + suffix, expectedHash: hashBytes(previous) };
    }));
    const css = { path: 'src/shared.css', content: '.fixture { color: var(--copper); }', expectedHash: null };
    const input = { workingCopyId, operationId: 'source-files', expectedRevision: before.contentRevision,
      changeScope: { kind: 'project' }, changes: [...edits, css] };
    const [firstWriter, competing] = await Promise.all([
      fx.op('design_apply_changes', input, headers),
      fx.op('design_apply_changes', { ...input, operationId: 'competing-source' }, binding.headers),
    ]);
    expect([firstWriter.status, competing.status].sort()).toEqual([200, 409]);
    const selectedId = firstWriter.status === 200 ? input.operationId : 'competing-source';
    const first = await fx.success('design_apply_changes', { ...input, operationId: selectedId }, firstWriter.status === 200 ? headers : binding.headers);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><circle cx="6" cy="6" r="5"/></svg>';
    const asset = await fx.success('design_upload_asset', { target: { kind: 'project', workingCopyId, assetPath: 'assets/shared.svg' },
      operationId: 'shared-asset', expectedRevision: first.contentRevision, mimeType: 'image/svg+xml', base64: Buffer.from(svg).toString('base64'),
    }, headers);
    if (!('contentRevision' in asset)) throw new Error('Expected a project asset receipt.');
    const appearance = await fx.success('design_set_artboard_appearance', { workingCopyId, artboardId: boardId,
      expectedRevision: asset.contentRevision, operationId: 'board-geometry', borderRadius: 8,
    }, headers);
    const topology = await fx.success('design_rename_canvas', { workingCopyId, canvasId: 'canvas-landing', expectedRevision: appearance.contentRevision,
      operationId: 'rename-canvas', name: 'Revised landing',
    }, headers);
    await fx.success('design_mutate_annotation', { workingCopyId, pageId: 'page-landing', expectedRevision: topology.contentRevision,
      operationId: 'page-note', kind: 'create', value: { kind: 'note', text: 'A local canvas note', position: { x: 20, y: 30 },
        width: 120, fontSize: 13, weight: 400, italic: false, textColor: '#333333', noteFill: '#ffffff' },
    }, headers);

    await expect.poll(async () => (await binding.status()).binding?.sync, wait).toBe('synced');
    const commits = (await remote.git('rev-list', '--reverse', initial + '..main')).split('\n');
    const batches = [[...edits.map(edit => edit.path), css.path], ['assets/shared.svg'], [boardPath], ['canvases/landing/canvas.json']];
    expect(commits).toHaveLength(batches.length);
    for (const [index, commit] of commits.entries()) {
      const files = (await remote.git('diff-tree', '--no-commit-id', '--name-only', '-r', commit)).split('\n');
      expect(files).toEqual(batches[index]?.map(file => 'design/' + file).sort());
    }
    expect(await remote.git('show', 'main:design/assets/shared.svg')).toBe(svg);
    const pushedBoard = await remote.git('show', 'main:design/' + boardPath);
    expect(pushedBoard).not.toContain('approval');
    expect(JSON.parse(pushedBoard)).toMatchObject({ borderRadius: 8 });
    expect(await readFile(path.join(root, boardPath), 'utf8')).toContain(localApproval.note);
    expect(await remote.git('show', 'main:design/' + pagePath)).not.toContain('A local canvas note');
    expect(await gitFixtureCommand(root, 'diff', '--cached', '--name-only')).toBe('unrelated.txt');
    expect(await remote.git('log', '--all', '-p', initial + '..main')).not.toMatch(/Transient log|Only a comment|Already staged/);
    const database = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database), { readOnly: true });
    try {
      const intent = database.prepare('SELECT * FROM source_intents WHERE project_key = ? AND op_id = ?').get(fx.a.projectKey, selectedId);
      expect(intent).toMatchObject({ state: 'applied', result_revision: first.contentRevision, base_revision: before.contentRevision,
        request_hash: expect.stringMatching(/^sha256:/), actor_id: firstWriter.status === 200 ? fx.memberIds.designer : fx.memberIds.admin });
      expect(JSON.parse(String(intent?.manifest_of_paths))).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: css.path, beforeHash: null, afterHash: hashBytes(css.content), snapshotHash: hashBytes(css.content) }),
      ]));
      expect(database.prepare('SELECT count(*) AS n FROM git_jobs').get()?.n).toBe(4);
      expect(database.prepare("SELECT count(*) AS n FROM project_events WHERE action = 'project_sources_saved'").get()?.n).toBe(4);
    } finally { database.close(); }
  } finally {
    try { await fx.close(); } finally { await provider.close(); }
  }
});

test('replays an artboard duplicate saved by the legacy writer and rejects changed input', async () => {
  const fx = await externalEditorFixture();
  try {
    const input = { workingCopyId: fx.a.workingCopyId, operationId: 'legacy-duplicate',
      expectedRevision: fx.a.contentRevision, sourceArtboardId: boardId, name: 'Legacy duplicate' };
    const legacy = await duplicateArtboard(fx.editor.workspace, duplicateArtboardInputSchema.parse(input));
    const receipt = await sourceReceiptRecord(fx.a.rootPath, input.operationId);
    expect(receipt?.result.contentRevision).toBe(legacy.contentRevision);
    expect(receipt?.evidence).toBeUndefined();
    const duplicatePath = legacy.changedPaths.find(file => file.endsWith('/' + legacy.artboardId + '/artboard.json'));
    if (!duplicatePath) throw new Error('The legacy writer did not create the duplicate descriptor.');
    const descriptor = await readFile(path.join(fx.a.rootPath, duplicatePath), 'utf8');
    expect(artboardSchema.parse(JSON.parse(descriptor) as unknown).approval?.status).toBe('in_progress');

    const { headers } = await fx.session('designer');
    expect(await fx.success('design_duplicate_artboard', input, headers)).toMatchObject({
      artboardId: legacy.artboardId, previousRevision: legacy.previousRevision, contentRevision: legacy.contentRevision,
    });
    expect(errorCode(await fx.op('design_duplicate_artboard', { ...input, name: 'Different duplicate' }, headers)))
      .toBe('operation_conflict');
    expect((await fx.editor.workspace.revision(input.workingCopyId)).contentRevision).toBe(legacy.contentRevision);
    expect(await readFile(path.join(fx.a.rootPath, duplicatePath), 'utf8')).toBe(descriptor);
    expect(await fx.store.gitSync({ action: 'readIntent', projectKey: fx.a.projectKey, opId: input.operationId })).toBeNull();
  } finally { await fx.close(); }
});
