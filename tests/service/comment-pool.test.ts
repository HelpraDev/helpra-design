import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agentDeliveryReceiptSchema } from '../../src/contracts/agent-delivery.js';
import { canvasTaskPath, canvasTaskReceiptNotFound } from '../../src/contracts/canvas-task.js';
import { replyDeliveryConflict } from '../../src/contracts/comment-pool.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { DispatchSnapshots } from '../../src/service/agent/dispatch-snapshots.js';
import { dispatchPayloadSchema } from '../../src/service/agent/payload.js';
import { DispatchReceipts } from '../../src/service/agent/receipts.js';
import { pausePoolValidation } from '../fixtures/comment-pool-validation.js';
import { errorCode, result } from '../fixtures/external-account.js';
import { bridgeComment, dispatchRoute, openBridge, receiptHeaders, receipts, selectTarget, workIdentity } from '../fixtures/external-bridge.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { issuePat } from '../fixtures/external-oauth.js';
import { alpha } from '../fixtures/t3code.js';
import { agentFixture, board, jsonData } from './agent-harness.js';

const resultSchema = z.object({ dispatch: agentDeliveryReceiptSchema, payload: dispatchPayloadSchema.optional(), attempt: z.number().optional() });
const pending = z.strictObject({ pending: z.literal(true) });
const fenced = z.strictObject({ fenced: z.literal(true) });

it('fences an expired native preparation before allowing the same reply in a pool batch', async () => {
  const fixture = await agentFixture();
  const original = DispatchSnapshots.prototype.prepare;
  let release = () => {};
  let reserved: (id: string) => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<string>(resolve => { reserved = resolve; });
  const preparation = vi.spyOn(DispatchSnapshots.prototype, 'prepare').mockImplementation(async function (this: DispatchSnapshots, ...args) {
    reserved(args[0].dispatchId);
    await gate;
    return original.apply(this, args);
  });
  let posting: Promise<Response> | undefined;
  try {
    const { workingCopyId, contentRevision } = fixture;
    const { thread } = await fixture.comment('Discussion with an expired preparation');
    const replied = await fixture.execute('design_reply_comment', {
      workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'Send this reply once',
    });
    const messageId = replied.messages.at(-1)?.id;
    if (!messageId) throw new Error('Missing reply');
    const destination = { providerId: 'host', instanceId: 'desktop-host', targetRef: 'active-agent' };
    posting = fixture.request('/api/comments/' + thread.id + '/dispatch-agent', { workingCopyId, messageId, destination });
    const id = await entered;
    const receiptStore = new DispatchReceipts(fixture.stateDir);
    await receiptStore.change(id, receipt => {
      if (!receipt) throw new Error('Missing original preparation');
      return { ...receipt, updatedAt: new Date(Date.now() - 31_000).toISOString() };
    });
    expect(await fixture.statuses(thread.id)).toMatchObject([
      { messageId, dispatch: { dispatchId: id, delivery: { status: 'failed', retryable: true } } },
    ]);
    expect((await receiptStore.read())[id]).toMatchObject({ status: 'failed', started: false });

    const path = canvasTaskPath(workingCopyId);
    const batch = await jsonData(await fixture.request(path, {
      operationId: randomUUID(), expectedRevision: contentRevision, canvasId: 'canvas-landing', destination,
      threads: [{ threadId: thread.id, expectedThreadVersion: replied.threadVersion, includeRoot: false, replyIds: [messageId] }],
    }), resultSchema);
    expect(batch.payload?.commentPool?.artboards[0]?.threads[0]?.replies).toMatchObject([{ messageId, text: 'Send this reply once' }]);
    release();
    const abandoned = await jsonData(await posting, resultSchema);
    expect(abandoned.payload).toBeUndefined();
    expect(abandoned.dispatch).toMatchObject({ dispatchId: id, delivery: { status: 'failed' } });
    expect((await fixture.request('/api/agent-dispatch/' + batch.dispatch.dispatchId + '/result', {
      attempt: batch.attempt, delivered: true,
    })).ok).toBe(true);
    expect(await fixture.statuses(thread.id)).toMatchObject([
      { messageId, dispatch: { dispatchId: batch.dispatch.dispatchId, delivery: { status: 'accepted' } } },
    ]);
  } finally {
    release();
    await posting?.catch(() => undefined);
    preparation.mockRestore();
    await fixture.close();
  }
}, 30_000);

