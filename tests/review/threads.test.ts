import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import { cp, mkdtemp, readFile, rm, symlink, mkdir, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSourceLock } from '../../src/project/locks.js';
import { createReviewService } from '../../src/review/index.js';
import { setup, nextRevision, node, type Fixture, addressedInput } from './fixture.js';

describe('durable review threads', () => {
  let f: Fixture;
  const extraRoots: string[] = [];
  beforeEach(async () => { f = await setup(); });
  afterEach(async () => { await Promise.all([f.root, ...extraRoots.splice(0)].map((path) => rm(path, { recursive: true, force: true }))); });

  it('creates against the actual observed render without an original image', async () => {
    f.setRevision(nextRevision);
    f.renders.get('render_before')!.status = 'stale';
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    expect(thread.observed).toEqual({ ...f.input.observed, verifiedNodeRect: node('button_one').rect });
    expect(thread.warnings?.[0]?.code).toBe('original_capture_unavailable');
    expect(thread.messages[0]?.author).toBe('human');
    expect(f.snapshots.has(f.input.observed.contentRevision)).toBe(true);
    expect(thread.changeScope).toEqual({ kind: 'artboard', artboardId: 'board_one' });
    await expect(f.service.createThread({ ...f.input, observed: { ...f.input.observed, contentRevision: nextRevision } }, 'human')).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('round-trips distinct node pins and a scrolled empty-area pin through the disk store', async () => {
    const workingCopyId = f.input.workingCopyId;
    const element = node('button_one', 'row_one');
    const nodeRect = { ...element.rect, y: 110 };
    f.setNodes([{ ...element, rect: nodeRect }]);
    const base = { ...f.input, observed: { ...f.input.observed, scroll: { x: 0, y: 100 } } };
    const targets = [
      { ...base.target, hints: { relativePoint: { x: 32.5, y: 117.125 } } },
      { ...base.target, rect: nodeRect, hints: { relativePoint: { x: 92.25, y: 138.5 } } },
      {
        projectId: base.target.projectId, artboardId: base.target.artboardId, kind: 'region' as const,
        rect: { x: 389.25, y: 655.75, width: 1, height: 1 },
        hints: { relativePoint: { x: 389.25, y: 655.75 } },
      },
    ];
    const created = await Promise.all(targets.map(target => f.service.createThread({ ...base, target }, 'human')));
    const reopened = createReviewService(f.workspace, { evidence: f.evidence });
    const { threads } = await reopened.listComments({ workingCopyId });
    expect(threads).toHaveLength(3);
    for (const [index, thread] of created.entries()) {
      const entry = threads.find(item => item.thread.id === thread.id);
      expect(entry).toMatchObject({
        thread: { target: targets[index], observed: base.observed },
        anchorStatus: { status: 'exact', anchor: targets[index] },
      });
    }
    expect(created.slice(0, 2).map(thread => thread.target.instanceId)).toEqual(['row_one', 'row_one']);
  });

  it('projects a live iframe click into the verified node even when layout metrics differ', async () => {
    const canonical = node('button_one', 'row_one');
    f.setNodes([canonical]);
    const target = { ...f.input.target, rect: { x: 15, y: 24, width: 120, height: 36 },
      hints: { relativePoint: { x: 105, y: 42 } } };
    const input = { ...f.input, target, observed: { ...f.input.observed, scroll: { x: 0, y: 0 } } };
    await expect(f.service.createThread(input, 'human')).rejects.toMatchObject({ code: 'invalid_input' });
    const thread = await f.service.createThread({ ...input, liveNodeGeometry: true }, 'human');
    expect(thread.target).toMatchObject({ rect: canonical.rect, hints: { relativePoint: { x: 85, y: 40 } } });

    await expect(f.service.createThread({ ...input, liveNodeGeometry: true,
      target: { ...target, hints: { relativePoint: { x: 136, y: 42 } } } }, 'human')).rejects.toMatchObject({ code: 'invalid_input' });
    f.setNodes([canonical, { ...canonical, id: 'duplicate-button' }]);
    await expect(f.service.createThread({ ...input, liveNodeGeometry: true }, 'human')).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('rejects new pins outside the viewport, node, region or replayed document while reading old threads', async () => {
    const { target, observed, workingCopyId } = f.input;
    const view = { ...observed, scroll: { x: 0, y: 0 } };
    const region = { kind: 'region' as const, projectId: target.projectId, artboardId: target.artboardId };
    const validRect = { x: 20, y: 30, width: 10, height: 15 };
    for (const invalid of [
      { observed: view, target: { ...target, hints: { relativePoint: { x: -1, y: 45 } } } },
      { observed: view, target: { ...target, hints: { relativePoint: { x: 150, y: 45 } } } },
      {
        observed: view,
        target: { ...target, rect: { x: 200, y: 200, width: 60, height: 30 }, hints: { relativePoint: { x: 240, y: 215 } } },
      },
      {
        observed: view,
        target: { ...target, rect: { x: 5, y: 20, width: 180, height: 40 }, hints: { relativePoint: { x: 40, y: 30 } } },
      },
      { observed: view, target: { ...region, rect: validRect, hints: { relativePoint: { x: 31, y: 35 } } } },
      {
        observed: { ...observed, scroll: { x: 0, y: 4000 } },
        target: { ...region, rect: { ...validRect, y: 4200 }, hints: { relativePoint: { x: 25, y: 4205 } } },
      },
    ]) {
      await expect(f.service.createThread({ ...f.input, ...invalid }, 'human')).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect((await f.service.listComments({ workingCopyId })).threads).toHaveLength(0);

    const legacy = await f.service.createThread(f.input, 'human');
    const hints = { relativePoint: { x: 1200, y: -1 } };
    const oldTarget = { ...legacy.target, hints };
    await writeFile(join(f.root, '.system/review/threads', `${legacy.id}.json`),
      JSON.stringify({ ...legacy, target: oldTarget }));
    expect((await f.service.getThread(workingCopyId, legacy.id)).target).toEqual(oldTarget);
    const { threads } = await f.service.listComments({ workingCopyId });
    expect(threads[0]?.thread.target).toEqual(oldTarget);
  });

  it('requires a current ready render for published comments while keeping local historical observations', async () => {
    const published = createReviewService(f.workspace, { evidence: f.evidence, requireCurrentSavedSnapshot: true });
    f.snapshots.add(f.input.observed.contentRevision);
    f.setRevision(nextRevision);
    await expect(published.createThread(f.input, 'human')).rejects.toMatchObject({ code: 'validation_stale' });
    f.setRevision(f.input.observed.contentRevision);
    f.renders.get('render_before')!.status = 'stale';
    await expect(published.createThread(f.input, 'human')).rejects.toMatchObject({ code: 'validation_stale' });
    await expect(readdir(join(f.root, '.system/review/threads'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not recreate published history lost between observation validation and optional attachment persistence', async () => {
    const revision = f.input.observed.contentRevision;
    f.snapshots.add(revision);
    const evidence = { ...f.evidence, readResource: async (id: string) => {
      f.snapshots.delete(revision);
      return f.evidence.readResource(id);
    } };
    const published = createReviewService(f.workspace, { evidence, requireCurrentSavedSnapshot: true });
    await expect(published.createThread({ ...f.input, originalCaptureId: 'capture_one' }, 'human')).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    expect(f.snapshots.has(revision)).toBe(false);
    for (const child of ['threads', 'attachments']) await expect(readdir(join(f.root, '.system/review', child))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['createThread', 'putAttachment'] as const)('does not write attachments when source validation fails after reading evidence: %s', async operation => {
    let evidenceRead = false;
    const getProject = f.workspace.getProject.bind(f.workspace);
    vi.spyOn(f.workspace, 'getProject').mockImplementation(async id => {
      if (evidenceRead) throw new DesignError('source_conflict', 'Source changed');
      return getProject(id);
    });
    const evidence = { ...f.evidence, readResource: async (id: string) => {
      const resource = await f.evidence.readResource(id);
      evidenceRead = true;
      return resource;
    } };
    const service = createReviewService(f.workspace, { evidence });
    const result = operation === 'createThread'
      ? service.createThread({ ...f.input, originalCaptureId: 'capture_one' }, 'human')
      : service.putAttachment({ workingCopyId: 'wc_one', captureId: 'capture_one' });
    await expect(result).rejects.toMatchObject({ code: 'source_conflict' });
    await expect(readdir(join(f.root, '.system/review/attachments'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a changed working-copy root before either attachment write', async () => {
    const moved = await mkdtemp(join(tmpdir(), 'helpra-review-changed-root-'));
    extraRoots.push(moved);
    const evidence = { ...f.evidence, readResource: async (id: string) => {
      const resource = await f.evidence.readResource(id);
      f.setRoot(moved);
      return resource;
    } };
    const service = createReviewService(f.workspace, { evidence });
    await expect(service.putAttachment({ workingCopyId: 'wc_one', captureId: 'capture_one' })).rejects.toMatchObject({ code: 'source_conflict' });
    for (const root of [f.root, moved]) await expect(readdir(join(root, '.system/review/attachments'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('defaults a confirmed shared component target to its separate shared changeScope', async () => {
    f.setNodes([{ ...node('button_one'), componentId: 'button', variant: 'primary', mapping: 'explicit', source: { path: 'components/button.ts', hash: nextRevision } }]);
    const thread = await f.service.createThread(f.input, 'agent');
    expect(thread.changeScope).toEqual({ kind: 'variant', componentId: 'button', variant: 'primary' });
    expect(thread.target.artboardId).toBe('board_one');
  });

  it('preserves original bytes, threads and snapshots across cache clearing and restart', async () => {
    const thread = await f.service.createThread({ ...f.input, originalCaptureId: 'capture_one' }, 'human');
    const original = thread.originalCapture;
    expect(original?.id).toMatch(/^attachment_/);
    await rm(join(f.root, '.system/cache'), { force: true, recursive: true });
    f.captures.clear();
    f.renders.clear();
    const restarted = createReviewService(f.workspace, { evidence: f.evidence });
    expect((await restarted.getThread('wc_one', thread.id)).originalCapture).toEqual(original);
    const resource = await restarted.readResource(original!.resource.id);
    expect(Buffer.from(resource.bytes)).toEqual(await readFile(join(f.root, '.system/review/attachments', `${original!.id}.png`)));
  });

  it('saves a comment with an explicit warning when an optional original capture is unavailable', async () => {
    const thread = await f.service.createThread({ ...f.input, originalCaptureId: 'missing_image' }, 'human');
    expect(thread.status).toBe('open');
    expect(thread.originalCapture).toBeUndefined();
    expect(thread.warnings?.some((warning) => warning.code === 'original_capture_unavailable')).toBe(true);
  });

  it('returns original_capture_unavailable if saved original bytes were removed', async () => {
    const thread = await f.service.createThread({ ...f.input, originalCaptureId: 'capture_one' }, 'human');
    await rm(join(f.root, '.system/review/attachments', `${thread.originalCapture!.id}.png`));
    await expect(f.service.readResource(thread.originalCapture!.resource.id)).rejects.toMatchObject({ code: 'original_capture_unavailable' });
    expect((await f.service.getThread('wc_one', thread.id)).status).toBe('open');
  });

  it('recovers interrupted legacy empty locks and dead directory owners without a recovery-marker gap', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    const locks = join(f.root, '.system/local/review-locks');
    const lock = join(locks, `${thread.id}.lock`);
    await writeFile(lock, String(process.pid));
    await expect(f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'Blocked by a live legacy lock' }, 'human')).rejects.toMatchObject({ code: 'thread_conflict' });
    expect(await readFile(lock, 'utf8')).toBe(String(process.pid));
    await writeFile(lock, '');
    const second = await f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'After interrupted old lock' }, 'human');
    expect((await readdir(locks)).filter((name) => name.startsWith(`${thread.id}.lock.retired-`))).toHaveLength(1);
    await mkdir(lock);
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: 2147483647, token: '11111111-1111-4111-8111-111111111111' }));
    const third = await f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: second.threadVersion, body: 'After dead owner' }, 'agent');
    expect(third.threadVersion).toBe(3);
    expect((await readdir(locks)).filter((name) => name.includes('retired'))).toHaveLength(2);
  });

  it('opens transferred review files using the new registered project root', async () => {
    const thread = await f.service.createThread({ ...f.input, originalCaptureId: 'capture_one' }, 'human');
    const moved = await mkdtemp(join(tmpdir(), 'helpra-review-moved-'));
    extraRoots.push(moved);
    await cp(f.root, moved, { recursive: true });
    f.setRoot(moved);
    const reopened = createReviewService(f.workspace, { evidence: f.evidence });
    expect(await reopened.getThread('wc_one', thread.id)).toEqual(thread);
    expect((await reopened.readResource(thread.originalCapture!.resource.id)).mimeType).toBe('image/png');
  });

  it('reopens every new message, invalidates old addressed evidence and preserves genuine author roles', async () => {
    const thread = await f.service.createThread({ ...f.input, requirements: [{ property: 'contrast', value: 7 }] }, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    const addressed = await f.service.markAddressed(addressedInput(thread.id), 'agent');
    expect(addressed.threadVersion).toBe(2);
    const resolved = await f.service.setThreadStatus({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 2, status: 'resolved' }, 'human');
    const replied = await f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: resolved.threadVersion, body: 'This needs another pass', requirements: [{ property: 'contrast', value: 8 }] }, 'agent');
    expect(replied.status).toBe('open');
    expect(replied.addressed).toBeUndefined();
    expect(replied.messages.map((message) => message.author)).toEqual(['human', 'agent']);
    expect(replied.requirements).toEqual([{ property: 'contrast', value: 8 }]);
    await expect(f.service.setThreadStatus({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: replied.threadVersion, status: 'resolved' }, 'agent')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it.each([
    { member: { pageId: 'page_one' }, outside: { pageId: 'page_other' } },
    { member: { canvasId: 'canvas_one' }, outside: { canvasId: 'canvas_other' } },
  ])('checks revision and membership independently when resolving in $member', async ({ member, outside }) => {
    const { workingCopyId, observed } = f.input;
    const thread = await f.service.createThread(f.input, 'human');
    const input = { workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, status: 'resolved' as const };
    f.setRevision(nextRevision);
    await expect(f.service.setThreadStatus({ ...input, scope: { ...member, expectedRevision: observed.contentRevision } }, 'human'))
      .rejects.toMatchObject({ code: 'source_conflict', details: { currentRevision: nextRevision } });
    await expect(f.service.setThreadStatus({ ...input, scope: { ...outside, expectedRevision: nextRevision } }, 'human'))
      .rejects.toMatchObject({ code: 'source_conflict' });
    expect(await f.service.getThread(workingCopyId, thread.id)).toEqual(thread);
    await expect(f.service.setThreadStatus({ ...input, scope: { ...member, expectedRevision: nextRevision } }, 'human'))
      .resolves.toMatchObject({ status: 'resolved', threadVersion: thread.threadVersion + 1 });
  });

  it('keeps a scoped resolution out of a concurrent source write', async () => {
    const { workingCopyId, observed } = f.input;
    const thread = await f.service.createThread(f.input, 'human');
    const release = await acquireSourceLock(f.root);
    try {
      await expect(f.service.setThreadStatus({
        workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, status: 'resolved',
        scope: { pageId: 'page_one', expectedRevision: observed.contentRevision },
      }, 'human')).rejects.toMatchObject({ code: 'writer_busy' });
      expect(await f.service.getThread(workingCopyId, thread.id)).toEqual(thread);
    } finally {
      await release();
    }
  });

  it('bounds project scans per operation while preserving source and attachment checks', async () => {
    const project = vi.spyOn(f.workspace, 'getProject');
    const published = createReviewService(f.workspace, { evidence: f.evidence, requireCurrentSavedSnapshot: true });
    f.snapshots.add(f.input.observed.contentRevision);
    const thread = await published.createThread({ ...f.input, originalCaptureId: 'capture_one' }, 'human');
    expect(project).toHaveBeenCalledTimes(2);
    project.mockClear();
    expect((await published.getThread('wc_one', thread.id)).originalCapture).toEqual(thread.originalCapture);
    expect(project).toHaveBeenCalledTimes(1);
    project.mockClear();
    const reply = await published.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'Reply' }, 'human');
    expect(reply.threadVersion).toBe(2);
    expect(project).toHaveBeenCalledTimes(2);
    project.mockClear();
    expect((await published.readResource(thread.originalCapture!.resource.id)).bytes).toEqual(await readFile(join(f.root, '.system/review/attachments', `${thread.originalCapture!.id}.png`)));
    expect(project).toHaveBeenCalledTimes(1);
    f.setRevision(nextRevision);
    await expect(published.createThread(f.input, 'human')).rejects.toMatchObject({ code: 'validation_stale' });
  });

  it('checks the live project again before saving a reply', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    const original = f.workspace.getProject.bind(f.workspace);
    let reads = 0;
    vi.spyOn(f.workspace, 'getProject').mockImplementation(async id => {
      if (++reads === 2) throw new DesignError('source_conflict', 'Source changed');
      return original(id);
    });
    await expect(f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'Reply' }, 'human')).rejects.toMatchObject({ code: 'source_conflict' });
    expect((await f.service.getThread('wc_one', thread.id)).messages).toHaveLength(1);
  });

  it('serializes competing CAS writers across service instances without losing a message', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    const second = createReviewService(f.workspace, { evidence: f.evidence });
    const input = { workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'Concurrent reply' };
    const results = await Promise.allSettled([f.service.replyThread(input, 'human'), second.replyThread(input, 'agent')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'thread_conflict' } });
    expect((await f.service.getThread('wc_one', thread.id)).messages).toHaveLength(2);
  });

  it('holds review mutations during a shared source preflight lease while reads remain available', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    const release = await f.service.acquireMutationLease('wc_one');
    const reply = f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'Arrived during source guard' }, 'human');
    expect((await f.service.getThread('wc_one', thread.id)).threadVersion).toBe(1);
    await release();
    expect((await reply).threadVersion).toBe(2);
  });

  it('paginates and filters without truncation or crossing query cursors', async () => {
    await f.service.createThread(f.input, 'human');
    const second = await f.service.createThread(f.input, 'human');
    const first = await f.service.listComments({ workingCopyId: 'wc_one', limit: 1 });
    expect(first.threads).toHaveLength(1);
    const page = await f.service.listComments({ workingCopyId: 'wc_one', limit: 1, cursor: first.nextCursor });
    expect(page.threads).toHaveLength(1);
    expect(page.threads[0]?.thread.id).not.toBe(first.threads[0]?.thread.id);
    expect(page.nextCursor).toBeUndefined();
    await expect(f.service.listComments({ workingCopyId: 'wc_one', status: 'open', cursor: first.nextCursor })).rejects.toMatchObject({ code: 'invalid_input' });
    await f.service.setThreadStatus({ workingCopyId: 'wc_one', threadId: second.id, expectedThreadVersion: 1, status: 'resolved' }, 'human');
    expect((await f.service.listComments({ workingCopyId: 'wc_one', status: 'resolved' })).threads).toHaveLength(1);
  });

  it('attributes comments to the authenticated actor and rejects unsafe metadata symlinks', async () => {
    const thread = await f.service.createThread({ ...f.input, author: 'agent', authorName: 'Spoofed author' }, 'human');
    expect(thread.messages[0]?.author).toBe('human');
    expect(thread.messages[0]?.authorName).toBeUndefined();
    const outside = await mkdtemp(join(tmpdir(), 'helpra-review-outside-'));
    extraRoots.push(outside);
    await rm(join(f.root, '.system'), { recursive: true, force: true });
    await symlink(outside, join(f.root, '.system'));
    await expect(f.service.createThread(f.input, 'human')).rejects.toMatchObject({ code: 'symlink_escape' });
  });
});
