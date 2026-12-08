import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { agentDispatchSchema } from '../../src/contracts/agent-targets.js';
import { agentDeliveryReceiptSchema, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { canvasTaskPath } from '../../src/contracts/canvas-task.js';
import { ReviewStore } from '../../src/review/storage.js';
import * as paths from '../../src/project/paths.js';
import { commentDispatchId } from '../../src/service/agent/payload.js';
import { DispatchReceipts } from '../../src/service/agent/receipts.js';
import * as agentState from '../../src/service/agent/target-preferences.js';
import { alpha } from '../fixtures/t3code.js';
import { fakeOrca } from '../fixtures/orca.js';
import { agentFixture, electron, jsonData } from './agent-harness.js';

let fixture: Awaited<ReturnType<typeof agentFixture>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

const host = { providerId: 'host', instanceId: 'desktop-host', targetRef: 'term_fixture' } as const;

it.each(['status', 'direct dispatch'] as const)('reads the thread under its writer lock for %s', async operation => {
  const app = fixture = await agentFixture();
  const saved = await app.comment('Read delivery state while review metadata is locked');
  const { thread } = saved;
  const store = new ReviewStore(app.workspace);
  const releaseThread = await store.acquire(app.workingCopyId, thread.id);
  const releaseReceipts = await agentState.acquireAgentStateLock(app.stateDir, 'dispatch-receipts.lock');
  const acquireThread = vi.spyOn(ReviewStore.prototype, 'acquire');
  const acquireReceipts = vi.spyOn(agentState, 'acquireAgentStateLock');
  const result = operation === 'status' ? app.statuses(thread.id) : app.dispatch(saved, host);
  const settled = result.then(value => ({ value }), (error: unknown) => ({ error }));
  try {
    await vi.waitFor(() => expect(acquireThread).toHaveBeenCalledWith(app.workingCopyId, thread.id));
    expect(acquireReceipts).not.toHaveBeenCalled();
    await releaseThread();
    await vi.waitFor(() => expect(acquireReceipts).toHaveBeenCalledWith(app.stateDir, 'dispatch-receipts.lock'));
    // A receipt reader blocked on its own lock must have already released the thread.
    const reentered = vi.fn();
    void store.acquire(app.workingCopyId, thread.id).then(async release => {
      await release();
      reentered();
    });
    await vi.waitFor(() => expect(reentered).toHaveBeenCalled());
  } finally {
    await releaseThread();
    await releaseReceipts();
    acquireThread.mockRestore();
    acquireReceipts.mockRestore();
  }
  expect(await settled).toEqual({ value: operation === 'status' ? [] : expect.objectContaining({
    dispatch: expect.objectContaining({ delivery: { phase: 'sending' } }),
  }) });
});

it('uses the thread lock for both pool preparation and the version recheck', async () => {
  const app = fixture = await agentFixture();
  const { workingCopyId, contentRevision } = app;
  const { thread } = await app.comment('Pool locking fixture');
  const store = new ReviewStore(app.workspace);
  const releaseThread = await store.acquire(workingCopyId, thread.id);
  const acquire = vi.spyOn(ReviewStore.prototype, 'acquire');
  const posting = app.request(canvasTaskPath(workingCopyId), {
    operationId: randomUUID(), expectedRevision: contentRevision, canvasId: 'canvas-landing', destination: host,
    threads: [{ threadId: thread.id, expectedThreadVersion: thread.threadVersion }],
  });
  try {
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledWith(workingCopyId, thread.id));
  } finally {
    await releaseThread();
  }
  try {
    const response = await posting;
    expect(response.ok, await response.text()).toBe(true);
    expect(acquire.mock.calls.filter(([copy, id]) => copy === workingCopyId && id === thread.id)).toHaveLength(2);
  } finally {
    acquire.mockRestore();
  }
});