it.each(['retry', 'pool'] as const)('reserves the reply receipt across a native %s and competing delivery', async winner => {
  const fixture = await agentFixture();
  try {
    const { workingCopyId, contentRevision } = fixture;
    const { thread } = await fixture.comment('Existing discussion');
    const replied = await fixture.execute('design_reply_comment', {
      workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'Deliver once',
    });
    const messageId = replied.messages.at(-1)?.id;
    if (!messageId) throw new Error('Missing reply');
    const destination = { providerId: 'host', instanceId: 'desktop-host', targetRef: 'active-agent' };
    const directPath = '/api/comments/' + thread.id + '/dispatch-agent';
    const direct = { workingCopyId, messageId, destination };
    const pool = {
      operationId: randomUUID(), expectedRevision: contentRevision, canvasId: 'canvas-landing', destination,
      threads: [{ threadId: thread.id, expectedThreadVersion: replied.threadVersion, includeRoot: false, replyIds: [messageId] }],
    };
    const acknowledge = (receipt: { dispatch: { dispatchId: string }; attempt?: number }, delivered: boolean) =>
      fixture.request('/api/agent-dispatch/' + receipt.dispatch.dispatchId + '/result', { attempt: receipt.attempt, delivered });
    const first = await jsonData(await fixture.request(directPath, direct), resultSchema);
    expect(first.payload?.comment.text).toBe('Deliver once');
    expect((await acknowledge(first, false)).ok).toBe(true);

    const response = winner === 'retry'
      ? await fixture.request(directPath, { ...direct, retry: true })
      : await fixture.request(canvasTaskPath(workingCopyId), pool);
    const reserved = await jsonData(response, resultSchema);
    expect(reserved.payload).toBeDefined();
    const competing = () => winner === 'retry'
      ? fixture.request(canvasTaskPath(workingCopyId), pool)
      : fixture.request(directPath, { ...direct, retry: true });
    expect(await fixture.statuses(thread.id)).toMatchObject([
      { messageId, dispatch: { dispatchId: reserved.dispatch.dispatchId, delivery: { phase: 'sending' } } },
    ]);
    for (const delivered of [false, true]) {
      const rejected = await competing();
      expect(rejected.status, delivered ? 'after receipt' : 'before receipt').toBe(409);
      expect(await rejected.json()).toMatchObject({ error: { code: replyDeliveryConflict } });
      if (!delivered) expect((await acknowledge(reserved, true)).ok).toBe(true);
    }
    expect(await fixture.statuses(thread.id)).toMatchObject([
      { messageId, dispatch: { dispatchId: reserved.dispatch.dispatchId, delivery: { status: 'accepted' } } },
    ]);
  } finally { await fixture.close(); }
}, 30_000);

