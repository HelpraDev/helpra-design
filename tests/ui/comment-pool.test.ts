import { afterEach, expect, it, vi } from 'vitest';
import { commentPoolRequestSchema, type CommentPoolRequest } from '../../src/contracts/comment-pool.js';
import { commentDeliveryModes, sentCommentCount } from '../../src/ui/commentPoolCopy.js';
import { deliveryFailureKey, replyDeliveryBlocked, replyDeliveryConfirmed, startDeliveryRequest, watchCommentReceipt } from '../../src/ui/commentDeliveryFailures.js';
import { poolItemKey, poolRequestThreads } from '../../src/ui/commentPoolItems.js';
import { commentPoolKey, CommentPoolStore, parsePoolState, type PoolLookupOutcome } from '../../src/ui/commentPoolState.js';

afterEach(() => vi.unstubAllGlobals());

it.each([undefined, 'personal-owner'])('keeps a reply reserved by direct retry in storage for owner %s', async owner => {
  storage();
  const scope = commentPoolKey(owner, 'copy', 'landing');
  const store = new CommentPoolStore(scope);
  const direct = poolItemKey('thread-1', 'retrying');
  const sibling = poolItemKey('thread-1', 'queued');
  await store.addItems([direct, sibling]);
  const key = deliveryFailureKey('copy', 'thread-1', 'retrying', owner);
  const { finish } = startDeliveryRequest(key);
  const blocked = (item: string) => item === direct && replyDeliveryBlocked(key);
  const guard = { blocked, refresh: async () => ({ confirmedFailure: false }) };
  const threads = poolRequestThreads([direct, sibling].map(key => ({ key, version: 2 })));
  try {
    const send = vi.fn(async (request: CommentPoolRequest) => {
      expect(request.threads).toEqual([{ threadId: 'thread-1', expectedThreadVersion: 2, includeRoot: false, replyIds: ['queued'] }]);
      expect(store.blocksReply(sibling)).toBe(true);
      expect(store.blocksReply(direct)).toBe(false);
      return 'delivered' as const;
    });
    expect(await store.submit({ ...draft, threads }, send, fencedAttempt, guard)).toEqual({ status: 'delivered', count: 1 });
    expect(await store.addItems([direct], blocked)).toBe(false);
    expect(new CommentPoolStore(scope).snapshot()).toMatchObject({ ids: [direct], sentIds: [sibling] });
    expect(send).toHaveBeenCalledOnce();
  } finally { finish(); }
  const sendRetry = vi.fn<(request: CommentPoolRequest) => Promise<'delivered'>>(async () => 'delivered');
  const failedReply = poolRequestThreads([{ key: direct, version: 2 }]);
  expect(await store.submit({ ...draft, threads: failedReply }, sendRetry, fencedAttempt, guard)).toEqual({ status: 'delivered', count: 1 });
  expect(sendRetry).toHaveBeenCalledWith(expect.objectContaining({ threads: failedReply }));
  expect(store.snapshot()).toMatchObject({ ids: [], sentIds: [direct, sibling] });
});

it.each(['delivered', 'unknown', 'pending'] as const)('reconciles a persisted %s reply before sending its sibling', async status => {
  storage();
  const scope = 'reload-' + status;
  const older = poolItemKey('thread-1', 'older');
  const sibling = poolItemKey('thread-1', 'sibling');
  const original = new CommentPoolStore(scope);
  await original.addItems([older, sibling]);
  const restored = new CommentPoolStore(scope);
  const receiptKey = deliveryFailureKey(scope, 'thread-1', 'older');
  expect(replyDeliveryBlocked(receiptKey)).toBe(false);
  const keys = [older, sibling];
  const threads = poolRequestThreads(keys.map(key => ({ key, version: 2 })));
  const request = { ...draft, threads };
  const refresh = vi.fn(async () => {
    watchCommentReceipt(receiptKey, true)({
      dispatchId: 'old-direct', targetId: 'host-bridge', targetName: 'Orca', updatedAt: '2026-12-03T12:00:00.000Z',
      status: status === 'pending' ? 'queued' : status === 'unknown' ? 'failed' : 'delivered',
      ...(status === 'unknown' ? { errorCode: 'delivery_unknown' } : {}),
    });
    if (replyDeliveryConfirmed(receiptKey)) await restored.remove(new Set([older]));
    return { confirmedFailure: false };
  });
  const dispatch = vi.fn<(batch: CommentPoolRequest) => Promise<'delivered'>>(async () => 'delivered');
  const guard = { blocked: (key: string) => key === older && replyDeliveryBlocked(receiptKey), refresh };
  expect(await restored.submit(request, dispatch, fencedAttempt, guard)).toEqual({ status: 'delivered', count: 1 });
  expect(refresh).toHaveBeenCalledWith(keys);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    threads: [{ threadId: 'thread-1', expectedThreadVersion: 2, includeRoot: false, replyIds: ['sibling'] }],
  }));
  expect(restored.snapshot().ids).toEqual(status === 'delivered' ? [] : [older]);
  expect(replyDeliveryConfirmed(receiptKey)).toBe(status === 'delivered');
});

