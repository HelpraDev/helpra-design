import { afterEach, expect, it, vi } from 'vitest';
import type { AgentDeliveryReceipt } from '../../src/contracts/agent-delivery.js';
import type { AgentDispatch } from '../../src/contracts/agent-targets.js';
import { DesignClient } from '../../src/ui/api.js';
import { createCommentStatusRetry, displayedCommentReceipt } from '../../src/ui/CommentDeliveryStatus.js';
import { createCommentReceiptSnapshot, currentCommentReceipt, currentDeliveryFailure, deliveryFailureKey, forgetThreadDelivery,
  hasNewPendingCommentReceipt, isDeliveryInProgress,
  maxRetainedPendingCommentReceipts, maxRetainedSettledCommentReceipts, reconcileCommentReceipt, rememberCommentDelivery,
  replyDeliveryBlocked, retainThreadPendingReceipts, setDeliveryFailure,
  startDeliveryRequest, subscribePendingCommentReceipts, watchCommentReceipt, type CommentReceiptConflict } from '../../src/ui/commentDeliveryFailures.js';
import { poolItemKey } from '../../src/ui/commentPoolItems.js';
import { refreshPoolReplyReceipts } from '../../src/ui/commentPoolReceipts.js';

const batch: AgentDispatch = {
  dispatchId: 'batch', targetId: 'orca', targetName: 'Orca', status: 'queued', updatedAt: '2026-12-04T12:00:00.000Z',
};
const direct: AgentDispatch = { ...batch, dispatchId: 'direct', status: 'failed', updatedAt: '2026-12-04T11:59:00.000Z' };

afterEach(() => vi.unstubAllGlobals());

it('replaces a released batch reservation with the older direct receipt selected by the server', () => {
  const key = deliveryFailureKey('copy', 'released', 'reply');
  expect(reconcileCommentReceipt(batch, direct)).toEqual(direct);
  expect(reconcileCommentReceipt(batch)).toBeUndefined();
  expect(reconcileCommentReceipt(direct)).toEqual(direct);
  watchCommentReceipt(key, true)(batch);
  watchCommentReceipt(key)(direct);
  expect(currentCommentReceipt(key)).toEqual(direct);
  watchCommentReceipt(key)(undefined);
  expect(currentCommentReceipt(key)).toEqual(direct);
});

it('retains an in-flight direct receipt when the list briefly omits it', () => {
  const key = deliveryFailureKey('copy', 'direct-pending', 'root');
  const pending = { ...batch, dispatchId: 'direct' };
  rememberCommentDelivery(key, pending);
  watchCommentReceipt(key)(undefined);
  expect(currentCommentReceipt(key)).toEqual(pending);
});

it.each(['pending', 'delivered'] as const)('accepts a fresher %s receipt with another dispatch ID after a concurrent status read', phase => {
  const thread = 'concurrent-' + phase;
  const key = deliveryFailureKey('copy', thread, 'reply');
  const baseline = phase === 'pending' ? direct : batch;
  const incoming = phase === 'pending' ? batch : { ...direct, status: 'delivered' as const, updatedAt: '2026-12-04T12:01:00.000Z' };
  const discussion = watchCommentReceipt(key, true);
  watchCommentReceipt(key, true)(baseline);
  expect(discussion(incoming)).toBeUndefined();
  expect(displayedCommentReceipt(currentCommentReceipt(key), baseline)).toEqual(incoming);
  forgetThreadDelivery('copy', thread);
});

it('asks for confirmation when overlapping reads cannot order a reservation and a failure', () => {
  const key = deliveryFailureKey('copy', 'confirm-reservation', 'reply');
  const failure = { ...direct, updatedAt: batch.updatedAt };
  const discussion = watchCommentReceipt(key, true);
  watchCommentReceipt(key, true)(failure);
  expect(discussion(batch)).toMatchObject({ dispatchId: batch.dispatchId, baseline: failure });
  expect(currentCommentReceipt(key)).toEqual(failure);
  watchCommentReceipt(key, true)(batch);
  expect(currentCommentReceipt(key)).toEqual(batch);
  forgetThreadDelivery('copy', 'confirm-reservation');
});