it('prepares one native pool delivery across concurrent browser sessions and replays its receipt', async () => {
  const fixture = await agentFixture();
  try {
    const first = await fixture.comment('First queued comment');
    const second = await fixture.comment('Second queued comment');
    await fixture.comment('Ordinary comment');
    const addReply = (thread: typeof first.thread, body: string) => fixture.execute('design_reply_comment', {
      workingCopyId: fixture.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body,
    });
    const ordinary = await addReply(second.thread, 'Ordinary saved reply');
    const queued = await addReply(ordinary, 'Queued reply');
    const another = await addReply(queued, 'Another queued reply');
    const replyIds = [queued, another].flatMap(thread => thread.messages.at(-1)?.id ?? []);
    const path = canvasTaskPath(fixture.workingCopyId);
    const input = {
      operationId: randomUUID(), expectedRevision: fixture.contentRevision, canvasId: 'canvas-landing',
      threads: [
        { threadId: first.thread.id, expectedThreadVersion: first.thread.threadVersion },
        { threadId: another.id, expectedThreadVersion: another.threadVersion, includeRoot: false, replyIds },
      ],
      destination: { providerId: 'host', instanceId: 'desktop-host', targetRef: 'active-agent' },
    };
    const otherTab = { [uiSessionHeader]: randomUUID() };
    const statusPath = `${path}/${input.operationId}`;
    const missing = await fixture.request(statusPath);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: canvasTaskReceiptNotFound } });
    const [firstTab, secondTab] = await Promise.all([
      fixture.request(path, input).then(response => jsonData(response, resultSchema)),
      fixture.request(path, input, otherTab).then(response => jsonData(response, resultSchema)),
    ]);
    expect(firstTab.dispatch.dispatchId).toBe(secondTab.dispatch.dispatchId);
    expect([firstTab, secondTab].filter(reply => reply.payload)).toHaveLength(1);
    const result = firstTab.payload ? firstTab : secondTab;
    expect(result.payload).toMatchObject({ commentPool: { canvasId: 'canvas-landing', artboards: [{ artboard: { artboardId: board },
      threads: [
        { threadId: first.thread.id, threadVersion: first.thread.threadVersion, text: first.thread.messages[0]?.body,
          anchor: first.thread.target, deepLink: expect.stringContaining('threadId=' + first.thread.id) },
        { threadId: another.id, threadVersion: another.threadVersion, anchor: second.thread.target,
          replies: [{ messageId: replyIds[0], text: 'Queued reply' }, { messageId: replyIds[1], text: 'Another queued reply' }] },
      ],
    }] } });
    expect(result.payload?.commentPool?.artboards[0]?.threads[1]?.text).toBeUndefined();
    expect(result.payload?.comment.text).not.toContain('Ordinary saved reply');
    const replyPath = `/api/agent-dispatch/${result.dispatch.dispatchId}/result`;
    const reply = { attempt: result.attempt, delivered: true };
    expect(await jsonData(await fixture.request(statusPath, undefined, otherTab), resultSchema)).toEqual({
      dispatch: expect.objectContaining({ dispatchId: result.dispatch.dispatchId, delivery: { phase: 'sending' } }),
    });
    expect((await fixture.request(replyPath, reply, firstTab.payload ? otherTab : undefined)).status).toBe(404);
    expect((await fixture.request(replyPath, reply, firstTab.payload ? undefined : otherTab)).ok).toBe(true);
    const replay = await jsonData(await fixture.request(path, input, firstTab.payload ? otherTab : undefined), resultSchema);
    expect(replay.payload).toBeUndefined();
    expect(replay.dispatch).toMatchObject({ dispatchId: result.dispatch.dispatchId, delivery: { status: 'accepted' } });
    expect(await jsonData(await fixture.request(statusPath, undefined, otherTab), resultSchema)).toEqual({ dispatch: replay.dispatch });
    expect((await fixture.statuses(another.id)).map(({ messageId, dispatch }) =>
      [messageId, dispatch.messageId, dispatch.dispatchId, dispatch.delivery])).toEqual(replyIds.map(id =>
      [id, id, replay.dispatch.dispatchId, { phase: 'settled', status: 'accepted', retryable: false }]));
    const differentCopy = await fixture.request(`${canvasTaskPath('another-copy')}/${input.operationId}`);
    expect(differentCopy.status).toBe(404);
    expect((await fixture.request(statusPath, undefined, { Authorization: 'Bearer ' + fixture.agentToken })).status).toBe(403);
  } finally { await fixture.close(); }
}, 30_000);

