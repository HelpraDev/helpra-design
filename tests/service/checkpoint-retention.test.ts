import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createDemoProject } from '../../src/project/index.js';
import { withCheckpointDirectories, registeredDirectoryIdentity } from '../../src/project/checkpoint-directories.js';
import { withSnapshotReadScope } from '../../src/project/snapshot-read-scope.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { externalMcp } from '../fixtures/external-mcp.js';
import { withLocalWorkflow } from '../../src/project/workflow/local-store.js';
import { statusFor } from '../../src/service/results.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { readSnapshotTopology } from '../../src/project/snapshot-topology.js';
import { SNAPSHOT_LEASE_MS } from '../../src/project/snapshot-retention.js';
import { activeReviewRevisions } from '../../src/project/snapshot-review-retention.js';
import { createService } from '../../src/service/index.js';
import { checkpointReview, listReviewMembers } from '../../src/source-export/review-checkpoint.js';
import { unlimitedExportBudget } from './source-export-fixture.js';

vi.mock('node:fs/promises', { spy: true });
afterEach(() => vi.restoreAllMocks());

const human = { kind: 'human', trustedLocal: true } as const;
const artboardId = 'artboard-landing-desktop';
const mib = 1024 * 1024;
const matchesFile = (actual: unknown, expected: string) => String(actual).endsWith(expected.split('/.system/history')[1]!);

async function fixture() {
  const directory = await fs.mkdtemp(join(tmpdir(), 'helpra-checkpoint-retention-'));
  const root = join(directory, 'project');
  await createDemoProject(root);
  const service = await createService({ stateDir: join(directory, 'state'), controlPort: 0, previewPort: 0 });
  const { workspace, operations } = service;
  const { workingCopyId, projectId } = await workspace.openProject({ rootPath: root });
  const history = async () => (await fs.readdir(join(root, '.system/history'))).filter(name => /^[a-f0-9]{64}$/.test(name));
  const change = async () => {
    await fs.writeFile(join(root, 'src', 'rotation-fixture.html'), `<p>${randomUUID()}</p>`);
    return (await workspace.revision(workingCopyId)).contentRevision;
  };
  const save = async (contentRevision: string, automatic = true) => {
    await workspace.ensureSnapshot(workingCopyId, contentRevision, { automatic });
    return contentRevision;
  };
  const saveRecent = async (count: number) => {
    const revisions: string[] = [];
    for (let index = 0; index < count; index++) revisions.push(await save(await change()));
    return revisions;
  };
  return { directory, root, service, workspace, operations, history, change, save, saveRecent, workingCopyId, projectId, close: async () => {
    await service.close();
    await fs.rm(directory, { recursive: true, force: true });
  } };
}

test('rotates the oldest automatic checkpoints and preserves manual snapshots, review evidence and active cursors', async () => {
  const project = await fixture();
  const { operations, workspace, workingCopyId, projectId, change, save, history } = project;
  try {
    const manual = await save(await change(), false);
    const promoted = await save(await change());
    await save(promoted, false);
    const approval = await save(await change());
    expect(await operations.execute('design_set_artboard_approval', {
      workingCopyId, artboardId, status: 'pending_approval', expectedRevision: approval,
    }, human)).toMatchObject({ ok: true });

    const observed = await change();
    const rendered = await operations.execute('design_render', { workingCopyId, artboardId, contentRevision: observed }, human);
    if (!rendered.ok) throw new Error(rendered.error.message);
    const { renderId, theme, scenario, viewport } = rendered.data;
    expect(await operations.execute('design_create_comment', {
      workingCopyId, submissionId: randomUUID(), body: 'Keep the reviewed revision.',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { contentRevision: observed, renderId, theme, scenario, viewport, scroll: { x: 0, y: 0 } },
    }, human)).toMatchObject({ ok: true });

    const active = await save(await change());
    const first = await operations.execute('design_get_context', { workingCopyId, detail: 'topology', limit: 1 }, human);
    if (!first.ok || !first.data.nextCursor) throw new Error('Missing fixture topology continuation');
    expect(first.data.contentRevision).toBe(active);

    const automatic: string[] = [];
    for (let index = 0; index < 22; index++) automatic.push(await save(await change()));
    const protectedRevisions = [manual, promoted, approval, observed, active];
    expect((await history()).sort()).toEqual([...protectedRevisions, ...automatic.slice(-20)].map(revision => revision.slice(7)).sort());
    for (const revision of protectedRevisions) await expect(workspace.getSnapshot(workingCopyId, revision)).resolves.toMatchObject({ contentRevision: revision });
    expect(await operations.execute('design_get_context', { workingCopyId, detail: 'topology', cursor: first.data.nextCursor }, human))
      .toMatchObject({ ok: true, data: { contentRevision: active } });

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + SNAPSHOT_LEASE_MS + 1);
    const next = await save(await change());
    expect((await history()).sort()).toEqual([manual, promoted, approval, observed, ...automatic.slice(-19), next]
      .map(revision => revision.slice(7)).sort());
    expect(await operations.execute('design_get_context', { workingCopyId, detail: 'topology', cursor: first.data.nextCursor }, human))
      .toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  } finally { vi.restoreAllMocks(); await project.close(); }
});

