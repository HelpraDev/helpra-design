import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { AgentDeliveryReceipt, AgentDeliveryState } from '../../src/contracts/agent-delivery.js';
import { maxRetainedPendingCommentReceipts } from '../../src/ui/commentDeliveryFailures.js';
import { poolItemKey } from '../../src/ui/commentPoolItems.js';
import { commentPoolKey } from '../../src/ui/commentPoolState.js';
import { fakeOrca } from '../fixtures/orca.js';
import { canvasUrl, openComment, selectCommentDelivery } from './agent-delivery-steps.js';
import { createComment, threadSchema } from './comments.js';
import { expect, test, type DesignScenario } from './fixture.js';

const orca = fakeOrca();
const statuses = '**/api/working-copies/*/comments/*/dispatches';

test.use({ userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0', orcaCommand: async ({}, use) => { await use(orca.run); } });
test.beforeEach(({ design }) => {
  Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: design.controlOrigin, active: true, agentOpen: true, fail: false, sent: [] });
});

function statusReply(messageId: string, delivery: AgentDeliveryState, dispatchIndex: number, second: string) {
  const dispatch: AgentDeliveryReceipt = {
    schemaVersion: 2, dispatchId: 'dsp_' + dispatchIndex.toString(16).padStart(32, '0'), messageId, attempt: 1,
    updatedAt: `2026-12-04T12:00:${second}.000Z`, destination: { providerId: 'orca', instanceId: 'local', targetRef: 'task' },
    targetLabel: 'Orca', delivery,
  };
  return { messageId, dispatch };
}

async function prepareReply(page: Page, design: DesignScenario) {
  await page.goto(canvasUrl(design));
  const composer = await openComment(page);
  await selectCommentDelivery(page, composer, 'Сохранить');
  await composer.getByRole('textbox').fill('Open discussion');
  await composer.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const thread = page.locator('.canvas-thread-popup');
  await expect(thread.getByText('Open discussion')).toBeVisible();
  const threadId = await thread.getAttribute('data-thread-id');
  if (!threadId) throw new Error('Expected an open discussion');
  await selectCommentDelivery(page, thread, 'Сохранить');
  await thread.getByRole('textbox').fill('Pending reply');
  const save = thread.getByRole('button', { name: 'Сохранить', exact: true });
  await expect(save).toBeEnabled();
  const message = thread.locator('.thread-replies .message').filter({ hasText: 'Pending reply' });
  return { thread, threadId, save, message };
}

async function freezeClock(page: Page) {
  await page.clock.install();
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 500)));
}

async function syncPoolFromAnotherTab(page: Page, storageKey: string, ids: string[]) {
  await page.evaluate(({ storageKey, ids }) => {
    const newValue = JSON.stringify({ ids });
    localStorage.setItem(storageKey, newValue);
    dispatchEvent(new StorageEvent('storage', { key: storageKey, newValue, storageArea: localStorage }));
  }, { storageKey, ids });
}

const cases = [
  { title: 'a newer pending receipt wakes exhausted polling', scenario: 'exhausted' },
  { title: 'a newer pending receipt preserves an active retry delay', scenario: 'backoff' },
  { title: 'an exhausted discussion clears a released pool reservation', scenario: 'released' },
  { title: 'an exhausted discussion restores the older failure after pool release', scenario: 'failed' },
  { title: 'a pending attempt arriving during the last failed read gets polled', scenario: 'in-flight' },
] as const;