it.each([false, true])('fences an overlapping read of a released reservation (restored failure: %s)', withFailure => {
  const key = deliveryFailureKey('copy', 'release-race', 'reply');
  watchCommentReceipt(key, true)(batch);
  const outdated = watchCommentReceipt(key, true);
  const restored = withFailure ? direct : undefined;
  watchCommentReceipt(key, true)(restored);
  outdated({ ...batch, updatedAt: '2026-12-04T12:01:00.000Z' });
  expect(currentCommentReceipt(key)).toEqual(restored);
  forgetThreadDelivery('copy', 'release-race');
});

it.each([false, true])('accepts a newer dispatch from a read overlapping a release (restored failure: %s)', withFailure => {
  const key = deliveryFailureKey('copy', 'release-race', 'reply');
  watchCommentReceipt(key, true)(batch);
  const discussion = watchCommentReceipt(key, true);
  watchCommentReceipt(key, true)(withFailure ? direct : undefined);
  const newer = { ...batch, dispatchId: 'next-batch', updatedAt: '2026-12-04T12:01:00.000Z' };
  discussion(newer);
  expect(currentCommentReceipt(key)).toEqual(newer);
  forgetThreadDelivery('copy', 'release-race');
});

it('compares late reservations with the release floor instead of the restored failure date', () => {
  const key = deliveryFailureKey('copy', 'release-floor', 'reply');
  watchCommentReceipt(key, true)(batch);
  const delayed = watchCommentReceipt(key, true);
  const ambiguous = watchCommentReceipt(key, true);
  watchCommentReceipt(key, true)(direct);
  const staleReservation = { ...batch, dispatchId: 'past-reservation', updatedAt: '2026-12-04T11:59:30.000Z' };
  delayed(staleReservation);
  expect(currentCommentReceipt(key)).toEqual(direct);
  const atRelease = { ...batch, dispatchId: 'new-reservation' };
  expect(ambiguous(atRelease)).toMatchObject({ dispatchId: atRelease.dispatchId, baseline: direct, releaseFloor: batch.updatedAt });
  expect(currentCommentReceipt(key)).toEqual(direct);

  // A read that began after release can still overlap another update to the restored failure.
  const afterRelease = watchCommentReceipt(key, true);
  const newFailure = { ...direct, updatedAt: '2026-12-04T11:59:10.000Z' };
  watchCommentReceipt(key, true)(newFailure);
  afterRelease(staleReservation);
  watchCommentReceipt(key, true)(staleReservation);
  expect(currentCommentReceipt(key)).toEqual(newFailure);
  watchCommentReceipt(key, true)(atRelease);
  expect(currentCommentReceipt(key)).toEqual(atRelease);
  forgetThreadDelivery('copy', 'release-floor');
});

it('allows one confirmation for each conflicting message and dispatch while another conflict remains', () => {
  const retry = createCommentStatusRetry();
  const conflict = (dispatchId: string) => ({ dispatchId, baseline: direct, releaseFloor: batch.updatedAt });
  const first = ['reply-1', conflict('batch-1')] as const;
  const second = ['reply-2', conflict('batch-1')] as const;
  const third = ['reply-1', conflict('batch-2')] as const;
  expect(retry.confirmNewConflicts(new Map([first]))).toBe(true);
  expect(retry.confirmNewConflicts(new Map([first, second]))).toBe(true);
  expect(retry.confirmNewConflicts(new Map([first, second]))).toBe(false);
  expect(retry.confirmNewConflicts(new Map([third, second]))).toBe(true);
  expect(retry.confirmNewConflicts(new Map([second]))).toBe(false);
  expect(retry.confirmNewConflicts(new Map())).toBe(false);
  expect(retry.confirmNewConflicts(new Map([second]))).toBe(true);
});

it('confirms the same reservation once more when an overlapping read changes the restored failure', () => {
  const key = deliveryFailureKey('copy', 'updated-release-floor', 'reply');
  const retry = createCommentStatusRetry();
  const pending = { ...batch, dispatchId: 'next-batch' };
  const confirm = (conflict: CommentReceiptConflict | undefined) => {
    expect(conflict).toBeDefined();
    return retry.confirmNewConflicts(new Map(conflict ? [[key, conflict]] : []));
  };
  try {
    watchCommentReceipt(key, true)(batch);
    const first = watchCommentReceipt(key, true);
    watchCommentReceipt(key, true)(direct);
    expect(confirm(first(pending))).toBe(true);

    const checking = watchCommentReceipt(key, true);
    const newerFailure = { ...direct, updatedAt: '2026-12-04T11:59:30.000Z' };
    watchCommentReceipt(key, true)(newerFailure);
    const conflict = checking(pending);
    expect(confirm(conflict)).toBe(true);
    expect(confirm(conflict)).toBe(false);
    expect(currentCommentReceipt(key)).toEqual(newerFailure);
    const accepted = { ...pending, status: 'delivered' as const };
    watchCommentReceipt(key, true)(accepted);
    expect(currentCommentReceipt(key)).toEqual(accepted);
  } finally {
    forgetThreadDelivery('copy', 'updated-release-floor');
  }
});

