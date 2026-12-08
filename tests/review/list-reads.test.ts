import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import type { ProjectContext } from '../../src/contracts/project.js';
import type { ReviewEvidencePort, Thread } from '../../src/contracts/review.js';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import * as projectPaths from '../../src/project/paths.js';
import * as revisions from '../../src/project/revisions.js';
import { publishSourceView } from '../../src/project/source-view.js';
import { createRendererService } from '../../src/render/index.js';
import { createReviewService } from '../../src/review/index.js';
import { ReviewStore } from '../../src/review/storage.js';
import { node, render } from './fixture.js';

describe('operation-local comment reads', () => {
 let directory: string, root: string, project: ProjectContext;
 let workspace: Awaited<ReturnType<typeof createWorkspaceService>>;
 let evidence: ReviewEvidencePort, review: ReturnType<typeof createReviewService>;
 const unsupported = async (): Promise<never> => { throw new Error('Outside comment read fixture'); };
 beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'helpra-comment-reads-'));
  root = join(directory, 'project');
  await createDemoProject(root);
  workspace = await createWorkspaceService({ stateDir: join(directory, 'state'), watch: false });
  project = await workspace.openProject({ rootPath: root });
  const records = ['artboard-landing-desktop', 'artboard-landing-mobile'].map(artboardId => ({ ...render(`render_${artboardId}`, project.contentRevision), projectId: project.projectId, workingCopyId: project.workingCopyId, artboardId }));
  evidence = {
   getRender: async id => {
    const record = records.find(item => item.renderId === id);
    if (!record) throw new DesignError('render_not_found', 'Unknown fixture render');
    return record;
   },
   currentRender: async input => records.find(item => item.artboardId === input.artboardId && item.contentRevision === input.contentRevision),
   inspectDom: async ({ renderId }) => ({ renderId, contentRevision: project.contentRevision, nodes: [node('node-current')], warnings: [] }),
   getCapture: unsupported, getValidation: unsupported, readResource: unsupported,
  };
  review = createReviewService(workspace, { evidence, serialReads: true });
 });
 afterEach(async () => { vi.restoreAllMocks(); await workspace?.close(); await rm(directory, { recursive: true, force: true }); });
 const create = (artboardId = 'artboard-landing-desktop', nodeId = 'node-current') => review.createThread({
  workingCopyId: project.workingCopyId, target: { kind: 'node', projectId: project.projectId, artboardId, nodeId },
  observed: { renderId: `render_${artboardId}`, contentRevision: project.contentRevision, theme: 'light', scenario: 'default', viewport: { width: 800, height: 600 }, scroll: { x: 0, y: 0 } }, body: 'Owned comment read',
 }, 'human');
 const stored = (thread: Thread) => join(root, '.system/review/threads', `${thread.id}.json`);

 it('scans once with no threads and observes a later source revision without caching', async () => {
  const scan = vi.spyOn(revisions, 'scanRevision');
  const projectRead = vi.spyOn(workspace, 'getProject');
  const read = vi.spyOn(projectPaths, 'readProjectBytes');
  const current = vi.spyOn(evidence, 'currentRender');
  const first = await review.listComments({ workingCopyId: project.workingCopyId });
  expect(first.threads).toEqual([]);
  expect(scan).toHaveBeenCalledOnce();
  expect(projectRead).not.toHaveBeenCalled();
  expect(current).not.toHaveBeenCalled();
  expect(read.mock.calls.filter(([, file]) => file.startsWith('.system/review/'))).toHaveLength(0);
  await writeFile(join(root, 'src/added.txt'), 'later source');
  const second = await review.listComments({ workingCopyId: project.workingCopyId });
  expect(second.contentRevision).not.toBe(first.contentRevision);
  expect(scan).toHaveBeenCalledTimes(2);
 });

 it('rejects a comment on an artboard deleted while an earlier review read is in flight', async () => {
  const { workingCopyId, contentRevision } = project;
  await workspace.ensureSnapshot(workingCopyId, contentRevision);
  await publishSourceView(root, contentRevision);
  let signalBeforeImage = (): void => undefined;
  let finishBeforeImage = (): void => undefined;
  const readingBeforeImage = new Promise<void>(resolve => { signalBeforeImage = resolve; });
  const resumeBeforeImage = new Promise<void>(resolve => { finishBeforeImage = resolve; });
  const readSnapshotManifest = revisions.readSnapshotManifest;
  vi.spyOn(revisions, 'readSnapshotManifest').mockImplementationOnce(async (...args) => {
   signalBeforeImage();
   await resumeBeforeImage;
   return readSnapshotManifest(...args);
  });
  const oldList = review.listComments({ workingCopyId });
  try {
   await readingBeforeImage;
   await workspace.mutateTopology({ workingCopyId, expectedRevision: contentRevision,
    operationId: 'delete-during-review-read', kind: 'delete', entity: 'artboard', id: 'artboard-landing-desktop' });
   const getProject = workspace.getProject.bind(workspace);
   vi.spyOn(workspace, 'getProject').mockImplementationOnce(id => {
    const current = getProject(id);
    finishBeforeImage();
    return current;
   });
   await expect(create()).rejects.toMatchObject({ code: 'missing_reference' });
  } finally {
   finishBeforeImage();
   expect(await oldList).toMatchObject({ contentRevision, threads: [] });
  }
  expect((await review.listComments({ workingCopyId })).threads).toEqual([]);
 });

 it('uses one scan and one thread read each, including missing anchors and one pinned render per artboard', async () => {
  const threads = [await create(), await create(), await create('artboard-landing-desktop', 'node-missing'), await create('artboard-landing-mobile')];
  const before = await Promise.all(threads.map(thread => readFile(stored(thread))));
  const scan = vi.spyOn(revisions, 'scanRevision');
  const projectRead = vi.spyOn(workspace, 'getProject');
  const revisionRead = vi.spyOn(workspace, 'revision');
  const read = vi.spyOn(projectPaths, 'readProjectBytes');
  const current = vi.spyOn(evidence, 'currentRender');
  const result = await review.listComments({ workingCopyId: project.workingCopyId });
  expect(result.threads).toHaveLength(4);
  expect(scan).toHaveBeenCalledOnce();
  expect(projectRead).not.toHaveBeenCalled();
  expect(revisionRead).not.toHaveBeenCalled();
  expect(read.mock.calls.filter(([, file]) => file.startsWith('.system/review/threads/'))).toHaveLength(4);
  expect(read.mock.calls.filter(([, file]) => file === '.system/review/anchor-map.json')).toHaveLength(1);
  expect(current).toHaveBeenCalledTimes(2);
  for (const artboardId of ['artboard-landing-desktop', 'artboard-landing-mobile']) expect(current).toHaveBeenCalledWith({ workingCopyId: project.workingCopyId, artboardId, contentRevision: result.contentRevision });
  expect(result.threads.find(item => item.thread.id === threads[2]?.id)?.anchorStatus.status).toBe('missing');
  expect(await Promise.all(threads.map(thread => readFile(stored(thread))))).toEqual(before);
 });

 it('limits concurrent anchor resolution when a local discussion page contains many threads', async () => {
  const threads: Thread[] = [];
  for (let index = 0; index < 12; index++) threads.push(await create());
  let active = 0;
  let peak = 0;
  const inspect = evidence.inspectDom;
  vi.spyOn(evidence, 'inspectDom').mockImplementation(async input => {
   peak = Math.max(peak, ++active);
   try {
    await new Promise<void>(resolve => setImmediate(resolve));
    return await inspect(input);
   } finally { active--; }
  });
  const local = createReviewService(workspace, { evidence });
  const result = await local.listComments({ workingCopyId: project.workingCopyId });
  expect(result.threads.map(({ thread }) => thread.id)).toEqual(
   threads.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(thread => thread.id),
  );
  expect(result.threads.every(item => item.anchorStatus.status === 'exact')).toBe(true);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
 });

 it('paginates new discussions first without changing the default order or reusing its cursor', async () => {
  const oldest = await create();
  await create();
  const newest = await create();
  const query = { workingCopyId: project.workingCopyId, limit: 1 };
  const recent = await review.listComments({ ...query, order: 'newest' });
  expect(recent.threads[0]?.thread.id).toBe(newest.id);
  expect(recent.nextCursor).toBeDefined();
  const second = await review.listComments({ ...query, order: 'newest', cursor: recent.nextCursor, limit: 2 });
  expect(second.threads.at(-1)?.thread.id).toBe(oldest.id);
  expect(second.nextCursor).toBeUndefined();
  expect((await review.listComments(query)).threads[0]?.thread.id).toBe(oldest.id);
  await expect(review.listComments({ ...query, cursor: recent.nextCursor })).rejects.toMatchObject({ code: 'invalid_input' });
 });

 it('pages active discussions ahead of hundreds of closed ones and resolves only the requested anchors', async () => {
  const oldest = await create();
  const addressed = await create();
  await writeFile(stored(addressed), JSON.stringify({ ...addressed, status: 'addressed' }));
  const archive = await create('artboard-landing-mobile');
  const closed = Array.from({ length: 231 }, (_, index): Thread => ({
   ...archive, id: 'closed-' + index, status: 'resolved',
   createdAt: new Date(Date.parse(addressed.createdAt) + 1000 + index).toISOString(),
  }));
  await Promise.all(closed.map(thread => writeFile(stored(thread), JSON.stringify(thread))));
  await rm(stored(archive));

  const current = vi.spyOn(evidence, 'currentRender');
  const common = { workingCopyId: project.workingCopyId, limit: 1, order: 'newest' as const };
  const active = { ...common, status: 'active' as const };
  const first = await review.listComments(active);
  expect(first).toMatchObject({ resolvedCount: 231, threads: [{ thread: { id: addressed.id, status: 'addressed' }, anchorStatus: { status: 'exact' } }] });
  expect(first.nextCursor).toBeDefined();
  const second = await review.listComments({ ...active, cursor: first.nextCursor });
  expect(second).toMatchObject({ resolvedCount: 231, threads: [{ thread: { id: oldest.id, status: 'open' }, anchorStatus: { status: 'exact' } }] });
  expect(first.resolvedMembershipHash).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(second.resolvedMembershipHash).toBe(first.resolvedMembershipHash);
  expect(second.nextCursor).toBeUndefined();
  expect(current.mock.calls.map(([request]) => request.artboardId)).toEqual(['artboard-landing-desktop', 'artboard-landing-desktop']);
  await expect(review.listComments({ ...common, status: 'resolved', cursor: first.nextCursor })).rejects.toMatchObject({ code: 'invalid_input' });

  const firstClosed = await review.listComments({ ...common, status: 'resolved' });
  expect(firstClosed.resolvedMembershipHash).toBe(first.resolvedMembershipHash);
  const boundary = firstClosed.threads[0]?.thread;
  if (!boundary) throw new Error('Expected a closed page boundary');
  expect(boundary.id).toBe('closed-230');
  expect(firstClosed.threads[0]?.anchorStatus.status).toBe('exact');
  await review.setThreadStatus({ workingCopyId: common.workingCopyId, threadId: boundary.id, status: 'open', expectedThreadVersion: boundary.threadVersion }, 'human');
  const secondClosed = await review.listComments({ ...common, status: 'resolved', cursor: firstClosed.nextCursor });
  expect(secondClosed).toMatchObject({ resolvedCount: 230, threads: [{ thread: { id: 'closed-229' }, anchorStatus: { status: 'exact' } }] });
  const reopen = await review.listComments(active);
  expect(reopen.threads.map(({ thread }) => thread.id)).toEqual([boundary.id]);
  expect(reopen.resolvedCount).toBe(230);

  expect((await review.listComments({ ...active, artboardId: oldest.target.artboardId })).resolvedCount).toBe(0);
  expect((await review.listComments({ ...common, status: 'open' })).resolvedCount).toBeUndefined();
 });

 it('changes the review membership proof when a thread returns to its original status', async () => {
  const thread = await create();
  const query = { workingCopyId: project.workingCopyId, status: 'active' as const };
  const before = await review.listComments(query);
  const closed = await review.setThreadStatus({ workingCopyId: query.workingCopyId, threadId: thread.id,
   expectedThreadVersion: thread.threadVersion, status: 'resolved' }, 'human');
  await review.setThreadStatus({ workingCopyId: query.workingCopyId, threadId: thread.id,
   expectedThreadVersion: closed.threadVersion, status: 'open' }, 'human');
  const after = await review.listComments(query);
  expect(after.resolvedCount).toBe(before.resolvedCount);
  expect(after.threads.map(item => item.thread.id)).toEqual(before.threads.map(item => item.thread.id));
  expect(after.resolvedMembershipHash).not.toBe(before.resolvedMembershipHash);
 });

 it('rejects unknown, changed-identity and invalid current source before storage discovery', async () => {
  const names = vi.spyOn(ReviewStore.prototype, 'names');
  await expect(review.listComments({ workingCopyId: 'wc-unknown' })).rejects.toMatchObject({ code: 'project_not_registered' });
  const filename = join(root, 'design.manifest.json');
  const manifest = JSON.parse(await readFile(filename, 'utf8')) as Record<string, unknown>;
  await writeFile(filename, JSON.stringify({ ...manifest, projectId: 'project-foreign' }));
  await expect(review.listComments({ workingCopyId: project.workingCopyId })).rejects.toMatchObject({ code: 'source_conflict' });
  await writeFile(filename, '{invalid');
  await expect(review.listComments({ workingCopyId: project.workingCopyId })).rejects.toMatchObject({ code: 'invalid_input' });
  expect(names).not.toHaveBeenCalled();
 });

 it('rejects foreign and invalid stored threads and unsafe metadata paths', async () => {
  const thread = await create();
  for (const value of [{ ...thread, projectId: 'project-foreign' }, { ...thread, target: { ...thread.target, projectId: 'project-foreign' } }, { ...thread, threadVersion: 0 }]) {
   await writeFile(stored(thread), JSON.stringify(value));
   await expect(review.listComments({ workingCopyId: project.workingCopyId })).rejects.toMatchObject({ code: 'invalid_input' });
  }
  await writeFile(stored(thread), JSON.stringify(thread));
  await rm(join(root, '.system/review'), { recursive: true });
  await symlink(join(directory, 'outside'), join(root, '.system/review'));
  await expect(review.listComments({ workingCopyId: project.workingCopyId })).rejects.toMatchObject({ code: 'symlink_escape' });
  const reader = new ReviewStore(workspace).forProject(project);
  await expect(reader.names('wc-foreign', 'threads')).rejects.toMatchObject({ code: 'invalid_input' });
 });

 it('retains stale-render warnings and rejects foreign render/DOM identity', async () => {
  await create();
  const original = await evidence.getRender('render_artboard-landing-desktop');
  vi.spyOn(evidence, 'currentRender').mockResolvedValue({ ...original, contentRevision: projectPaths.hashBytes('older source') });
  const stale = await review.listComments({ workingCopyId: project.workingCopyId });
  expect(stale.warnings).toContainEqual(expect.objectContaining({ code: 'stale_anchor_render' }));
  expect(stale.coverage.complete).toBe(false);
  vi.spyOn(evidence, 'getRender').mockResolvedValueOnce({ ...original, workingCopyId: 'wc-foreign' });
  await expect(review.listComments({ workingCopyId: project.workingCopyId })).rejects.toMatchObject({ code: 'invalid_input' });
  vi.spyOn(evidence, 'inspectDom').mockResolvedValueOnce({ renderId: 'render-foreign', contentRevision: project.contentRevision, nodes: [], warnings: [] });
  await expect(review.listComments({ workingCopyId: project.workingCopyId })).rejects.toMatchObject({ code: 'anchor_unresolved' });
 });

 it('forwards the revision into the real renderer without skipping saved selection integrity', async () => {
  await workspace.ensureSnapshot(project.workingCopyId, project.contentRevision);
  const renderer = createRendererService({ workspace, stateDir: join(directory, 'renderer') });
  try {
   const record = await renderer.render({ workingCopyId: project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: project.contentRevision });
   const actualEvidence: ReviewEvidencePort = { ...evidence, getRender: id => renderer.getRender(id), currentRender: input => renderer.render(input) };
   const actual = createReviewService(workspace, { evidence: actualEvidence, serialReads: true });
   await actual.createThread({ workingCopyId: project.workingCopyId, target: { kind: 'region', projectId: project.projectId, artboardId: record.artboardId, rect: { x: 1, y: 1, width: 10, height: 10 } }, observed: { renderId: record.renderId, contentRevision: record.contentRevision, theme: record.theme, scenario: record.scenario, viewport: record.viewport, scroll: { x: 0, y: 0 } }, body: 'Real saved render' }, 'human');
   const scan = vi.spyOn(revisions, 'scanRevision');
   const discover = vi.spyOn(workspace, 'revision').mockRejectedValue(new Error('Pinned render must not rediscover source'));
   expect((await actual.listComments({ workingCopyId: project.workingCopyId })).threads[0]?.anchorStatus.status).toBe('exact');
   expect(scan).toHaveBeenCalledOnce();
   expect(discover).not.toHaveBeenCalled();
   await writeFile(join(root, revisions.historyPrefix(project.contentRevision), 'files/canvases/landing/pages/main/artboards/desktop/artboard.json'), '{}');
   await expect(actual.listComments({ workingCopyId: project.workingCopyId })).rejects.toMatchObject({ code: 'snapshot_unavailable' });
   expect(discover).not.toHaveBeenCalled();
  } finally { await renderer.close(); }
 });
});