for (const { title, scenario } of cases) {
  test(title, async ({ design, page }) => {
    let replyId: string | undefined;
    let reads = 0;
    let fails = false;
    let delivery: AgentDeliveryState | undefined = { phase: 'preparing' };
    let attempt = 1;
    let releasePreparing = () => {};
    const mayPrepare = new Promise<void>(resolve => { releasePreparing = resolve; });
    await page.route('**/api/operations/design_reply_comment', async route => {
      const response = await route.fetch();
      const { data } = await response.json();
      replyId = threadSchema.parse(data).messages.at(-1)?.id;
      await route.fulfill({ response });
    });
    await page.route(statuses, async route => {
      if (!replyId) return route.fulfill({ json: { ok: true, data: [] } });
      reads++;
      if (fails) return route.fulfill({
        status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Test status read unavailable' } },
      });
      if (!delivery) return route.fulfill({ json: { ok: true, data: [] } });
      if (delivery.phase === 'preparing') await mayPrepare;
      const restoredFailure = delivery.phase === 'settled' && delivery.status === 'failed';
      const updatedAt = restoredFailure ? '2026-12-04T11:59:00.000Z'
        : delivery.phase === 'preparing' ? '2026-12-04T12:00:00.000Z' : '2026-12-04T12:00:01.000Z';
      return route.fulfill({ json: { ok: true, data: [{ messageId: replyId, dispatch: {
        schemaVersion: 2, dispatchId: 'dsp_' + (restoredFailure ? '2' : '1').repeat(32), messageId: replyId, updatedAt, attempt,
        destination: { providerId: 'orca', instanceId: 'local', targetRef: 'task' }, targetLabel: 'Orca', delivery,
      } }] } });
    });

    const { thread, threadId, save, message } = await prepareReply(page, design);
    const firstRead = page.waitForRequest(request => Boolean(replyId) && request.url().endsWith('/dispatches'));
    try {
      await save.click();
      await firstRead;
      await freezeClock(page);
    } finally { releasePreparing(); }
    await expect(message.locator('[data-delivery-status="preparing"]')).toBeVisible();
    if (!replyId) throw new Error('Expected a saved reply');

    async function advanceToRead(duration: number, status: number) {
      const response = page.waitForResponse(response => response.url().endsWith('/dispatches') && response.status() === status, { timeout: 5000 });
      await page.clock.runFor(duration);
      await (await response).finished();
    }

    const stoppedBeforePoolCheck = scenario !== 'backoff' && scenario !== 'in-flight';
    fails = true;
    for (const delay of [100, 300, 1050]) await advanceToRead(delay, 503);
    if (stoppedBeforePoolCheck) {
      await advanceToRead(3250, 503);
      const stopped = reads;
      await page.clock.runFor(3500);
      expect(reads).toBe(stopped);
    }

    const storageKey = commentPoolKey(undefined, design.workingCopyId, 'canvas-landing');
    const replyKey = poolItemKey(threadId, replyId);

    if (scenario === 'released' || scenario === 'failed') {
      const beforePoolCheck = reads;
      fails = false;
      delivery = scenario === 'released' ? undefined : { phase: 'settled', status: 'failed', code: 'delivery_failed', retryable: true };
      await syncPoolFromAnotherTab(page, storageKey, [replyKey]);
      await expect.poll(() => reads).toBeGreaterThan(beforePoolCheck);
      if (scenario === 'failed') await expect(message.locator('[data-delivery-status="failed"]')).toBeVisible();
      else await expect(message.locator('.comment-delivery-status')).toHaveCount(0);
      await syncPoolFromAnotherTab(page, storageKey, []);
      const addToPool = thread.getByRole('button', { name: 'Добавить в пул', exact: true });
      await expect(addToPool).toBeEnabled();
      await addToPool.dispatchEvent('click');
      await expect(message.getByText('В пуле', { exact: true })).toBeVisible();
      expect(orca.state.sent).toEqual([]);
      return;
    }

    if (scenario === 'in-flight') {
      let releaseFailure = () => {};
      const mayFail = new Promise<void>(resolve => { releaseFailure = resolve; });
      await page.route(statuses, async route => {
        reads++;
        await mayFail;
        await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Last scheduled read failed' } } });
      }, { times: 1 });
      try {
        const beforeLastRead = reads;
        await page.clock.runFor(3250);
        await expect.poll(() => reads).toBe(beforeLastRead + 1);
        const beforePoolCheck = reads;
        fails = false;
        delivery = { phase: 'sending' };
        attempt = 2;
        await syncPoolFromAnotherTab(page, storageKey, [replyKey]);
        await expect(message.locator('[data-delivery-status="sending"]')).toBeVisible();
        await syncPoolFromAnotherTab(page, storageKey, []);
        expect(reads).toBe(beforePoolCheck + 1);
        delivery = { phase: 'settled', status: 'accepted', retryable: false };
        const failed = page.waitForResponse(response => response.url().endsWith('/dispatches') && response.status() === 503);
        releaseFailure();
        await (await failed).finished();
        await page.clock.resume();
        await expect(message.getByText('Отправлено · Orca', { exact: true })).toBeVisible();
      } finally { releaseFailure(); }
      expect(orca.state.sent).toEqual([]);
      return;
    }

    const beforePoolCheck = reads;
    fails = false;
    delivery = { phase: 'sending' };
    await syncPoolFromAnotherTab(page, storageKey, [replyKey]);
    await expect(message.locator('[data-delivery-status="sending"]')).toBeVisible();
    // Remove the replica entry so its own periodic refresh cannot settle the discussion.
    await syncPoolFromAnotherTab(page, storageKey, []);
    if (scenario === 'exhausted') {
      await expect.poll(() => reads).toBe(beforePoolCheck + 2);
    } else {
      await page.clock.runFor(2800);
      expect(reads).toBe(beforePoolCheck + 1);
    }
    delivery = { phase: 'settled', status: 'accepted', retryable: false };
    await advanceToRead(600, 200);
    await expect(message.getByText('Отправлено · Orca', { exact: true })).toBeVisible();
    expect(orca.state.sent).toEqual([]);
  });
}