it.each(['older', 'tied', 'still ambiguous'] as const)('makes a bounded pool confirmation at the release floor (%s)', async scenario => {
  const workingCopyId = 'copy', threadId = 'pool-release-floor', messageId = 'reply';
  const key = deliveryFailureKey(workingCopyId, threadId, messageId);
  const pending = { ...batch, dispatchId: 'dsp_' + '2'.repeat(32),
    updatedAt: scenario === 'older' ? '2026-12-04T11:59:30.000Z' : batch.updatedAt };
  const accepted = { ...pending, status: 'delivered' as const };
  watchCommentReceipt(key, true)(batch);
  const reply = (dispatch: AgentDispatch) => Response.json({ ok: true, data: [{ messageId, dispatch }] });
  const fetchStatuses = vi.fn(async () => {
    if (fetchStatuses.mock.calls.length === 1) {
      watchCommentReceipt(key, true)(direct);
      return reply(pending);
    }
    if (scenario === 'still ambiguous') {
      watchCommentReceipt(key, true)({ ...direct, updatedAt: '2026-12-04T11:59:30.000Z' });
      return reply(pending);
    }
    return reply(accepted);
  });
  vi.stubGlobal('fetch', fetchStatuses);
  try {
    const client = new DesignClient('', 'http://localhost:4000');
    const result = await refreshPoolReplyReceipts(client, workingCopyId, [poolItemKey(threadId, messageId)]);
    expect(fetchStatuses).toHaveBeenCalledTimes(scenario === 'older' ? 1 : 2);
    expect(result.confirmedFailure).toBe(false);
    expect(currentCommentReceipt(key)).toMatchObject({ status: scenario === 'tied' ? 'delivered' : 'failed' });
  } finally {
    forgetThreadDelivery(workingCopyId, threadId);
  }
});

it.each(['older pending', 'tied pending', 'newer pending', 'delivered'] as const)(
  'keeps the release floor through pool confirmation after the cache is cleared (%s)', async scenario => {
    const workingCopyId = 'copy', threadId = 'empty-release-floor', messageId = 'reply';
    const key = deliveryFailureKey(workingCopyId, threadId, messageId);
    const released = { ...batch, updatedAt: '2026-12-04T12:00:04.000Z' };
    const tied = { ...released, dispatchId: 'dsp_' + '3'.repeat(32) };
    const verified: AgentDispatch = {
      ...tied, status: scenario === 'delivered' ? 'delivered' : 'queued',
      updatedAt: scenario === 'tied pending' ? tied.updatedAt
        : `2026-12-04T12:00:${scenario === 'newer pending' ? '05' : '03'}.000Z`,
    };
    const response = (dispatch: AgentDispatch) => Response.json({ ok: true, data: [{ messageId, dispatch }] });
    const fetchStatuses = vi.fn()
      .mockImplementationOnce(async () => {
        watchCommentReceipt(key, true)(undefined);
        expect(currentCommentReceipt(key)).toBeUndefined();
        return response(tied);
      })
      .mockImplementationOnce(async () => response(verified));
    vi.stubGlobal('fetch', fetchStatuses);
    try {
      watchCommentReceipt(key, true)(released);
      const client = new DesignClient('', 'http://localhost:4000');
      await refreshPoolReplyReceipts(client, workingCopyId, [poolItemKey(threadId, messageId)]);
      expect(fetchStatuses).toHaveBeenCalledTimes(2);
      expect(currentCommentReceipt(key)).toEqual(scenario === 'older pending' ? undefined : verified);
      expect(replyDeliveryBlocked(key)).toBe(scenario !== 'older pending');
    } finally {
      forgetThreadDelivery(workingCopyId, threadId);
    }
  });