test('admits a new checkpoint by rotating the oldest files to satisfy the byte budget', async () => {
  const project = await fixture();
  try {
    const oldest = await project.save(await project.change());
    const newer = await project.save(await project.change());
    const recent = await project.saveRecent(14);
    const oldFile = join(project.root, historyPrefix(oldest), 'files', 'src', 'rotation-fixture.html');
    const newFile = join(project.root, historyPrefix(newer), 'files', 'src', 'rotation-fixture.html');
    const actual = await vi.importActual<typeof fs>('node:fs/promises');
    vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const info = await actual.lstat(file, options);
      return !options && [oldFile, newFile].some(item => matchesFile(file, item)) ? Object.assign(info, { blocks: 250 * mib / 512 }) : info;
    });
    const next = await project.save(await project.change());
    expect((await project.history()).sort()).toEqual([newer, ...recent, next].map(revision => revision.slice(7)).sort());
    await expect(project.workspace.getSnapshot(project.workingCopyId, oldest)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    expect(await fs.readdir(join(project.root, '.system/history'))).not.toContainEqual(expect.stringMatching(/^pending-retired-/));
  } finally { vi.restoreAllMocks(); await project.close(); }
});

test('continues rolling snapshots for a project averaging 40 MiB per checkpoint', async () => {
  const project = await fixture();
  try {
    const recent = await project.saveRecent(16);
    const oldMembers = recent.map(revision => join(project.root, historyPrefix(revision), 'files/src/rotation-fixture.html'));
    const actual = await vi.importActual<typeof fs>('node:fs/promises');
    vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const info = await actual.lstat(file, options);
      return !options && oldMembers.some(member => matchesFile(file, member))
        ? Object.assign(info, { blocks: 40 * mib / 512 }) : info;
    });
    const source = join(project.root, 'src', 'large-project.html');
    await fs.writeFile(source, Buffer.alloc(40 * mib, 32));
    const next = await project.save(await project.change());
    const newest = await project.save(await project.change());
    expect((await project.history()).sort()).toEqual([...recent, next, newest].slice(-11).map(revision => revision.slice(7)).sort());
    await expect(project.workspace.getSnapshot(project.workingCopyId, recent[0]!)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  } finally { vi.restoreAllMocks(); await project.close(); }
}, 60_000);