for (const phase of ['pending', 'accepted'] as const) {
  test(`discussion uses a fresher ${phase} receipt after the pool GET returns first`, async ({ design, page }) => {
    let replyId: string | undefined;
    let reads = 0;
    let next: 'pool' | 'accepted' | 'error' = 'pool';
    let rejectCount = 0;
    let releaseDiscussion = () => {};
    const mayReadDiscussion = new Promise<void>(resolve => { releaseDiscussion = resolve; });
    const accepted = { phase: 'settled', status: 'accepted', retryable: false } as const;
    await page.route('**/api/operations/design_reply_comment', async route => {
      const response = await route.fetch();
      replyId = threadSchema.parse((await response.json()).data).messages.at(-1)?.id;
      await route.fulfill({ response });
    });
    await page.route(statuses, async route => {
      const id = replyId;
      if (!id) return route.fulfill({ json: { ok: true, data: [] } });
      if (++reads === 1) {
        await mayReadDiscussion;
        return route.fulfill({ json: { ok: true, data: [statusReply(id, phase === 'pending' ? { phase: 'sending' } : accepted, 2, '01')] } });
      }
      if (next === 'error') {
        rejectCount++;
        return route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Status read unavailable' } } });
      }
      const poolReceipt = phase === 'pending' ? { phase: 'settled', status: 'failed', retryable: true } as const : { phase: 'preparing' } as const;
      const status = next === 'accepted' ? statusReply(id, accepted, 2, '02') : statusReply(id, poolReceipt, 1, '00');
      return route.fulfill({ json: { ok: true, data: [status] } });
    });

    const { threadId, save, message } = await prepareReply(page, design);
    const storageKey = commentPoolKey(undefined, design.workingCopyId, 'canvas-landing');
    try {
      await save.click();
      await expect.poll(() => reads).toBe(1);
      await freezeClock(page);
      if (!replyId) throw new Error('Expected a saved reply');
      await syncPoolFromAnotherTab(page, storageKey, [poolItemKey(threadId, replyId)]);
      await expect(message.locator(`[data-delivery-status="${phase === 'pending' ? 'failed' : 'preparing'}"]`)).toBeVisible();
      await syncPoolFromAnotherTab(page, storageKey, []);
      next = phase === 'pending' ? 'accepted' : 'error';
      releaseDiscussion();
      if (phase === 'pending') {
        await expect(message.locator('[data-delivery-status="sending"]')).toBeVisible();
      }
      await page.clock.resume();
      if (phase === 'accepted') {
        await expect.poll(() => rejectCount).toBeGreaterThan(0);
      }
      await expect(message.getByText('Отправлено · Orca', { exact: true })).toBeVisible();
    } finally { releaseDiscussion(); }
  });
}

async function seedDiscussionReplies(design: DesignScenario, count: number, nodeId = 'hero-primary') {
  const thread = await createComment(design, undefined, nodeId);
  const root = thread.messages[0];
  if (!root) throw new Error('Expected a saved discussion');
  const replies = Array.from({ length: count }, (_, index) => ({
    id: `${nodeId}-reply-${index}`, author: 'human', body: `Reply ${index}`, createdAt: root.createdAt,
  }));
  const updated = threadSchema.parse({ ...thread, threadVersion: replies.length + 1, messages: [root, ...replies] });
  await writeFile(join(design.projectRoot, '.system', 'review', 'threads', `${thread.id}.json`), JSON.stringify(updated));
  return { thread, root, replies };
}