it('replays one shared local IDE receipt across tabs while a later comment waits for its own batch', async () => {
  const fixture = await agentFixture();
  try {
    const otherTab = { [uiSessionHeader]: randomUUID() };
    const destination = await fixture.choose(alpha);
    await fixture.choose(alpha, otherTab);
    const { thread: first } = await fixture.comment('Original pooled comment');
    const path = canvasTaskPath(fixture.workingCopyId);
    const input = {
      operationId: randomUUID(), expectedRevision: fixture.contentRevision, canvasId: 'canvas-landing', destination,
      threads: [{ threadId: first.id, expectedThreadVersion: first.threadVersion }],
    };
    const [a, b] = await Promise.all([
      fixture.request(path, input).then(response => jsonData(response, resultSchema)),
      fixture.request(path, input, otherTab).then(response => jsonData(response, resultSchema)),
    ]);
    expect(a.dispatch.dispatchId).toBe(b.dispatch.dispatchId);
    expect(await fixture.fake.sends()).toHaveLength(1);

    const { thread: added } = await fixture.comment('Queued after the lost acknowledgement');
    const nextThread = { threadId: added.id, expectedThreadVersion: added.threadVersion };
    const changed = await fixture.request(path, { ...input, threads: [...input.threads, nextThread] }, otherTab);
    expect(changed.status).toBe(409);
    const replay = await jsonData(await fixture.request(path, input, otherTab), resultSchema);
    expect(replay.dispatch).toMatchObject({ dispatchId: a.dispatch.dispatchId, delivery: { status: 'accepted' } });
    expect(await fixture.fake.sends()).toHaveLength(1);

    await jsonData(await fixture.request(path, { ...input, operationId: randomUUID(), threads: [nextThread] }, otherTab), resultSchema);
    const sends = await fixture.fake.sends();
    expect(sends).toHaveLength(2);
    expect(sends[0]?.body).toContain('Original pooled comment');
    expect(sends[1]?.body).toContain('Queued after the lost acknowledgement');
    expect(sends[1]?.body).not.toContain('Original pooled comment');
  } finally { await fixture.close(); }
}, 30_000);

it('exposes a local pool validation in progress and fences an absent operation across a restart', async () => {
  const fixture = await agentFixture();
  try {
    const destination = await fixture.choose(alpha);
    const threads = await Promise.all(['Removed', 'Kept', 'Added'].map(name => fixture.comment(name)));
    const refs = threads.map(({ thread }) => ({ threadId: thread.id, expectedThreadVersion: thread.threadVersion }));
    const path = canvasTaskPath(fixture.workingCopyId);
    const input = { operationId: randomUUID(), destination, expectedRevision: fixture.contentRevision,
      canvasId: 'canvas-landing', threads: refs.slice(0, 2) };
    const statusPath = path + '/' + input.operationId;
    const gate = pausePoolValidation(fixture.workspace, fixture.workingCopyId);
    const posting = fixture.request(path, input);
    try {
      await gate.entered;
      expect(await jsonData(await fixture.request(statusPath), pending)).toEqual({ pending: true });
      expect(await jsonData(await fixture.request(statusPath + '/fence', {}), pending)).toEqual({ pending: true });
      expect(await fixture.fake.sends()).toEqual([]);
    } finally { gate.resume(); await posting; }
    expect(await jsonData(await posting, resultSchema)).toMatchObject({ dispatch: { delivery: { status: 'accepted' } } });
    expect(await jsonData(await fixture.request(statusPath + '/fence', {}), resultSchema))
      .toMatchObject({ dispatch: { delivery: { status: 'accepted' } } });

    const delayed = { ...input, operationId: randomUUID() };
    const missedPath = path + '/' + delayed.operationId;
    expect((await fixture.request(missedPath)).status).toBe(404);
    expect(await jsonData(await fixture.request(missedPath + '/fence', {}), fenced)).toEqual({ fenced: true });
    await fixture.restart();
    const late = await fixture.request(path, delayed);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: 'operation_conflict' } });
    await jsonData(await fixture.request(path, { ...input, operationId: randomUUID(), threads: refs.slice(2) }), resultSchema);
    const sends = await fixture.fake.sends();
    expect(sends).toHaveLength(2);
    expect(sends[0]?.body).toContain(refs[1]?.threadId);
    expect(sends[1]?.body).toContain(refs[2]?.threadId);
    expect(sends[1]?.body).not.toContain(refs[1]?.threadId);
  } finally { await fixture.close(); }
}, 30_000);