test('rotates legacy snapshots held only by resolved discussions and keeps the discussion readable', async () => {
  const project = await fixture();
  const { operations, workspace, workingCopyId, projectId, change, save, root } = project;
  try {
    const discussion = async (body: string, resolved: boolean) => {
      const contentRevision = await save(await change());
      const rendered = await operations.execute('design_render', { workingCopyId, artboardId, contentRevision }, human);
      if (!rendered.ok) throw new Error(rendered.error.message);
      const { renderId, theme, scenario, viewport } = rendered.data;
      const created = await operations.execute('design_create_comment', {
        workingCopyId, submissionId: randomUUID(), body,
        target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
        observed: { contentRevision, renderId, theme, scenario, viewport, scroll: { x: 0, y: 0 } },
      }, human);
      if (!created.ok) throw new Error(created.error.message);
      if (resolved) {
        const closed = await operations.execute('design_set_comment_status', {
          workingCopyId, threadId: created.data.id, expectedThreadVersion: created.data.threadVersion, status: 'resolved',
        }, human);
        if (!closed.ok) throw new Error(closed.error.message);
        await fs.writeFile(join(root, '.system/review/threads', closed.data.id + '.json'), JSON.stringify({
          ...closed.data, originalCapturePending: true,
        }));
      }
      await fs.unlink(join(root, historyPrefix(contentRevision), 'automatic-checkpoint.json'));
      return { id: created.data.id, contentRevision, body };
    };
    const archived = await discussion('Review is complete', true);
    const active = await discussion('Review is still open', false);
    const recent = await project.saveRecent(15);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + SNAPSHOT_LEASE_MS + 1);
    const oldFile = join(root, historyPrefix(archived.contentRevision), 'files', 'src', 'rotation-fixture.html');
    const actual = await vi.importActual<typeof fs>('node:fs/promises');
    vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const info = await actual.lstat(file, options);
      return !options && matchesFile(file, oldFile) ? Object.assign(info, { blocks: 513 * mib / 512 }) : info;
    });
    const before = await change();
    const topology = await operations.execute('design_get_context', { workingCopyId, detail: 'topology', limit: 1 }, human);
    expect(topology).toMatchObject({ ok: true, data: { contentRevision: before, topologyIncomplete: true } });
    await expect(save(before)).resolves.toBe(before);
    await expect(workspace.getSnapshot(workingCopyId, archived.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await expect(workspace.getSnapshot(workingCopyId, active.contentRevision)).resolves.toMatchObject({ contentRevision: active.contentRevision });
    expect(await operations.execute('design_list_comments', { workingCopyId, threadId: archived.id }, human))
      .toMatchObject({ ok: true, data: { threads: [{ thread: { id: archived.id, status: 'resolved', messages: [{ body: archived.body }] } }] } });
    expect(await operations.execute('design_get_comment_evidence', { workingCopyId, threadId: archived.id }, human))
      .toMatchObject({ ok: true, data: { diffStatus: 'not-addressed',
        warnings: expect.arrayContaining([expect.objectContaining({ code: 'original_capture_unavailable' })]) } });
    const stage = await fs.mkdtemp(join(root, '.system/local/review-export-'));
    const exported = await checkpointReview(root, stage, await listReviewMembers(root), [active.contentRevision, ...recent, before], projectId, unlimitedExportBudget);
    expect(exported.threads).toEqual(expect.arrayContaining([expect.objectContaining({ id: archived.id })]));
    const storedPath = join(root, '.system/review/threads', archived.id + '.json');
    const archivedBytes = await fs.readFile(storedPath, 'utf8');
    await fs.writeFile(storedPath, JSON.stringify({ ...JSON.parse(archivedBytes), status: 'open' }));
    const invalidStage = await fs.mkdtemp(join(root, '.system/local/review-export-invalid-'));
    await expect(checkpointReview(root, invalidStage, await listReviewMembers(root), [active.contentRevision, ...recent, before],
      projectId, unlimitedExportBudget)).rejects.toMatchObject({ code: 'export_corrupt' });
    await fs.writeFile(storedPath, archivedBytes);
    const original = await operations.execute('design_screenshot_comment', { workingCopyId, threadId: archived.id, mode: 'original' }, human);
    expect(original).toMatchObject({ ok: false, error: { code: 'original_capture_unavailable' } });
    expect(statusFor('original_capture_unavailable')).toBe(404);
    const read = await operations.execute('design_list_comments', { workingCopyId, threadId: archived.id }, human);
    if (!read.ok) throw new Error(read.error.code);
    const version = read.data.threads[0]?.thread.threadVersion;
    const reopened = await operations.execute('design_set_comment_status', {
      workingCopyId, threadId: archived.id, expectedThreadVersion: version, status: 'open',
    }, human);
    expect(reopened).toMatchObject({ ok: true, data: { status: 'open', retiredSourceRevisions: [archived.contentRevision] } });
    const reopenedStage = await fs.mkdtemp(join(root, '.system/local/review-export-reopened-'));
    await expect(checkpointReview(root, reopenedStage, await listReviewMembers(root), [active.contentRevision, ...recent, before],
      projectId, unlimitedExportBudget)).resolves.toMatchObject({ threads: expect.arrayContaining([expect.objectContaining({ id: archived.id })]) });
  } finally { vi.restoreAllMocks(); await project.close(); }
});