test('513 pinned receipts stay visible while the pool polls another thread through acceptance', async ({ design, page }) => {
  const { thread, root, replies } = await seedDiscussionReplies(design, maxRetainedPendingCommentReceipts);
  const { thread: other, replies: [otherReply] } = await seedDiscussionReplies(design, 1, 'hero-title');
  if (!otherReply) throw new Error('Expected a reply in the second discussion');
  let reads = 0;
  let otherReads = 0;
  let releaseFirst = () => {};
  let releaseAcceptance = () => {};
  const mayReadFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
  const mayAccept = new Promise<void>(resolve => { releaseAcceptance = resolve; });
  await page.route(statuses, async route => {
    if (new URL(route.request().url()).pathname.endsWith(`/comments/${other.id}/dispatches`)) {
      const first = ++otherReads === 1;
      if (!first) await mayAccept;
      const delivery = first ? { phase: 'sending' } as const : { phase: 'settled', status: 'accepted', retryable: false } as const;
      return route.fulfill({ json: { ok: true, data: [statusReply(otherReply.id, delivery, 600, first ? '00' : '01')] } });
    }
    const rootStatus = statusReply(root.id, { phase: 'sending' }, 1, '00');
    if (++reads === 1) {
      await mayReadFirst;
      return route.fulfill({ json: { ok: true, data: [rootStatus] } });
    }
    const data = [rootStatus, ...replies.map(({ id }, index) => statusReply(id, { phase: 'preparing' }, index + 2, '00'))];
    return route.fulfill({ json: { ok: true, data } });
  });

  try {
    await page.goto(canvasUrl(design) + '&threadId=' + encodeURIComponent(thread.id));
    await expect.poll(() => reads).toBe(1);
    await freezeClock(page);
    releaseFirst();
    const discussion = page.locator('.canvas-thread-popup');
    const original = discussion.locator('.thread-primary-message [data-delivery-status="sending"]');
    await expect(original).toBeVisible();
    await page.clock.runFor(100);
    await expect(discussion.locator('.thread-replies [data-delivery-status="preparing"]')).toHaveCount(replies.length);
    expect(reads).toBe(2);
    await expect(original).toBeVisible();

    const storageKey = commentPoolKey(undefined, design.workingCopyId, 'canvas-landing');
    const otherKey = poolItemKey(other.id, otherReply.id);
    const poolIds = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '{}').ids ?? [], storageKey);
    await page.clock.resume();
    await syncPoolFromAnotherTab(page, storageKey, [otherKey]);
    await expect.poll(() => otherReads).toBe(2);
    expect(await poolIds()).toEqual([otherKey]);
    await expect(page.locator('.header-comment-control .comment-pool-segment > button')).toHaveCount(0);
    releaseAcceptance();
    await expect.poll(poolIds).toEqual([]);
    await expect(original).toBeVisible();
  } finally { releaseFirst(); releaseAcceptance(); }
});