it('rebuilds a fenced conflicting batch with a fresh operation for the unaffected reply', async () => {
  storage();
  const store = new CommentPoolStore('conflict');
  const racing = poolItemKey('thread-1', 'racing');
  const sibling = poolItemKey('thread-1', 'sibling');
  const keys = [racing, sibling];
  await store.addItems(keys);
  const threads = poolRequestThreads(keys.map(key => ({ key, version: 2 })));
  const blocked = new Set<string>();
  const refresh = vi.fn(async () => ({ confirmedFailure: false })).mockImplementationOnce(async () => ({ confirmedFailure: false }))
    .mockImplementationOnce(async () => {
      blocked.add(racing);
      return { confirmedFailure: false };
    });
  const dispatch = vi.fn<(batch: CommentPoolRequest) => Promise<'conflict' | 'delivered'>>()
    .mockResolvedValueOnce('conflict').mockResolvedValueOnce('delivered');
  expect(await store.submit({ ...draft, threads }, dispatch, fencedAttempt, { blocked: key => blocked.has(key), refresh }))
    .toEqual({ status: 'delivered', count: 1 });
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls.map(([batch]) => batch.threads[0]?.replyIds)).toEqual([['racing', 'sibling'], ['sibling']]);
  expect(dispatch.mock.calls[0]?.[0].operationId).not.toBe(dispatch.mock.calls[1]?.[0].operationId);
  expect(store.snapshot()).toMatchObject({ ids: [racing], sentIds: [sibling] });
});

it.each([
  { confirmedFailure: true, replacement: 'delivered', submissions: 2, outcome: 'delivered' },
  { confirmedFailure: true, replacement: 'conflict', submissions: 2, outcome: 'failed' },
  { confirmedFailure: false, replacement: 'delivered', submissions: 1, outcome: 'failed' },
] as const)('bounds conflict recovery to $submissions submissions with confirmedFailure=$confirmedFailure and replacement=$replacement',
  async ({ confirmedFailure, replacement, submissions, outcome }) => {
    storage();
    const store = new CommentPoolStore('cleared-conflict');
    const keys = [poolItemKey('thread-1', 'racing'), poolItemKey('thread-1', 'sibling')];
    await store.addItems(keys);
    const threads = poolRequestThreads(keys.map(key => ({ key, version: 2 })));
    const dispatch = vi.fn<(batch: CommentPoolRequest) => Promise<'conflict' | 'delivered'>>()
      .mockResolvedValue('conflict').mockResolvedValueOnce('conflict').mockResolvedValueOnce(replacement);
    const refresh = vi.fn(async () => ({ confirmedFailure })).mockResolvedValueOnce({ confirmedFailure: false });
    const result = await store.submit({ ...draft, threads }, dispatch, fencedAttempt, { blocked: () => false, refresh });
    expect(result).toEqual(outcome === 'delivered' ? { status: 'delivered', count: 2 } : { status: 'failed' });
    expect(dispatch).toHaveBeenCalledTimes(submissions);
    expect(new Set(dispatch.mock.calls.map(([batch]) => batch.operationId)).size).toBe(submissions);
    for (const [batch] of dispatch.mock.calls) expect(batch.threads).toEqual(threads);
    expect(store.snapshot().ids).toEqual(outcome === 'delivered' ? [] : keys);
  });

it('labels the four composer delivery actions in both languages', () => {
  expect(commentDeliveryModes.ru).toMatchObject({ send: 'Отправить', queue: 'В очередь', pool: 'В пул', save: 'Сохранить' });
  expect(commentDeliveryModes.en).toMatchObject({ send: 'Send', queue: 'Queue', pool: 'Add to pool', save: 'Save' });
});