it('signals a pending receipt found by a pool check without local dispatch activity', async () => {
  const workingCopyId = 'copy', threadId = 'pool-check', messageId = 'reply';
  const key = deliveryFailureKey(workingCopyId, threadId, messageId);
  const changed = vi.fn();
  const unsubscribe = subscribePendingCommentReceipts(createCommentReceiptSnapshot([{ key }]), changed);
  const queued = { ...batch, dispatchId: 'dsp_' + '1'.repeat(32) };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ok: true, data: [{ messageId, dispatch: queued }] })));
  try {
    await refreshPoolReplyReceipts(new DesignClient('', 'http://localhost:4000'), workingCopyId, [poolItemKey(threadId, messageId)]);
    expect(isDeliveryInProgress(key)).toBe(false);
    expect(currentCommentReceipt(key)).toEqual(queued);
    expect(changed).toHaveBeenCalledTimes(1);

    const dispatch = startDeliveryRequest(key);
    dispatch.finish();
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
    forgetThreadDelivery(workingCopyId, threadId);
  }
});

it.each(['exhausted', 'backing off', 'reading the last retry'] as const)('handles a newer pending revision while polling is %s', async state => {
  const workingCopyId = 'copy', threadId = 'pending-revision', messageId = 'reply';
  const key = deliveryFailureKey(workingCopyId, threadId, messageId);
  const preparing: AgentDeliveryReceipt = {
    schemaVersion: 2, dispatchId: 'dsp_' + '1'.repeat(32), messageId, attempt: 1,
    destination: { providerId: 'orca', instanceId: 'local', targetRef: 'task' },
    targetLabel: 'Orca', delivery: { phase: 'preparing' }, updatedAt: '2026-12-04T12:00:00.000Z',
  };
  const sending: AgentDeliveryReceipt = { ...preparing, delivery: { phase: 'sending' }, updatedAt: '2026-12-04T12:00:01.000Z' };
  watchCommentReceipt(key, true)(preparing);
  const retry = createCommentStatusRetry();
  const failedRead = { failed: true, missingPoolReceipt: false, pending: true };
  expect(retry.delay(failedRead)).toBe(250);
  if (state !== 'backing off') {
    expect([retry.delay(failedRead), retry.delay(failedRead)]).toEqual([1000, 3200]);
    if (state === 'exhausted') expect(retry.delay(failedRead)).toBeUndefined();
  }
  const snapshot = createCommentReceiptSnapshot([{ key }]);
  const observed = snapshot();
  const read = vi.fn();
  const progress = vi.fn(() => {
    if (retry.resume('pending-receipt')) read();
  });
  const unsubscribe = subscribePendingCommentReceipts(snapshot, progress);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, data: [{ messageId, dispatch: sending }] })));
  try {
    const client = new DesignClient('', 'http://localhost:4000');
    const keys = [poolItemKey(threadId, messageId)];
    await refreshPoolReplyReceipts(client, workingCopyId, keys);
    await refreshPoolReplyReceipts(client, workingCopyId, keys);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(currentCommentReceipt(key)).toEqual(sending);
    expect(read).toHaveBeenCalledTimes(state === 'exhausted' ? 1 : 0);
    if (state === 'exhausted') {
      expect(retry.delay(failedRead)).toBe(250);
    } else {
      const pendingAdvanced = hasNewPendingCommentReceipt(observed, snapshot());
      expect(pendingAdvanced).toBe(true);
      expect(retry.delay({ ...failedRead, pendingAdvanced })).toBe(state === 'backing off' ? 1000 : 0);
      if (state === 'reading the last retry') {
        expect(retry.resume('pending-receipt')).toBe(false);
        expect(retry.delay(failedRead)).toBe(250);
      }
    }
  } finally {
    unsubscribe();
    forgetThreadDelivery(workingCopyId, threadId);
  }
});