test('protects the source revision of an active workflow assignment until the status is cleared', async () => {
  const project = await fixture();
  const { operations, workingCopyId, root, workspace, change, save } = project;
  const artboardIds = [artboardId];
  try {
    const approved = await save(await change());
    const assign = async (statusId: 'approved' | null) => {
      const workflow = await operations.execute('design_get_artboard_workflow', { workingCopyId }, human);
      if (!workflow.ok) throw new Error(workflow.error.message);
      const { contentRevision, reviewRevision, workflowVersion } = workflow.data;
      const result = await operations.execute('design_set_artboard_workflow', {
        workingCopyId, artboardIds, statusId, operationId: randomUUID(), expectedRevision: contentRevision,
        expectedReviewRevision: reviewRevision, expectedWorkflowVersion: workflowVersion,
      }, human);
      expect(result).toMatchObject({ ok: true });
    };
    await assign('approved');
    await project.saveRecent(15);
    const approvedFile = join(root, historyPrefix(approved), 'files', 'src', 'rotation-fixture.html');
    const actual = await vi.importActual<typeof fs>('node:fs/promises');
    vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const info = await actual.lstat(file, options);
      return !options && matchesFile(file, approvedFile) ? Object.assign(info, { blocks: 513 * mib / 512 }) : info;
    });
    const current = await change();
    await expect(save(current)).rejects.toMatchObject({ code: 'export_storage_busy' });
    await expect(workspace.getSnapshot(workingCopyId, approved)).resolves.toMatchObject({ contentRevision: approved });
    await assign(null);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + SNAPSHOT_LEASE_MS + 1);
    await expect(save(current)).resolves.toBe(current);
    await expect(workspace.getSnapshot(workingCopyId, approved)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  } finally { vi.restoreAllMocks(); await project.close(); }
});

test('transaction rollback snapshots survive rotation after their last manual use', async () => {
  const project = await fixture();
  const { operations, root, workingCopyId, workspace, change, save } = project;
  try {
    const before = await save(await change());
    const applied = await operations.execute('design_apply_changes', {
      workingCopyId, operationId: randomUUID(), expectedRevision: before, changeScope: { kind: 'project' },
      changes: [{ path: 'src/rollback-fixture.html', expectedHash: null, content: '<p>Transaction output</p>' }],
    }, human);
    if (!applied.ok) throw new Error(applied.error.message);
    const after = applied.data.afterSnapshot;
    // Simulate both formats written before provenance and explicit checkpoint pins existed.
    await fs.rm(join(root, historyPrefix(before), 'automatic-checkpoint.json'), { force: true });
    await fs.rm(join(root, historyPrefix(before), 'rollback-checkpoint.json'), { force: true });
    await fs.rm(join(root, '.system/local/checkpoint-pins', before.slice(7)), { force: true });
    await fs.rm(join(root, historyPrefix(after), 'rollback-checkpoint.json'), { force: true });
    const later = (await project.saveRecent(22)).at(-1)!;
    expect(await operations.execute('design_restore_snapshot', { workingCopyId, snapshotRevision: after, expectedRevision: later }, human))
      .toMatchObject({ ok: true, data: { contentRevision: after } });
    await expect(workspace.getSnapshot(workingCopyId, before)).resolves.toMatchObject({ contentRevision: before });
  } finally { await project.close(); }
}, 45_000);