const draft = {
  canvasId: 'canvas-landing', expectedRevision: 'sha256:' + 'a'.repeat(64),
  destination: { providerId: 'host', instanceId: 'desktop-host', targetRef: 'agent' },
  threads: [{ threadId: 'thread-1', expectedThreadVersion: 1 }],
} satisfies Omit<CommentPoolRequest, 'operationId'>;
const fencedAttempt = async () => 'fenced' as const;

function storage() {
  const local = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => local.set(key, value),
    removeItem: (key: string) => local.delete(key),
  });
  type Run = (lock: { name: string }) => unknown;
  vi.stubGlobal('navigator', { locks: {
    request: (name: string, options: Run | { ifAvailable: boolean }, run?: Run) =>
      Promise.resolve((typeof options === 'function' ? options : run)?.({ name })),
  } });
  return local;
}

it('persists queue markers and isolates owners, working copies and canvases', async () => {
  const local = storage();
  const key = commentPoolKey('owner', 'copy', 'landing');
  local.set(key, '["thread-1"]'); // The original queue format is an array of thread IDs.
  const store = new CommentPoolStore(key);
  expect(store.snapshot().ids).toEqual(['thread-1']);
  expect(await store.addItems(['thread-2'])).toBe(true);
  expect(await store.addItems(['thread-1'])).toBe(false);
  expect(local.get(key)).toBe('{"ids":["thread-1","thread-2"]}');
  expect(new CommentPoolStore(key).snapshot().ids).toEqual(['thread-1', 'thread-2']);
  for (const [owner, copy, canvas] of [['other', 'copy', 'landing'], ['owner', 'other', 'landing'], ['owner', 'copy', 'admin']] as const) {
    expect(new CommentPoolStore(commentPoolKey(owner, copy, canvas)).snapshot().ids).toEqual([]);
  }
  await store.remove(new Set(['thread-1']));
  expect(new CommentPoolStore(key).snapshot().ids).toEqual(['thread-2']);
  await store.clear();
  expect(local.has(key)).toBe(false);
});

it('prevents parallel submits in one tab and advances after an explicit failure', async () => {
  storage();
  const store = new CommentPoolStore('local');
  await store.addItems(['thread-1']);
  const dispatch = vi.fn<(request: CommentPoolRequest) => Promise<'failed'>>(async () => 'failed');
  const firstSubmit = store.submit(draft, dispatch, fencedAttempt);
  expect(store.snapshot().sending).toBe(true);
  expect(await store.submit(draft, dispatch, fencedAttempt)).toBeUndefined();
  expect(await firstSubmit).toEqual({ status: 'failed' });
  expect(store.snapshot().attempt).toBeUndefined();
  expect(store.snapshot().sending).toBe(false);
  expect(store.snapshot().ids).toEqual(['thread-1']);
  await store.submit(draft, dispatch, fencedAttempt);
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[0]?.[0].operationId).not.toBe(dispatch.mock.calls[1]?.[0].operationId);
});

it('reconciles the saved attempt after another tab edits the rest of the queue', async () => {
  storage();
  const store = new CommentPoolStore('local');
  await store.addItems(['thread-1']);
  await store.submit(draft, async () => 'unconfirmed', fencedAttempt);
  const attempt = store.snapshot().attempt;
  expect(attempt?.threads).toEqual(draft.threads);

  const other = new CommentPoolStore('local');
  expect(other.snapshot().attempt).toEqual(attempt);
  await other.addItems(['unrelated']);
  await other.remove(new Set(['unrelated']));
  await other.addItems(['thread-2']);
  const dispatch = vi.fn<(request: CommentPoolRequest) => Promise<'delivered'>>(async () => 'delivered');
  const newDraft = { ...draft, threads: [{ threadId: 'thread-2', expectedThreadVersion: 1 }] };
  expect(await other.submit(newDraft, dispatch, fencedAttempt)).toEqual({ status: 'delivered', count: 1 });
  expect(dispatch).toHaveBeenCalledWith(attempt);
  expect(other.snapshot().ids).toEqual(['thread-2']);
  expect(other.snapshot().attempt).toBeUndefined();
  expect(new CommentPoolStore('local').snapshot().sentIds).toEqual(['thread-1']);
});