it.each([false, true])('reconciles a released reservation after the last failed status read (older failure: %s)', async withFailure => {
  const workingCopyId = 'copy', threadId = 'released-batch', messageId = 'reply';
  const key = deliveryFailureKey(workingCopyId, threadId, messageId);
  const pending = { ...batch, dispatchId: 'dsp_' + '1'.repeat(32) };
  const restored = withFailure ? { ...direct, dispatchId: 'dsp_' + '2'.repeat(32) } : undefined;
  watchCommentReceipt(key, true)(pending);
  const read = createCommentReceiptSnapshot([{ key }]);
  const observed = read();
  const retry = createCommentStatusRetry();
  const failedRead = { failed: true, missingPoolReceipt: false, pending: true };
  expect(Array.from({ length: 4 }, () => retry.delay(failedRead))).toEqual([250, 1000, 3200, undefined]);
  const data = restored ? [{ messageId, dispatch: restored }] : [];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, data })));
  try {
    await refreshPoolReplyReceipts(new DesignClient('', 'http://localhost:4000'), workingCopyId, [poolItemKey(threadId, messageId)]);
    expect(read()).not.toBe(observed);
    expect(displayedCommentReceipt(read().get(key), pending)).toEqual(restored);
    expect(hasNewPendingCommentReceipt(observed, read())).toBe(false);
  } finally {
    forgetThreadDelivery(workingCopyId, threadId);
  }
});

it('evicts the oldest settled receipt while preserving pending receipts', () => {
  const key = (messageId: string) => deliveryFailureKey('copy', 'bounded', messageId);
  rememberCommentDelivery(key('pending'), batch);
  for (let index = 0; index <= maxRetainedSettledCommentReceipts; index++) {
    rememberCommentDelivery(key('sent-' + index), { ...direct, status: 'delivered' });
  }
  expect(currentCommentReceipt(key('sent-0'))).toBeUndefined();
  expect(currentCommentReceipt(key('sent-1'))).toMatchObject({ status: 'delivered' });
  expect(currentCommentReceipt(key('pending'))).toEqual(batch);
  forgetThreadDelivery('copy', 'bounded');
});

it('bounds inactive pending projections and keeps the pending receipt for an active request', () => {
  const key = (messageId: string) => deliveryFailureKey('copy', 'pending-limit', messageId);
  const request = startDeliveryRequest(key('active'));
  rememberCommentDelivery(key('active'), batch);
  for (let index = 0; index < maxRetainedPendingCommentReceipts; index++) {
    watchCommentReceipt(key('pending-' + index), true)(batch);
  }
  expect(currentCommentReceipt(key('active'))).toEqual(batch);
  expect(currentCommentReceipt(key('pending-0'))).toEqual(batch);
  const overflow = key('pending-' + maxRetainedPendingCommentReceipts);
  watchCommentReceipt(overflow, true)(batch);
  expect(currentCommentReceipt(key('active'))).toEqual(batch);
  expect(currentCommentReceipt(key('pending-0'))).toBeUndefined();
  expect(currentCommentReceipt(overflow)).toEqual(batch);
  request.finish();
  expect(currentCommentReceipt(key('active'))).toBeUndefined();
  forgetThreadDelivery('copy', 'pending-limit');
});

it('retains pending receipts while a discussion is open and releases them on confirmation or close', () => {
  const thread = 'open-discussion';
  const key = (messageId: string) => deliveryFailureKey('copy', thread, messageId, 'owner');
  const close = retainThreadPendingReceipts('copy', thread, 'owner');
  const closeSecondObserver = retainThreadPendingReceipts('copy', thread, 'owner');
  try {
    watchCommentReceipt(key('released'), true)(batch);
    watchCommentReceipt(key('oldest'), true)(batch);
    const observed = createCommentReceiptSnapshot([{ key: key('released') }, { key: key('oldest') }]);
    for (let index = 0; index < maxRetainedPendingCommentReceipts; index++) {
      watchCommentReceipt(key('overflow-' + index), true)(batch);
    }
    expect(observed().get(key('released'))).toEqual(batch);
    expect(observed().get(key('oldest'))).toEqual(batch);
    watchCommentReceipt(key('released'), true)(undefined);
    expect(observed().get(key('released'))).toBeUndefined();
    closeSecondObserver();
    expect(observed().get(key('oldest'))).toEqual(batch);
    close();
    expect(observed().get(key('oldest'))).toBeUndefined();
    expect(currentCommentReceipt(key('overflow-511'))).toEqual(batch);
  } finally {
    forgetThreadDelivery('copy', thread, 'owner');
  }
});