it('rejects out-of-canvas, stale-revision and resolved threads before delivering one local IDE message', async () => {
  const fixture = await agentFixture();
  try {
    const first = (await fixture.comment('First local review')).thread;
    const second = (await fixture.comment('Second local review')).thread;
    const destination = await fixture.choose(alpha);
    const path = canvasTaskPath(fixture.workingCopyId);
    const request = {
      operationId: randomUUID(), expectedRevision: fixture.contentRevision, canvasId: 'canvas-landing', destination,
      threads: [first, second].map(thread => ({ threadId: thread.id, expectedThreadVersion: thread.threadVersion })),
    };
    for (const stale of [{ ...request, canvasId: 'canvas-admin' }, { ...request, expectedRevision: 'sha256:' + '0'.repeat(64) }]) {
      const denied = await fixture.request(path, stale);
      expect(denied.status).toBe(409);
      expect(await denied.json()).toMatchObject({ error: { code: 'source_conflict' } });
    }
    const resolved = await fixture.execute('design_set_comment_status', { workingCopyId: fixture.workingCopyId,
      threadId: second.id, expectedThreadVersion: second.threadVersion, status: 'resolved' });
    const rejected = await fixture.request(path, { ...request, threads: [first, resolved].map(thread => ({
      threadId: thread.id, expectedThreadVersion: thread.threadVersion,
    })) });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: { code: 'thread_conflict' } });
    expect(await fixture.fake.sends()).toEqual([]);

    const reopened = await fixture.execute('design_set_comment_status', { workingCopyId: fixture.workingCopyId,
      threadId: resolved.id, expectedThreadVersion: resolved.threadVersion, status: 'open' });
    const safe = { ...request, threads: [first, reopened].map(thread => ({ threadId: thread.id, expectedThreadVersion: thread.threadVersion })) };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await jsonData(await fixture.request(path, safe), resultSchema)).toMatchObject({ dispatch: { delivery: { status: 'accepted' } } });
    }
    const sends = await fixture.fake.sends();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ id: alpha, body: expect.stringContaining('First local review') });
    expect(sends[0]?.body).toContain('Second local review');
    expect(sends[0]?.body).toContain('threadId=' + first.id);
  } finally { await fixture.close(); }
}, 30_000);