it.each(['clear', 'remove'] as const)('fences an absent receipt after %s before sending the edited queue', async edit => {
  storage();
  const store = new CommentPoolStore('local');
  await store.addItems(['thread-1']);
  await store.submit(draft, async () => 'unconfirmed', fencedAttempt);
  const originalAttempt = store.snapshot().attempt;
  if (!originalAttempt) throw new Error('Missing stored attempt');

  const other = new CommentPoolStore('local');
  if (edit === 'clear') await other.clear();
  else await other.remove(new Set(['thread-1']));
  const saved = new CommentPoolStore('local').snapshot();
  expect(saved.attempt).toBeUndefined();
  expect(saved).toMatchObject({ ids: [], reconcileOnly: { operationId: originalAttempt.operationId, threadIds: ['thread-1'] } });
  await other.addItems(['thread-2']);

  const lookup = vi.fn(fencedAttempt);
  const dispatch = vi.fn<(request: CommentPoolRequest) => Promise<'delivered'>>(async () => 'delivered');
  const newDraft = { ...draft, threads: [{ threadId: 'thread-2', expectedThreadVersion: 1 }] };
  expect(await other.submit(newDraft, dispatch, lookup)).toEqual({ status: 'delivered', count: 1 });
  expect(lookup).toHaveBeenCalledExactlyOnceWith(originalAttempt.operationId);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ ...newDraft, operationId: expect.any(String) });
  expect(dispatch.mock.calls[0]?.[0].operationId).not.toEqual(originalAttempt.operationId);
  expect(other.snapshot().ids).toEqual([]);
});

it.each(['delivered', 'unknown'] as const)('prunes a %s passive receipt before sending the remaining discussion', async outcome => {
  storage();
  const store = new CommentPoolStore('local');
  const thread = (threadId: string) => ({ threadId, expectedThreadVersion: 1 });
  await store.addItems(['thread-1']);
  await store.addItems(['thread-2']);
  await store.submit({ ...draft, threads: [thread('thread-1'), thread('thread-2')] }, async () => 'unconfirmed', fencedAttempt);
  const original = store.snapshot().attempt;
  if (!original) throw new Error('Missing stored attempt');
  await new CommentPoolStore('local').remove(new Set(['thread-1']));
  const other = new CommentPoolStore('local');
  await other.addItems(['thread-3']);
  const next = { ...draft, threads: [thread('thread-2'), thread('thread-3')] };
  const lookup = vi.fn<(operationId: string) => Promise<PoolLookupOutcome>>()
    .mockResolvedValueOnce('unconfirmed').mockResolvedValueOnce(outcome);
  const dispatch = vi.fn<(request: CommentPoolRequest) => Promise<'delivered'>>(async () => 'delivered');

  expect(await other.submit(next, dispatch, lookup)).toEqual({ status: 'unconfirmed' });
  expect(dispatch).not.toHaveBeenCalled();
  expect(other.snapshot().reconcileOnly?.threadIds).toEqual(['thread-1', 'thread-2']);
  if (outcome === 'unknown') {
    expect(await other.submit(next, dispatch, lookup)).toEqual({ status: 'unknown' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(other.snapshot()).toMatchObject({ ids: ['thread-3'] });
    expect(other.snapshot().reconcileOnly).toBeUndefined();
    expect(await other.submit({ ...next, threads: [thread('thread-3')] }, dispatch, lookup)).toEqual({ status: 'delivered', count: 1 });
  } else {
    expect(await other.submit(next, dispatch, lookup)).toEqual({ status: 'delivered', count: 1 });
  }
  expect(lookup.mock.calls).toEqual([[original.operationId], [original.operationId]]);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ ...draft, operationId: expect.any(String), threads: [thread('thread-3')] });
  expect(dispatch.mock.calls[0]?.[0].operationId).not.toBe(original.operationId);
  expect(other.snapshot().reconcileOnly).toBeUndefined();
  expect(other.snapshot().ids).toEqual([]);
});

it('retires the threads of an unknown receipt and keeps new threads sendable', async () => {
  storage();
  const store = new CommentPoolStore('local');
  await store.addItems(['thread-1']);
  const other = new CommentPoolStore('local');
  expect(await store.submit(draft, async () => {
    await other.addItems(['thread-2']);
    return 'unknown';
  }, fencedAttempt)).toEqual({ status: 'unknown' });

  const restored = new CommentPoolStore('local');
  expect(restored.snapshot().attempt).toBeUndefined();
  expect(restored.snapshot().ids).toEqual(['thread-2']);
  expect(restored.snapshot().sentIds).toBeUndefined();
  const newDraft = { ...draft, threads: [{ threadId: 'thread-2', expectedThreadVersion: 1 }] };
  const dispatch = vi.fn<(request: CommentPoolRequest) => Promise<'delivered'>>(async () => 'delivered');
  expect(await restored.submit(newDraft, dispatch, fencedAttempt)).toEqual({ status: 'delivered', count: 1 });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ ...newDraft, operationId: expect.any(String) });
});