test('a second reply conflict gets its own confirmation during the first confirmation', async ({ design, page }) => {
  const { thread, replies: [first, second] } = await seedDiscussionReplies(design, 2);
  if (!first || !second) throw new Error('Expected two saved replies');
  const failure = { phase: 'settled', status: 'failed', retryable: true } as const;
  const accepted = { phase: 'settled', status: 'accepted', retryable: false } as const;
  const failedFirst = statusReply(first.id, failure, 1, '00');
  const failedSecond = statusReply(second.id, failure, 1, '00');
  const pendingFirst = statusReply(first.id, { phase: 'sending' }, 2, '00');
  const pendingSecond = statusReply(second.id, { phase: 'sending' }, 2, '00');
  let requests = 0;
  let releaseFirst = () => {};
  let releaseFollowup = () => {};
  const mayReadFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
  const mayReadFollowup = new Promise<void>(resolve => { releaseFollowup = resolve; });
  await page.route(statuses, async route => {
    const request = ++requests;
    if (request === 1) await mayReadFirst;
    if (request === 3) await mayReadFollowup;
    const script = [[pendingFirst], [failedFirst], [failedFirst, pendingSecond], [failedSecond]];
    const data = script[request - 1] ?? [statusReply(first.id, accepted, 2, '01'), statusReply(second.id, accepted, 2, '01')];
    return route.fulfill({ json: { ok: true, data } });
  });

  const storageKey = commentPoolKey(undefined, design.workingCopyId, 'canvas-landing');
  try {
    await page.goto(canvasUrl(design) + '&threadId=' + encodeURIComponent(thread.id));
    await expect.poll(() => requests).toBe(1);
    await freezeClock(page);
    const discussion = page.locator('.canvas-thread-popup');
    const replyStatus = (id: string) => discussion.locator(`[data-message-id="${id}"] .comment-delivery-status`);
    await syncPoolFromAnotherTab(page, storageKey, [poolItemKey(thread.id, first.id)]);
    await expect(replyStatus(first.id)).toHaveAttribute('data-delivery-status', 'failed');
    await syncPoolFromAnotherTab(page, storageKey, []);
    await page.clock.resume();
    releaseFirst();
    await expect.poll(() => requests).toBe(3);
    await syncPoolFromAnotherTab(page, storageKey, [poolItemKey(thread.id, second.id)]);
    await expect(replyStatus(second.id)).toHaveAttribute('data-delivery-status', 'failed');
    await syncPoolFromAnotherTab(page, storageKey, []);
    releaseFollowup();
    await expect(replyStatus(first.id)).toHaveAttribute('data-delivery-status', 'delivered');
    await expect(replyStatus(second.id)).toHaveAttribute('data-delivery-status', 'delivered');
  } finally { releaseFirst(); releaseFollowup(); }
});

for (const source of ['pool', 'discussion'] as const) {
  test(`an ambiguous ${source} receipt at the release timestamp is confirmed against the latest failure`, async ({ design, page }) => {
    const { thread, replies: [reply] } = await seedDiscussionReplies(design, 1);
    if (!reply) throw new Error('Expected a saved reply');
    const reservation = statusReply(reply.id, { phase: 'sending' }, 1, '04');
    const tied = statusReply(reply.id, { phase: 'sending' }, 3, '04');
    const earlierFailure = statusReply(reply.id, { phase: 'settled', status: 'failed', retryable: true }, 2, '01');
    const latestFailure = statusReply(reply.id, { phase: 'settled', status: 'failed', code: 'target_unavailable', retryable: true }, 2, '02');
    const accepted = statusReply(reply.id, { phase: 'settled', status: 'accepted', retryable: false }, 3, '05');
    let requests = 0;
    let releaseFirst = () => {};
    let releaseOverlap = () => {};
    let releaseConfirmation = () => {};
    let releaseAcceptance = () => {};
    const mayReadFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
    const mayReadOverlap = new Promise<void>(resolve => { releaseOverlap = resolve; });
    const mayReadConfirmation = new Promise<void>(resolve => { releaseConfirmation = resolve; });
    const mayAccept = new Promise<void>(resolve => { releaseAcceptance = resolve; });
    const script = source === 'pool'
      ? [reservation, undefined, undefined, undefined, undefined, earlierFailure, tied, latestFailure, accepted]
      : [reservation, tied, earlierFailure, earlierFailure, tied, latestFailure, accepted];
    await page.route(statuses, async route => {
      const request = ++requests;
      if (request === 1) await mayReadFirst;
      if (source === 'pool' && request >= 2 && request <= 5) {
        return route.fulfill({
          status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Status temporarily unavailable' } },
        });
      }
      if (request === (source === 'pool' ? 7 : 2)) await mayReadOverlap;
      if (source === 'discussion' && request === 5) await mayReadConfirmation;
      if (request === script.length) await mayAccept;
      const item = script[request - 1];
      return route.fulfill({ json: { ok: true, data: item ? [item] : [] } });
    });

    const storageKey = commentPoolKey(undefined, design.workingCopyId, 'canvas-landing');
    const replyKey = poolItemKey(thread.id, reply.id);
    const status = page.locator(`.canvas-thread-popup [data-message-id="${reply.id}"] .comment-delivery-status`);
    try {
      await page.goto(canvasUrl(design) + '&threadId=' + encodeURIComponent(thread.id));
      await expect.poll(() => requests).toBe(1);
      await freezeClock(page);
      releaseFirst();
      await expect(status).toHaveAttribute('data-delivery-status', 'sending');
      if (source === 'pool') {
        for (const delay of [100, 300, 1050, 3250]) {
          const failed = page.waitForResponse(response => response.url().endsWith('/dispatches') && response.status() === 503);
          await page.clock.runFor(delay);
          await (await failed).finished();
        }
        await page.clock.runFor(3600);
        expect(requests).toBe(5);
        await syncPoolFromAnotherTab(page, storageKey, [replyKey]);
        await expect.poll(() => requests).toBe(7);
        await expect(status).toHaveAttribute('data-delivery-status', 'failed');
        // Resume the exhausted discussion while the pool GET still has the previous failure as its baseline.
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(status.getByText('Адресат недоступен')).toBeVisible();
        expect(requests).toBe(8);
        releaseOverlap();
      } else {
        await page.clock.runFor(100);
        await expect.poll(() => requests).toBe(2);
        await syncPoolFromAnotherTab(page, storageKey, [replyKey]);
        await expect.poll(() => requests).toBe(4);
        await expect(status).toHaveAttribute('data-delivery-status', 'failed');
        await syncPoolFromAnotherTab(page, storageKey, []);
        await page.clock.resume();
        releaseOverlap();
        await expect.poll(() => requests).toBe(5);
        await syncPoolFromAnotherTab(page, storageKey, [replyKey]);
        await expect(status.getByText('Адресат недоступен')).toBeVisible();
        await syncPoolFromAnotherTab(page, storageKey, []);
        releaseConfirmation();
      }
      await expect.poll(() => requests).toBe(script.length);
      releaseAcceptance();
      await expect(status.getByText('Отправлено · Orca', { exact: true })).toBeVisible();
    } finally {
      releaseFirst();
      releaseOverlap();
      releaseConfirmation();
      releaseAcceptance();
    }
  });
}