test('reopening a saved working copy independently rotates old history in the background', async () => {
  const project = await fixture();
  const { root, directory } = project;
  let reopened: Awaited<ReturnType<typeof createService>> | undefined;
  try {
    const [oldest, ...recent] = await project.saveRecent(4);
    const current = recent.at(-1)!;
    await project.workspace.close();
    const filename = join(root, historyPrefix(oldest!), 'files/legacy-allocation.bin');
    const data = Buffer.alloc(mib, 0x3a);
    const file = await fs.open(filename, 'wx');
    try { for (let index = 0; index < 513; index++) await file.writeFile(data); }
    finally { await file.close(); }
    reopened = await createService({ stateDir: join(directory, 'another-state'), controlPort: 0, previewPort: 0 });
    const opened = await reopened.workspace.openProject({ rootPath: root });
    expect(opened.contentRevision).toBe(current);
    expect(await reopened.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId, detail: 'topology', limit: 1,
    }, human)).toMatchObject({ ok: true, data: { contentRevision: current } });
    await vi.waitFor(async () => {
      const names = await fs.readdir(join(root, '.system/history'));
      expect(names).not.toContain(oldest!.slice(7));
      expect(names.some(name => name.startsWith('pending-') && name.includes(oldest!.slice(7)))).toBe(false);
    }, { timeout: 5000 });
    expect(await project.history()).toContain(current.slice(7));
  } finally { await reopened?.close(); await project.close(); }
});

test('graph cursors extend protection and scoped historical readers survive concurrent maintenance', async () => {
  const project = await fixture();
  const { operations, root, workingCopyId, workspace, change, save } = project;
  try {
    const scoped = await save(await change());
    const graphRevision = await save(await change());
    const first = await operations.execute('design_query_graph', { workingCopyId, kind: 'artboard', limit: 1 }, human);
    if (!first.ok || !first.data.nextCursor) throw new Error('Graph fixture did not paginate');
    const deadline = Number(await fs.readFile(join(root, '.system/local/checkpoint-leases', graphRevision.slice(7)), 'utf8'));
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 3500);
    const second = await operations.execute('design_query_graph', { workingCopyId, kind: 'artboard', limit: 1, cursor: first.data.nextCursor }, human);
    expect(second).toMatchObject({ ok: true, data: { contentRevision: graphRevision, nextCursor: expect.any(String) } });
    if (!second.ok || !second.data.nextCursor) throw new Error('Second graph cursor is missing');
    const renewed = Number(await fs.readFile(join(root, '.system/local/checkpoint-leases', graphRevision.slice(7)), 'utf8'));
    expect(renewed).toBeGreaterThan(deadline);
    vi.mocked(Date.now).mockReturnValue(deadline + 1);
    await withSnapshotReadScope(async () => {
      const reader = await workspace.openSnapshot(workingCopyId, scoped, { requireSaved: true });
      await fs.unlink(join(root, '.system/local/checkpoint-leases', scoped.slice(7)));
      await project.saveRecent(22);
      expect(await reader.readFile('src/rotation-fixture.html')).toMatchObject({ content: expect.any(String) });
    });
    expect(await project.history()).toContain(graphRevision.slice(7));
    expect(await operations.execute('design_query_graph', { workingCopyId, kind: 'artboard', limit: 1, cursor: second.data.nextCursor }, human))
      .toMatchObject({ ok: true, data: { contentRevision: graphRevision } });
    await save(await change());
    expect(await project.history()).not.toContain(scoped.slice(7));
  } finally { vi.restoreAllMocks(); await project.close(); }
}, 45_000);