it('exposes bridge validation in progress, fences late delivery and marks uncertain pool work terminal', async () => {
  const fixture = await externalEditorFixture();
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const owner = await fixture.session('designer');
    const headers = receiptHeaders(owner.headers);
    const pat = await issuePat(fixture, owner, 'Pool reconciliation PAT', ['read', 'review']);
    bridge = await openBridge(fixture, pat.secret);
    const destination = await selectTarget(fixture, owner.headers, 'orca');
    const [a, b, c] = [
      await bridgeComment(fixture, owner.headers, 'Removed'),
      await bridgeComment(fixture, owner.headers, 'Kept'),
      await bridgeComment(fixture, owner.headers, 'Added'),
    ];
    const path = canvasTaskPath(fixture.a.workingCopyId);
    const refs = (notes: typeof a[]) => notes.map(({ threadId }) => ({ threadId, expectedThreadVersion: 1 }));
    const input = { operationId: randomUUID(), destination, expectedRevision: fixture.a.contentRevision,
      canvasId: 'canvas-landing', threads: refs([a, b]) };
    const statusPath = path + '/' + input.operationId;
    const gate = pausePoolValidation(fixture.editor.workspace, fixture.a.workingCopyId);
    const posting = fixture.raw(path, headers, 'POST', input);
    try {
      await gate.entered;
      expect(result(await fixture.raw(statusPath, headers), pending)).toEqual({ pending: true });
      expect(result(await fixture.raw(statusPath + '/fence', headers, 'POST', {}), pending)).toEqual({ pending: true });
      expect(await bridge.next()).toBeNull();
    } finally { gate.resume(); await posting; }
    const first = await bridge.next();
    if (first?.kind !== 'deliver') throw new Error('The original pool was not offered.');
    expect(first.payload.commentPool?.artboards[0]?.threads.map(thread => thread.threadId)).toEqual([a.threadId, b.threadId]);
    expect((await bridge.start(first)).status).toBe(200);
    expect((await bridge.raw('result', { ...workIdentity(first), report: {
      outcome: { status: 'unknown', code: 'delivery_unknown', retry: 'none' },
    } })).status).toBe(200);
    const uncertain = { phase: 'settled', status: 'unknown', retryable: false };
    expect(result(await fixture.raw(statusPath, headers), resultSchema)).toMatchObject({ dispatch: { delivery: uncertain } });
    expect(result(await fixture.raw(path, headers, 'POST', input), resultSchema)).toMatchObject({ dispatch: { delivery: uncertain } });

    const delayed = { ...input, operationId: randomUUID() };
    const missedPath = path + '/' + delayed.operationId;
    expect((await fixture.raw(missedPath, headers)).status).toBe(404);
    expect(result(await fixture.raw(missedPath + '/fence', headers, 'POST', {}), fenced)).toEqual({ fenced: true });
    const late = await fixture.raw(path, headers, 'POST', delayed);
    expect(late.status).toBe(409);
    expect(errorCode(late)).toBe('operation_conflict');
    expect(await bridge.next()).toBeNull();

    result(await fixture.raw(path, headers, 'POST', { ...input, operationId: randomUUID(), threads: refs([c]) }), resultSchema);
    const fresh = await bridge.next();
    if (fresh?.kind !== 'deliver') throw new Error('Fresh discussion was not offered.');
    expect(fresh.payload.commentPool?.artboards[0]?.threads.map(thread => thread.threadId)).toEqual([c.threadId]);
  } finally { bridge?.close(); await fixture.close(); }
}, 30_000);