test('pool confirmation rejects a reservation older than a release that emptied the cache', async ({ design, page }) => {
  const { thread, root, replies: [reply] } = await seedDiscussionReplies(design, 1);
  if (!reply) throw new Error('Expected a saved reply');
  const rootDelivered = statusReply(root.id, { phase: 'settled', status: 'accepted', retryable: false }, 1, '01');
  const reservation = statusReply(reply.id, { phase: 'sending' }, 2, '04');
  const tied = statusReply(reply.id, { phase: 'sending' }, 3, '04');
  const stale = statusReply(reply.id, { phase: 'sending' }, 3, '03');
  let requests = 0;
  let finishFirstPoolRead = () => {};
  let finishRelease = () => {};
  let finishLaterReads = () => {};
  const mayReadTie = new Promise<void>(resolve => { finishFirstPoolRead = resolve; });
  const mayRelease = new Promise<void>(resolve => { finishRelease = resolve; });
  const mayReadAgain = new Promise<void>(resolve => { finishLaterReads = resolve; });
  const script = [undefined, tied, reservation, undefined, stale];
  await page.route(statuses, async route => {
    const request = ++requests;
    if (request === 2) await mayReadTie;
    if (request === 4) await mayRelease;
    if (request > script.length) await mayReadAgain;
    const item = script[request - 1];
    return route.fulfill({ json: { ok: true, data: item ? [rootDelivered, item] : [rootDelivered] } });
  });

  const discussion = page.locator('.canvas-thread-popup');
  const message = discussion.locator(`[data-message-id="${reply.id}"]`);
  const status = message.locator('.comment-delivery-status');
  const add = discussion.getByRole('button', { name: 'Добавить в пул', exact: true });
  try {
    await page.goto(canvasUrl(design) + '&threadId=' + encodeURIComponent(thread.id));
    await expect(discussion.getByText('Отправлено · Orca', { exact: true })).toBeVisible();
    await add.click();
    await expect.poll(() => requests).toBe(2);
    // A second pool check discovers the reservation while the first check is still reading.
    await add.click();
    await expect(status).toHaveAttribute('data-delivery-status', 'sending');
    await expect.poll(() => requests).toBe(4);
    finishRelease();
    await expect(status).toHaveCount(0);
    finishFirstPoolRead();
    await expect.poll(() => requests).toBeGreaterThanOrEqual(5);
    await expect(message.getByText('В пуле', { exact: true })).toBeVisible();
    await expect(status).toHaveCount(0);
  } finally {
    finishFirstPoolRead();
    finishRelease();
    finishLaterReads();
  }
});