test.each(['EDQUOT', 'ENOSPC'])('saved topology still opens and paginates on %s writing cursor metadata', async code => {
  const project = await fixture();
  const { operations, workingCopyId, change, save } = project;
  try {
    const contentRevision = await save(await change());
    const actual = await vi.importActual<typeof fs>('node:fs/promises');
    const write = vi.spyOn(fs, 'open').mockImplementation(async (file, ...args) => {
      if (args[0] === 'wx' && String(file).startsWith(project.root + '/.system/local/checkpoint-leases/')) {
        throw Object.assign(new Error('no disk quota'), { code });
      }
      return actual.open(file, ...args);
    });
    const result = await operations.execute('design_get_context', { workingCopyId, detail: 'topology', limit: 1 }, human);
    expect(write.mock.calls.some(([file, flags]) => flags === 'wx' && String(file).includes('/checkpoint-leases/'))).toBe(true);
    expect(result).toMatchObject({ ok: true, data: { contentRevision, topologyIncomplete: true,
      warnings: expect.arrayContaining([expect.objectContaining({ code: 'checkpoint_unavailable' })]) } });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.data.nextCursor).toBeUndefined();
    const editorPage = (token: string) => fetch(project.service.controlOrigin + '/api/editor/topology', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workingCopyId, contentRevision, offset: 1 }),
    });
    expect((await editorPage(project.service.agentToken)).status).toBe(403);
    const response = await editorPage(project.service.token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, data: { contentRevision,
      topology: { canvases: expect.arrayContaining([expect.anything()]), artboards: expect.arrayContaining([expect.anything()]) } } });
  } finally { vi.restoreAllMocks(); await project.close(); }
});

test('refreshes free space after physically deleting an old checkpoint before staging its replacement', async () => {
  const project = await fixture();
  try {
    const oldest = await project.save(await project.change());
    const oldPath = join(project.root, historyPrefix(oldest));
    const actual = await vi.importActual<typeof fs>('node:fs/promises');
    const volume = await actual.statfs(project.root);
    const space = vi.spyOn(fs, 'statfs').mockImplementation(async root => {
      if (root !== project.root) return actual.statfs(root);
      const allocated = await actual.lstat(oldPath).then(() => true, () => false);
      return { ...volume, bavail: allocated ? Math.floor((64 * mib - 4096) / volume.bsize) : volume.bavail };
    });
    const current = await project.save(await project.change());
    expect(await project.history()).not.toContain(oldest.slice(7));
    expect(await project.history()).toContain(current.slice(7));
    expect(space.mock.calls.filter(([path]) => path === project.root).length).toBeGreaterThanOrEqual(3);
  } finally { vi.restoreAllMocks(); await project.close(); }
});