it('sends a single scoped work item through a personal bridge and disallows forwarding another account’s comment', async () => {
  const fixture = await externalEditorFixture();
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const owner = await fixture.session('designer');
    const other = await fixture.session('client');
    const pat = await issuePat(fixture, owner, 'Pool bridge PAT', ['read', 'review']);
    bridge = await openBridge(fixture, pat.secret);
    const destination = await selectTarget(fixture, owner.headers, 'orca');
    const own = await bridgeComment(fixture, owner.headers, 'First owned comment');
    const second = await bridgeComment(fixture, owner.headers, 'Second owned comment');
    const foreign = await bridgeComment(fixture, other.headers, 'Foreign comment');
    const ownReply = await fixture.success('design_reply_comment', {
      workingCopyId: foreign.workingCopyId, threadId: foreign.threadId, expectedThreadVersion: 1, body: 'Owned reply to foreign comment',
    }, owner.headers);
    const foreignReply = await fixture.success('design_reply_comment', {
      workingCopyId: own.workingCopyId, threadId: own.threadId, expectedThreadVersion: 1, body: 'Foreign reply to owned comment',
    }, other.headers);
    const ownReplyId = ownReply.messages.at(-1)?.id;
    const foreignReplyId = foreignReply.messages.at(-1)?.id;
    if (!ownReplyId || !foreignReplyId) throw new Error('Replies were not saved');
    const path = canvasTaskPath(fixture.a.workingCopyId);
    const headers = receiptHeaders(owner.headers);
    const request = { operationId: randomUUID(), expectedRevision: fixture.a.contentRevision, canvasId: 'canvas-landing', destination };
    const refs = (notes: typeof own[]) => notes.map(({ threadId }) => ({ threadId, expectedThreadVersion: 1 }));
    const foreignRef = { threadId: foreign.threadId, expectedThreadVersion: ownReply.threadVersion };
    const ownRef = { threadId: own.threadId, expectedThreadVersion: foreignReply.threadVersion };
    const statusPath = path + '/' + request.operationId;
    const missing = await fixture.raw(statusPath, headers);
    expect(missing.status).toBe(404);
    expect(errorCode(missing)).toBe(canvasTaskReceiptNotFound);
    expect((await fixture.raw(path, headers, 'POST', { ...request, threads: [ownRef, foreignRef] })).status).toBe(404);
    expect((await fixture.raw(path, headers, 'POST', { ...request,
      threads: [{ ...ownRef, replyIds: [foreignReplyId] }],
    })).status).toBe(404);
    expect(await bridge.next()).toBeNull();
    const direct = { workingCopyId: foreign.workingCopyId, messageId: ownReplyId, destination };
    const draft = { ...request, threads: [{ ...foreignRef, includeRoot: false, replyIds: [ownReplyId] }] };
    result(await fixture.raw(dispatchRoute(foreign.threadId), headers, 'POST', direct), resultSchema);
    const directWork = await bridge.next();
    if (directWork?.kind !== 'deliver') throw new Error('No direct reply was offered.');
    const blockedBatch = await fixture.raw(path, headers, 'POST', draft);
    expect(blockedBatch.status).toBe(409);
    expect(errorCode(blockedBatch)).toBe(replyDeliveryConflict);
    expect((await bridge.start(directWork)).status).toBe(200);
    expect((await bridge.raw('result', { ...workIdentity(directWork), report: {
      outcome: { status: 'failed', code: 'delivery_failed', retry: 'same-target' },
    } })).status).toBe(200);

    const posted = result(await fixture.raw(path, headers, 'POST', { ...request,
      threads: [ownRef, ...refs([second]), { ...foreignRef, includeRoot: false, replyIds: [ownReplyId] }],
    }), resultSchema);
    const work = await bridge.next();
    if (work?.kind !== 'deliver') throw new Error('No pool work was offered.');
    expect(work.payload.commentPool?.artboards[0]?.threads.map(thread => thread.threadId)).toEqual([own.threadId, second.threadId, foreign.threadId]);
    expect(work.payload.commentPool?.artboards[0]?.threads[2]?.replies).toMatchObject([
      { messageId: ownReplyId, text: 'Owned reply to foreign comment' },
    ]);
    expect(work.payload.comment.text).not.toContain('Foreign reply to owned comment');
    expect(await receipts(fixture, owner.headers, foreign.workingCopyId, foreign.threadId)).toMatchObject([
      { messageId: ownReplyId, dispatch: { dispatchId: posted.dispatch.dispatchId, delivery: { phase: 'preparing' } } },
    ]);
    expect((await bridge.start(work)).status).toBe(200);
    const retry = () => fixture.raw(dispatchRoute(foreign.threadId), headers, 'POST', { ...direct, retry: true });
    const pendingRetry = await retry();
    expect(pendingRetry.status).toBe(409);
    expect(errorCode(pendingRetry)).toBe(replyDeliveryConflict);
    expect((await bridge.raw('result', { ...workIdentity(work), report: { outcome: { status: 'accepted' } } })).status).toBe(200);
    const sentRetry = await retry();
    expect(sentRetry.status).toBe(409);
    expect(errorCode(sentRetry)).toBe(replyDeliveryConflict);
    expect(await bridge.next()).toBeNull();
    expect(result(await fixture.raw(statusPath, headers), resultSchema))
      .toMatchObject({ dispatch: { dispatchId: posted.dispatch.dispatchId, delivery: { status: 'accepted' } } });
    expect(await receipts(fixture, owner.headers, foreign.workingCopyId, foreign.threadId)).toMatchObject([
      { messageId: ownReplyId, dispatch: { messageId: ownReplyId, dispatchId: posted.dispatch.dispatchId, delivery: { status: 'accepted' } } },
    ]);
    expect(await receipts(fixture, other.headers, foreign.workingCopyId, foreign.threadId)).toEqual([]);
    const otherLookup = await fixture.raw(statusPath, receiptHeaders(other.headers));
    expect(otherLookup.status).toBe(404);
    expect(errorCode(otherLookup)).toBe(canvasTaskReceiptNotFound);
  } finally { bridge?.close(); await fixture.close(); }
}, 30_000);