it('blocks plain and reconciling receipt readers across atomic replacement', async () => {
  const app = fixture = await agentFixture();
  const saved = await app.comment('Receipt replacement fixture');
  const { dispatch } = await app.dispatch(saved, host);
  const { dispatchId } = dispatch;
  const store = new DispatchReceipts(app.stateDir);
  const index = await store.read();
  const release = await agentState.acquireAgentStateLock(app.stateDir, 'dispatch-receipts.lock');
  const acquire = vi.spyOn(agentState, 'acquireAgentStateLock');
  const readBytes = vi.spyOn(paths, 'readProjectBytes');
  const readers = Promise.all([
    store.read(),
    new DispatchReceipts(app.stateDir).reconcile(receipt => receipt.dispatchId === dispatchId),
  ]);
  try {
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
    expect(readBytes).not.toHaveBeenCalledWith(app.stateDir, 'dispatch-receipts.json', true);
    const previous = index[dispatchId];
    if (!previous) throw new Error('Missing test receipt');
    index[dispatchId] = { ...previous, updatedAt: '2026-10-01T00:00:00.000Z' };
    await paths.atomicProjectWrite(app.stateDir, 'dispatch-receipts.json', paths.jsonText(index), true);
  } finally {
    await release();
    acquire.mockRestore();
    readBytes.mockRestore();
  }
  expect(await readers).toEqual([index, index]);
});

it.each([false, true])('recovers an abandoned dispatch with claim=%s', async started => {
  const app = fixture = await agentFixture();
  const destination = await app.choose(alpha);
  const saved = await app.comment('An attempt owned by a stopped service');
  const { workingCopyId, messageId } = saved.input;
  const { id: threadId, threadVersion } = saved.thread;
  const dispatchId = commentDispatchId(workingCopyId, threadId, messageId);
  await new DispatchReceipts(app.stateDir).change(dispatchId, () => ({
    dispatchId, workingCopyId, threadId, messageId, targetId: 't3code', targetName: 'T3 Code', recipient: destination.targetRef,
    status: 'queued', started, owner: 'dead-fixture-process', attempt: 1, updatedAt: new Date().toISOString(),
    connector: { version: 2, key: destination, label: 'Fixture thread', threadVersion, identity: {
      projectId: 'project-fixture', createdAt: '2026-10-01T00:00:00.000Z',
    }, delivery: { phase: started ? 'sending' : 'preparing' } },
  }));
  expect((await app.statuses(threadId))[0]?.dispatch.delivery).toMatchObject({
    phase: 'settled', status: started ? 'unknown' : 'failed', retryable: !started,
  });
  const retry = await app.dispatch(saved, undefined, true);
  expect(retry.dispatch.attempt).toBe(started ? 1 : 2);
  if (!started) await vi.waitFor(async () => expect((await app.statuses(threadId))[0]?.dispatch.delivery).toMatchObject({ status: 'accepted' }));
  expect(await app.fake.sends()).toHaveLength(started ? 0 : 1);
});

it('ignores stale host ACKs and preserves the v1 Embed Bridge payload for an explicitly chosen Orca host', async () => {
  const orca = fakeOrca();
  const app = fixture = await agentFixture({ orcaCommand: orca.run });
  Object.assign(orca.state, { origin: app.control(), workingCopyId: app.workingCopyId });
  const headers = { 'User-Agent': electron };
  const saved = await app.comment('A host bridge fixture message');
  const destination = { providerId: 'host', instanceId: 'orca-host', targetRef: 'term_fixture' } as const;
  const { selectionVersion } = await app.targets(headers);
  await jsonData(await app.request(app.targetPath + '/select', { destination, expectedSelectionVersion: selectionVersion }, headers),
    scopedAgentTargetsSchema);
  const response = z.object({ dispatch: agentDeliveryReceiptSchema, attempt: z.number(),
    payload: z.object({ schemaVersion: z.literal(1), host: z.literal('orca'), targetAgentId: z.literal(destination.targetRef) }) });
  const dispatch = (key: typeof destination | undefined, retry?: boolean) =>
    app.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination: key, retry }, headers);
  const first = await jsonData(await dispatch(destination), response);
  expect(first.attempt).toBe(1);
  const ack = (attempt: number, delivered: boolean) => app.request('/api/agent-dispatch/' + first.dispatch.dispatchId + '/result',
    { attempt, delivered }, {}, false).then(result => jsonData(result, agentDispatchSchema));
  expect((await ack(1, false)).status).toBe('failed');
  const second = await jsonData(await dispatch(undefined, true), response);
  expect(second.attempt).toBe(2);
  expect((await ack(1, true)).status).toBe('queued');
  expect((await ack(2, true)).status).toBe('delivered');
  expect((await app.statuses(saved.thread.id))[0]?.dispatch.delivery).toMatchObject({ status: 'accepted' });
  expect(await app.fake.sends()).toHaveLength(0);
});