test('directory identity rejects replacing a registered root or its history while cleanup is queued', async () => {
  const base = await fs.mkdtemp(join(tmpdir(), 'helpra-checkpoint-identity-'));
  const root = join(base, 'project'), backup = join(base, 'original');
  const history = join(root, '.system', 'history'), movedHistory = join(root, '.system', 'original');
  const name = 'a'.repeat(64);
  try {
    await fs.mkdir(join(history, name), { recursive: true });
    const expected = await registeredDirectoryIdentity(root);
    await fs.rename(root, backup);
    await fs.mkdir(join(history, name), { recursive: true });
    const sentinel = join(history, name, 'manifest.json');
    await fs.writeFile(sentinel, 'replacement project');
    await expect(withCheckpointDirectories(root, expected, async () => { throw new Error('Unexpected action'); }))
      .rejects.toMatchObject({ code: 'symlink_escape' });
    expect(await fs.readFile(sentinel, 'utf8')).toBe('replacement project');
    await fs.rename(root, join(base, 'replacement'));
    await fs.rename(backup, root);
    await withCheckpointDirectories(root, expected, async directories => {
      const identity = await directories.identity(name);
      const retired = await directories.detach(name, identity);
      await fs.rename(history, movedHistory);
      await fs.mkdir(join(history, retired), { recursive: true });
      const replacement = join(history, retired, 'sentinel');
      await fs.writeFile(replacement, 'untouched');
      await expect(directories.discard(retired, identity)).rejects.toMatchObject({ code: 'symlink_escape' });
      expect(await fs.readFile(replacement, 'utf8')).toBe('untouched');
      expect((await fs.lstat(join(movedHistory, retired))).isDirectory()).toBe(true);
    });
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

const board = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
async function embedApproval(root: string) {
  const descriptor = join(root, board);
  const contents = JSON.parse(await fs.readFile(descriptor, 'utf8')) as object;
  await fs.writeFile(descriptor, JSON.stringify({ ...contents, approval: { status: 'approved', updatedAt: new Date().toISOString() } }));
}

test('legacy approval protection retains the latest matching receipt and known per-artboard revisions', async () => {
  const project = await fixture();
  const revision = (character: string) => 'sha256:' + character.repeat(64);
  const approval = { status: 'approved', updatedAt: '2026-01-01T00:00:00.000Z' };
  const note = (artboardId: string, sequence: number, contentRevision: string, value = approval) => ({
    sequence, note: { artboardId, contentRevision, approval: value },
  });
  try {
    await fs.mkdir(join(project.root, '.system/review'), { recursive: true });
    await fs.writeFile(join(project.root, '.system/review/artboard-approvals.json'), JSON.stringify({
      approvals: { [artboardId]: approval, mobile: approval },
      checkpointRevisions: { mobile: revision('d') },
      receipts: {
        old: note(artboardId, 1, revision('a')),
        current: note(artboardId, 3, revision('b')),
        superseded: note(artboardId, 4, revision('c'), { ...approval, updatedAt: '2025-01-01T00:00:00.000Z' }),
        known: note('mobile', 5, revision('e')),
      },
    }));
    expect(await activeReviewRevisions(project.root)).toEqual(new Set([revision('b'), revision('d')]));
  } finally { await project.close(); }
});

test('local workflow import retains an active embedded approval baseline without per-artboard events', async () => {
  const project = await fixture();
  const { root, workspace, workingCopyId, change, save } = project;
  try {
    await embedApproval(root);
    const baseline = await save((await workspace.revision(workingCopyId)).contentRevision);
    const { topology } = await readSnapshotTopology(await workspace.openSnapshot(workingCopyId, baseline, { requireSaved: true }));
    await fs.rm(join(root, '.system/local/checkpoint-leases', baseline.slice(7)), { force: true });
    await withLocalWorkflow({ root, contentRevision: baseline, topology }, true, () => {});
    await project.saveRecent(22);
    expect(await project.history()).toContain(baseline.slice(7));
    await save(await change());
  } finally { await project.close(); }
}, 45_000);

test('external HTTP and MCP reject the retired editor flag, and imported approvals retain their baseline', async () => {
  const project = await externalEditorFixture({ prepareProject: embedApproval });
  const { rootPath, workingCopyId, contentRevision } = project.a;
  try {
    const { headers } = await project.session('admin');
    const request = { workingCopyId, detail: 'topology', limit: 1 };
    const rejected = await project.op('design_get_context', { ...request, topologyFallback: 'complete' }, headers);
    expect(rejected.status).toBe(400);
    const accepted = await project.success('design_get_context', request, headers);
    expect(accepted.topology).toMatchObject({ canvases: [expect.anything()], pages: [], artboards: [] });
    const mcp = await externalMcp(project, 'admin');
    const response = await mcp.call('design_get_context', { ...request, topologyFallback: 'complete' });
    expect(JSON.stringify(response)).toContain('invalid_input');
    await project.editor.workspace.ensureSnapshot(workingCopyId, contentRevision, { automatic: true });
    expect(await project.success('design_get_artboard_workflow', { workingCopyId }, headers))
      .toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ artboardId, explicitStatusId: 'approved' })]) });
    for (let index = 0; index < 22; index++) {
      await fs.writeFile(join(rootPath, 'src', 'external-baseline.html'), String(index));
      const changed = await project.editor.workspace.revision(workingCopyId);
      await project.editor.workspace.ensureSnapshot(workingCopyId, changed.contentRevision, { automatic: true });
    }
    expect(await fs.readdir(join(rootPath, '.system/history'))).toContain(contentRevision.slice(7));
  } finally { await project.close(); }
}, 60_000);