it('sanitizes persisted thread IDs, validates batch references and pluralizes the receipt', () => {
  expect(parsePoolState('["thread_1","thread_1"]')).toEqual({ ids: ['thread_1'] });
  expect(parsePoolState('{"thread_1":true}')).toEqual({ ids: [] });
  const batch = { ...draft, operationId: '605bd511-a551-434d-804a-3a04c6268081' };
  expect(commentPoolRequestSchema.safeParse(batch).success).toBe(true);
  expect(parsePoolState(JSON.stringify({ ids: ['thread-2'], attempt: batch }))).toEqual({
    ids: ['thread-2'], reconcileOnly: { operationId: batch.operationId, threadIds: ['thread-1'] },
  });
  expect(commentPoolRequestSchema.safeParse({ ...batch, threads: [...batch.threads, ...batch.threads] }).success).toBe(false);
  expect([1, 2, 5, 11, 21].map(count => sentCommentCount('ru', count))).toEqual([
    'Отправлено 1 комментарий', 'Отправлено 2 комментария', 'Отправлено 5 комментариев',
    'Отправлено 11 комментариев', 'Отправлено 21 комментарий',
  ]);
  expect(sentCommentCount('en', 1)).toBe('Sent 1 comment');
});

it('counts a root comment and each queued reply once, and removes only the selected reply', async () => {
  storage();
  const store = new CommentPoolStore('local');
  const keys = ['thread-1', poolItemKey('thread-1', 'reply-1'), poolItemKey('thread-1', 'reply-2'), 'thread-2'];
  const ordinary = poolItemKey('thread-1', 'ordinary-reply');
  await store.addItems(keys);
  await store.addItems(keys);
  expect(store.snapshot().ids).toEqual(keys);
  await store.remove(new Set([poolItemKey('thread-1', 'reply-1')]));
  const remaining = store.snapshot().ids;
  expect(remaining).toHaveLength(3);
  expect(remaining).not.toContain(ordinary);
  const threads = poolRequestThreads(remaining.map(key => ({ key, version: 4 })));
  expect(threads).toEqual([
    { threadId: 'thread-1', expectedThreadVersion: 4, replyIds: ['reply-2'] },
    { threadId: 'thread-2', expectedThreadVersion: 4 },
  ]);
  const dispatch = vi.fn(async () => 'delivered' as const);
  expect(await store.submit({ ...draft, threads }, dispatch, fencedAttempt)).toEqual({ status: 'delivered', count: 3 });
  expect(store.snapshot().sentIds).toEqual(remaining);
  expect(dispatch).toHaveBeenCalledOnce();
});

it('reconciles a removed reply without resending its siblings or losing new ones in the same thread', async () => {
  storage();
  const store = new CommentPoolStore('local');
  const removed = poolItemKey('thread-1', 'reply-1');
  const kept = poolItemKey('thread-1', 'reply-2');
  const added = poolItemKey('thread-1', 'reply-3');
  await store.addItems(['thread-1', removed, kept]);
  const old = { ...draft, threads: [{ threadId: 'thread-1', expectedThreadVersion: 3, replyIds: ['reply-1', 'reply-2'] }] };
  await store.submit(old, async () => 'unconfirmed', fencedAttempt);
  const operation = store.snapshot().attempt?.operationId;
  const otherTab = new CommentPoolStore('local');
  await otherTab.remove(new Set([removed]));
  await otherTab.addItems([added]);
  const next = { ...draft, threads: poolRequestThreads(otherTab.snapshot().ids.map(key => ({ key, version: 4 }))) };
  const lookup = vi.fn(async () => 'delivered' as const);
  const dispatch = vi.fn(async () => 'delivered' as const);
  expect(await otherTab.submit(next, dispatch, lookup)).toEqual({ status: 'delivered', count: 1 });
  expect(lookup).toHaveBeenCalledExactlyOnceWith(operation);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    ...draft, operationId: expect.any(String),
    threads: [{ threadId: 'thread-1', expectedThreadVersion: 4, includeRoot: false, replyIds: ['reply-3'] }],
  });
  expect(otherTab.snapshot()).toMatchObject({ ids: [], sentIds: [added, 'thread-1', removed, kept] });
});