it('gives evictable receipts their own budget beside 513 pinned receipts', () => {
  const pinnedThread = 'over-budget-open';
  const otherThread = 'over-budget-background';
  const stop = retainThreadPendingReceipts('copy', pinnedThread);
  function rememberPending(thread: string, index: number) {
    watchCommentReceipt(deliveryFailureKey('copy', thread, 'reply-' + index), true)(batch);
  }
  const unpinnedKey = (index: number) => deliveryFailureKey('copy', otherThread, 'reply-' + index);
  try {
    for (let index = 0; index <= maxRetainedPendingCommentReceipts; index++) rememberPending(pinnedThread, index);
    for (let index = 0; index < maxRetainedPendingCommentReceipts; index++) rememberPending(otherThread, index);
    expect(replyDeliveryBlocked(unpinnedKey(0))).toBe(true);
    rememberPending(otherThread, maxRetainedPendingCommentReceipts);
    expect(currentCommentReceipt(unpinnedKey(0))).toBeUndefined();
    expect(currentCommentReceipt(unpinnedKey(1))).toEqual(batch);
    expect(replyDeliveryBlocked(unpinnedKey(maxRetainedPendingCommentReceipts))).toBe(true);
    expect(currentCommentReceipt(deliveryFailureKey('copy', pinnedThread, 'reply-0'))).toEqual(batch);
  } finally {
    stop();
    forgetThreadDelivery('copy', pinnedThread);
    forgetThreadDelivery('copy', otherThread);
  }
});

it('fences a GET started before deletion even if the message had never been cached', () => {
  const key = deliveryFailureKey('copy', 'deleted-during-read', 'root', 'owner');
  const otherKey = deliveryFailureKey('copy', 'deleted-during-read', 'root', 'other');
  const staleRead = watchCommentReceipt(key, true);
  const otherRead = watchCommentReceipt(otherKey, true);

  forgetThreadDelivery('copy', 'deleted-during-read', 'owner');
  staleRead(direct);
  otherRead(direct);

  expect(currentCommentReceipt(key)).toBeUndefined();
  expect(currentCommentReceipt(otherKey)).toEqual(direct);
});

it('stops after four errors with pending receipts and resumes once per recovery signal', () => {
  const retry = createCommentStatusRetry();
  const failedRead = { failed: true, missingPoolReceipt: true, pending: true };
  expect([retry.delay(failedRead), retry.delay(failedRead), retry.delay(failedRead)]).toEqual([250, 1000, 3200]);
  expect(retry.resume()).toBe(false);
  expect(retry.delay(failedRead)).toBeUndefined();
  expect(retry.resume()).toBe(true);
  expect(retry.resume()).toBe(false);
  expect(retry.delay(failedRead)).toBe(250);
  expect(retry.delay({ ...failedRead, failed: false })).toBe(150);
  expect(retry.delay(failedRead)).toBe(250);
});

it('checks a pending delivery promptly and backs off until it settles', () => {
  const retry = createCommentStatusRetry();
  const pending = { failed: false, missingPoolReceipt: false, pending: true };
  expect(Array.from({ length: 6 }, () => retry.delay(pending))).toEqual([80, 200, 500, 1000, 2000, 2000]);
  expect(retry.delay({ ...pending, pending: false })).toBeUndefined();
  expect(retry.delay(pending)).toBe(80);
});

it('clears only the deleted thread and invalidates its outstanding request and stored intent', () => {
  const items = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    get length() { return items.size; },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  });
  const root = deliveryFailureKey('copy', 'removed', 'root', 'owner');
  const reply = deliveryFailureKey('copy', 'removed', 'reply', 'owner');
  const other = deliveryFailureKey('copy', 'removed-next', 'root', 'owner');
  const otherOwner = deliveryFailureKey('copy', 'removed', 'root', 'other');
  const request = startDeliveryRequest(root);
  rememberCommentDelivery(root, direct);
  rememberCommentDelivery(reply, batch);
  rememberCommentDelivery(other, direct);
  rememberCommentDelivery(otherOwner, direct);
  setDeliveryFailure(root, { version: 1, destination: { ideId: 'orca' } });

  forgetThreadDelivery('copy', 'removed', 'owner');
  expect(currentCommentReceipt(root)).toBeUndefined();
  expect(currentCommentReceipt(reply)).toBeUndefined();
  expect(currentCommentReceipt(other)).toEqual(direct);
  expect(currentCommentReceipt(otherOwner)).toEqual(direct);
  expect(currentDeliveryFailure(root)).toBeUndefined();
  expect(items.has(root)).toBe(false);
  expect(request.isActive()).toBe(false);
  request.finish();
  expect(isDeliveryInProgress(root)).toBe(false);
});
