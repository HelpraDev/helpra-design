import type { Locator, Page } from '@playwright/test';
import { commentPoolKey, parsePoolState } from '../../src/ui/commentPoolState.js';
import { poolItemKey } from '../../src/ui/commentPoolItems.js';
import { agentDeliveryReceiptSchema, type ConnectorOutcome } from '../../src/contracts/agent-delivery.js';
import { canvasTaskPath, canvasTaskReceiptPath } from '../../src/contracts/canvas-task.js';
import { commentPoolRequestSchema, replyDeliveryConflict, type CommentPoolRequest } from '../../src/contracts/comment-pool.js';
import type { AgentCommentDispatchPayload } from '../../src/embed/types.js';
import { commentDispatchId } from '../../src/service/agent/payload.js';
import { DispatchReceipts } from '../../src/service/agent/receipts.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { bridgeComment, openBridge, selectTarget, workIdentity } from '../fixtures/external-bridge.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { issuePat } from '../fixtures/external-oauth.js';
import { addCommentToPool, canvasUrl, desktopBoard, openComment, saveComment, selectCommentDelivery } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { commentsSchema, threadSchema } from './comments.js';
import { expect, test, type DesignScenario } from './fixture.js';

const copy = {
  ru: { pool: 'В пул', queued: 'В пуле', options: 'Способ отправки', save: 'Сохранить', send: 'Отправить',
    sent: 'Отправлено', add: 'Добавить в пул', remove: 'Убрать из пула', show: 'Показать пул', clear: 'Очистить пул',
    close: 'Закрыть комментарий' },
  en: { pool: 'Add to pool', queued: 'Queued', options: 'Delivery options', save: 'Save', send: 'Send',
    sent: 'Sent', add: 'Add to pool', remove: 'Remove from pool', show: 'Show pool', clear: 'Clear pool',
    close: 'Close comment' },
} as const;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=';
const reply = (popup: Locator, text: string) => popup.locator('.thread-replies .message').filter({ hasText: text });

async function restoreQueuedReply(page: Page, popup: Locator, message: Locator, owner?: string) {
  // These receipt tests exercise replies queued earlier or in another tab.
  const threadId = await popup.locator('.thread-detail').getAttribute('data-thread-id');
  const messageId = await message.getAttribute('data-message-id');
  const workingCopyId = new URL(page.url()).searchParams.get('workingCopyId');
  if (!workingCopyId || !threadId || !messageId) throw new Error('Missing queued reply identity');
  const key = commentPoolKey(owner, workingCopyId, 'canvas-landing');
  const ids = parsePoolState(await page.evaluate(storageKey => localStorage.getItem(storageKey), key)).ids;
  await page.evaluate(({ key, ids }) => {
    const previous = JSON.parse(localStorage.getItem(key) ?? '{}');
    localStorage.setItem(key, JSON.stringify({ ...previous, ids }));
    window.dispatchEvent(new StorageEvent('storage', { key }));
  }, { key, ids: [...ids, poolItemKey(threadId, messageId)] });
}

function deliveryGate() {
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}

async function openReplyGuardScenario(page: Page, design: DesignScenario) {
  await page.goto(canvasUrl(design));
  const threadId = await saveComment(page, await openComment(page), 'Discussion for competing delivery');
  await page.goto(canvasUrl(design) + '&threadId=' + threadId);
  const popup = page.locator('.canvas-thread-popup');
  const input = popup.getByRole('textbox');
  const actions = popup.locator('footer .comment-delivery-actions');
  await input.fill('Queued sibling reply');
  await selectCommentDelivery(page, actions, 'Add to pool');
  await input.press('Enter');
  const plane = page.locator('.comment-pool-segment > button');
  await expect(plane).toHaveText('1');
  async function sendNow(text: string) {
    await input.fill(text);
    await selectCommentDelivery(page, actions, 'Send');
    await actions.getByRole('button', { name: 'Send', exact: true }).click();
  }
  return { popup, plane, sendNow, threadId };
}

test('a direct retry removes its queued reply before the sibling batch can resend it', async ({ design, page }) => {
  const landed: AgentCommentDispatchPayload[] = [];
  const attempts: string[] = [];
  const gate = deliveryGate();
  const text = 'Retried reply';
  await installHost(page, 'light', 'en', async payload => {
    if (payload.comment.text === text) {
      attempts.push(payload.dispatchId);
      if (attempts.length === 1) return { delivered: false };
      await gate.wait;
    }
    landed.push(payload);
    return { delivered: true };
  });
  try {
    const { popup, plane, sendNow } = await openReplyGuardScenario(page, design);
    await sendNow(text);
    const message = reply(popup, text);
    const retry = message.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await restoreQueuedReply(page, popup, message);
    await expect(plane).toHaveText('2');
    await retry.click();
    await expect(plane).toHaveText('1');
    await expect(message.getByText('Queued', { exact: true })).toHaveCount(0);
    await expect(message.getByRole('button', { name: 'Add to pool', exact: true })).toHaveCount(0);
    await expect.poll(() => attempts.length).toBe(2);
    gate.release();
    await expect(message.getByText('Sent · Desktop', { exact: true })).toBeVisible();
    await plane.click();
    await expect(plane).toHaveCount(0);
    expect(new Set(attempts).size).toBe(1);
    expect(landed.filter(payload => payload.comment.text === text)).toHaveLength(1);
    expect(landed.find(payload => payload.commentPool)?.commentPool?.artboards[0]?.threads[0]?.replies?.map(reply => reply.text))
      .toEqual(['Queued sibling reply']);
  } finally { gate.release(); }
});

test('a reply awaiting its direct HTTP response cannot join a concurrent batch', async ({ design, page }) => {
  const landed: AgentCommentDispatchPayload[] = [];
  const prepared = deliveryGate();
  const responseGate = deliveryGate();
  await installHost(page, 'light', 'en', async payload => {
    landed.push(payload);
    return { delivered: true };
  });
  const { popup, plane, sendNow } = await openReplyGuardScenario(page, design);
  const text = 'Reply waiting for its direct call';
  await page.route('**/api/comments/*/dispatch-agent', async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    prepared.release();
    await responseGate.wait;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await sendNow(text);
    await prepared.wait;
    const message = reply(popup, text);
    await expect(message).toBeVisible();
    await expect(message.getByText('Sending…', { exact: true })).toBeVisible();
    await expect(message.getByRole('button', { name: 'Add to pool', exact: true })).toHaveCount(0);
    await expect(message.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await expect(plane).toHaveText('1');
    await plane.click();
    await expect(plane).toHaveCount(0);
    expect(landed).toHaveLength(1);
    expect(landed[0]?.commentPool?.artboards[0]?.threads[0]?.replies?.map(reply => reply.text)).toEqual(['Queued sibling reply']);
    responseGate.release();
    await expect(message.getByText('Sent · Desktop', { exact: true })).toBeVisible();
    await expect(popup.locator('footer').getByText('Sent · Desktop', { exact: true })).toHaveCount(0);
    expect(landed.map(payload => payload.comment.text).filter(body => body === text)).toHaveLength(1);
    expect(landed).toHaveLength(2);
  } finally { responseGate.release(); }
});

test('a confirmed local retry failure restores the queued badge after a sibling is sent', async ({ design, page }) => {
  const landed: AgentCommentDispatchPayload[] = [];
  const retryGate = deliveryGate();
  let directAttempts = 0;
  const text = 'Retry fails before the pool delivers this reply';
  await installHost(page, 'light', 'en', async payload => {
    if (payload.comment.text === text) {
      if (++directAttempts === 2) await retryGate.wait;
      return { delivered: false };
    }
    landed.push(payload);
    return { delivered: true };
  });
  try {
    const { popup, plane, sendNow } = await openReplyGuardScenario(page, design);
    await sendNow(text);
    const message = reply(popup, text);
    const queued = message.getByText('Queued', { exact: true });
    const retry = message.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await restoreQueuedReply(page, popup, message);
    await expect(queued).toBeVisible();
    await expect(plane).toHaveText('2');
    await retry.click();
    await expect(queued).toHaveCount(0);
    await expect(plane).toHaveText('1');
    await plane.click();
    await expect(plane).toHaveCount(0);
    expect(landed.map(batchReplyTexts)).toEqual([['Queued sibling reply']]);

    retryGate.release();
    await expect(retry).toBeVisible();
    await expect(queued).toBeVisible();
    await expect(plane).toHaveText('1');
    await plane.click();
    await expect(message.getByText('Sent · Desktop')).toBeVisible();
    await expect(plane).toHaveCount(0);
    expect(directAttempts).toBe(2);
    expect(landed.map(batchReplyTexts)).toEqual([['Queued sibling reply'], [text]]);
  } finally { retryGate.release(); }
});

const batchReplyTexts = (payload: AgentCommentDispatchPayload) =>
  payload.commentPool?.artboards.flatMap(artboard => artboard.threads.flatMap(thread => thread.replies?.map(reply => reply.text) ?? []));

test('a locally uncertain retry stays unconfirmed after reload and the sibling sends in one batch', async ({ design, page }) => {
  const landed: AgentCommentDispatchPayload[] = [];
  let directAttempts = 0;
  const text = 'Local retry with an uncertain delivery';
  await installHost(page, 'light', 'en', async payload => {
    if (payload.comment.text === text) {
      if (++directAttempts === 2) throw new Error('Fixture lost the direct acknowledgement');
      return { delivered: false };
    }
    landed.push(payload);
    return { delivered: true };
  });
  const { popup, plane, sendNow, threadId } = await openReplyGuardScenario(page, design);
  await sendNow(text);
  const message = reply(popup, text);
  const retry = message.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeVisible();
  await restoreQueuedReply(page, popup, message);
  await expect(plane).toHaveText('2');
  await retry.click();
  await expect(message.locator('[data-delivery-status=unknown]')).toBeVisible();
  await page.goto(canvasUrl(design) + '&threadId=' + threadId);
  await expect(message.locator('[data-delivery-status=unknown]')).toBeVisible();
  await expect(plane).toHaveText('1');
  const endpoint = canvasTaskPath(design.workingCopyId);
  const posted: number[] = [];
  page.on('response', response => {
    if (response.url().endsWith(endpoint) && response.request().method() === 'POST') posted.push(response.status());
  });
  await plane.click();
  await expect(reply(popup, 'Queued sibling reply').getByText('Sent · Desktop')).toBeVisible();
  await expect(message.locator('[data-delivery-status=unknown]')).toBeVisible();
  await expect(plane).toHaveCount(0);
  expect(posted).toEqual([200]);
  expect(directAttempts).toBe(2);
  expect(landed.map(batchReplyTexts)).toEqual([['Queued sibling reply']]);
});

test('a reply reserved after preflight cannot block delivery of its queued sibling', async ({ design, page }) => {
  const landed: AgentCommentDispatchPayload[] = [];
  await installHost(page, 'light', 'en', async payload => {
    landed.push(payload);
    return { delivered: true };
  });
  const { popup, plane, threadId } = await openReplyGuardScenario(page, design);
  const { workingCopyId, stateDir } = design;
  const text = 'Reply whose receipt changes during the batch';
  await popup.getByRole('textbox').fill(text);
  const saved = page.waitForResponse(response => response.url().endsWith('/design_reply_comment') && response.ok());
  await selectCommentDelivery(page, popup.locator('footer'), 'Save');
  await popup.locator('footer').getByRole('button', { name: 'Save', exact: true }).click();
  const thread = threadSchema.parse((await (await saved).json()).data);
  const messageId = thread.messages.at(-1)?.id;
  if (!messageId) throw new Error('Missing conflicting reply');
  const message = reply(popup, text);
  await restoreQueuedReply(page, popup, message);
  await expect(plane).toHaveText('2');

  const endpoint = canvasTaskPath(workingCopyId);
  const dispatchId = commentDispatchId(workingCopyId, threadId, messageId);
  await page.route('**' + endpoint, async route => {
    await new DispatchReceipts(stateDir).change(dispatchId, () => ({
      dispatchId, workingCopyId, threadId, messageId, targetId: 'host-bridge', targetName: 'Desktop', recipient: 'fixture-chat',
      status: 'failed', started: true, owner: 'competing-fixture', attempt: 2, updatedAt: new Date().toISOString(), errorCode: 'delivery_unknown',
    }));
    await route.continue();
  }, { times: 1 });
  const conflict = page.waitForResponse(response => response.url().endsWith(endpoint) && response.status() === 409);
  const sent = page.waitForResponse(response => response.url().endsWith(endpoint) && response.request().method() === 'POST' && response.ok());
  await plane.click();
  expect(await (await conflict).json()).toMatchObject({ error: { code: replyDeliveryConflict } });
  expect((await sent).status()).toBe(200);
  await expect(reply(popup, 'Queued sibling reply').getByText('Sent · Desktop')).toBeVisible();
  await expect(message.locator('[data-delivery-status=unknown]')).toBeVisible();
  await expect(plane).toHaveCount(0);
  expect(landed.map(batchReplyTexts)).toEqual([['Queued sibling reply']]);
});

test('one pool click retries the fenced batch after the competing direct retry fails', async ({ design, page }) => {
  const landed: AgentCommentDispatchPayload[] = [];
  const text = 'Reply whose direct retry fails during pool submission';
  await installHost(page, 'light', 'en', async payload => {
    if (payload.comment.text === text) return { delivered: false };
    landed.push(payload);
    return { delivered: true };
  });
  const { popup, plane, sendNow, threadId } = await openReplyGuardScenario(page, design);
  const { workingCopyId } = design;
  const initial = page.waitForRequest(request => request.url().endsWith(`/api/comments/${threadId}/dispatch-agent`) && request.method() === 'POST');
  await sendNow(text);
  const original = await initial;
  const message = reply(popup, text);
  await expect(message.getByRole('button', { name: 'Retry' })).toBeVisible();
  await restoreQueuedReply(page, popup, message);
  await expect(plane).toHaveText('2');

  const endpoint = canvasTaskPath(workingCopyId);
  const requests: Array<{ status: number; operationId: string; threads: CommentPoolRequest['threads'] }> = [];
  page.on('response', response => {
    if (response.url().endsWith(endpoint) && response.request().method() === 'POST') {
      const { operationId, threads } = commentPoolRequestSchema.parse(response.request().postDataJSON());
      requests.push({ status: response.status(), operationId, threads });
    }
  });
  await page.route('**' + endpoint, async route => {
    const headers = await original.allHeaders();
    delete headers['content-length'];
    const competing = await page.request.post(original.url(), { headers, data: { ...original.postDataJSON(), retry: true } });
    expect(competing.status()).toBe(200);
    const dispatch = agentDeliveryReceiptSchema.parse((await competing.json()).data.dispatch);
    expect(dispatch).toMatchObject({ attempt: 2, delivery: { phase: 'sending' } });

    const conflict = await route.fetch();
    expect(conflict.status()).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: replyDeliveryConflict } });
    const acknowledgement = new URL('/api/agent-dispatch/' + dispatch.dispatchId + '/result', original.url()).href;
    const failed = await page.request.post(acknowledgement, { headers, data: { attempt: dispatch.attempt, delivered: false } });
    expect(failed.status()).toBe(200);
    expect(await failed.json()).toMatchObject({ data: { status: 'failed', errorCode: 'delivery_failed' } });
    await route.fulfill({ response: conflict });
  }, { times: 1 });
  const fence = page.waitForResponse(response => response.url().includes(endpoint + '/') && response.url().endsWith('/fence'));
  await plane.click();
  expect(await (await fence).json()).toMatchObject({ data: { fenced: true } });
  await expect(message.getByText('Sent · Desktop')).toBeVisible();
  await expect(reply(popup, 'Queued sibling reply').getByText('Sent · Desktop')).toBeVisible();
  await expect(plane).toHaveCount(0);
  expect(requests.map(({ status }) => status)).toEqual([409, 200]);
  const [first, replacement] = requests;
  if (!first || !replacement) throw new Error('Missing original or replacement batch');
  expect((await fence).url()).toContain(canvasTaskReceiptPath(workingCopyId, first.operationId) + '/fence');
  expect(replacement.operationId).not.toBe(first.operationId);
  expect(replacement.threads).toEqual(first.threads);
  expect(landed.map(batchReplyTexts)).toEqual([['Queued sibling reply', text]]);
});

(['failed', 'accepted', 'unknown'] as const).forEach(outcome => test(
  'personal bridge reconciles a queued retry after its receipt becomes ' + outcome, async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    const owner = await fixture.session('designer');
    const pat = await issuePat(fixture, owner, 'Reply test bridge', ['read', 'review']);
    const agent = bridge = await openBridge(fixture, pat.secret);
    await selectTarget(fixture, owner.headers, 'orca');
    const root = await bridgeComment(fixture, owner.headers, 'Personal bridge discussion');
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    await signIn(page, fixture.controlOrigin, fixtureEmail('designer'), admin.password, 'en');
    const url = fixture.controlOrigin + '/?' + new URLSearchParams({
      workingCopyId: root.workingCopyId, artboardId: desktopBoard, threadId: root.threadId,
    });
    await page.goto(url);
    const popup = page.locator('.canvas-thread-popup');
    const input = popup.getByRole('textbox');
    const actions = popup.locator('footer .comment-delivery-actions');
    const sibling = 'Personal sibling stays eligible';
    if (outcome !== 'failed') {
      await input.fill(sibling);
      await selectCommentDelivery(page, actions, 'Add to pool');
      await actions.getByRole('button', { name: 'Add to pool', exact: true }).click();
      await expect(reply(popup, sibling).getByText('Queued', { exact: true })).toBeVisible();
    }
    const text = 'Personal retry with a ' + outcome + ' receipt';
    await input.fill(text);
    await selectCommentDelivery(page, actions, 'Send');
    const failed = { status: 'failed', code: 'delivery_failed', retry: 'same-target' } satisfies ConnectorOutcome;
    const dispatch = (path: string) => page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST');
    const directPath = '/api/comments/' + root.threadId + '/dispatch-agent';
    async function takeWork() {
      const work = await agent.next();
      if (work?.kind !== 'deliver') throw new Error('Missing bridge delivery');
      expect((await agent.start(work)).status).toBe(200);
      return work;
    }
    async function finishWork(work: Awaited<ReturnType<typeof takeWork>>, outcome: ConnectorOutcome) {
      expect((await agent.raw('result', { ...workIdentity(work), report: { outcome } })).status).toBe(200);
    }
    const direct = dispatch(directPath);
    await actions.getByRole('button', { name: 'Send', exact: true }).click();
    expect((await direct).status()).toBe(200);
    const first = await takeWork();
    expect(first.payload.comment.text).toBe(text);
    await finishWork(first, failed);

    const plane = page.locator('.comment-pool-segment > button');
    const message = reply(popup, text);
    const retry = message.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await restoreQueuedReply(page, popup, message, fixture.memberIds.designer);
    await expect(message.getByText('Queued', { exact: true })).toBeVisible();
    await expect(plane).toHaveText(outcome === 'failed' ? '1' : '2');
    const repeated = dispatch(directPath);
    await retry.click();
    expect((await repeated).status()).toBe(200);
    const second = await takeWork();
    expect(second.dispatchId).toBe(first.dispatchId);
    expect(second.attempt).toBe(2);
    if (outcome === 'failed') {
      await expect(plane).toHaveCount(0);
      await popup.getByRole('button', { name: 'Close comment', exact: true }).click();
      await finishWork(second, failed);
      await expect(plane).toHaveText('1');
      await page.goto(url);
      await expect(message.getByText('Queued', { exact: true })).toBeVisible();
    } else if (outcome === 'accepted') {
      await page.goto(url);
      await expect(message.locator('[data-delivery-status=sending]')).toBeVisible();
      await finishWork(second, { status: 'accepted' });
      await expect(message.getByText('Sent · Orca')).toBeVisible();
    } else {
      await finishWork(second, { status: 'unknown', code: 'delivery_unknown', retry: 'none' });
      await expect(message.locator('[data-delivery-status=unknown]')).toBeVisible();
      await page.goto(url);
      await expect(message.locator('[data-delivery-status=unknown]')).toBeVisible();
    }
    await expect(plane).toHaveText('1');

    const poolPath = canvasTaskPath(root.workingCopyId);
    const posted: number[] = [];
    page.on('response', response => {
      if (response.url().endsWith(poolPath) && response.request().method() === 'POST') posted.push(response.status());
    });
    const pooled = dispatch(poolPath);
    await plane.click();
    expect((await pooled).status()).toBe(200);
    const batch = await takeWork();
    expect(batch.dispatchId).not.toBe(first.dispatchId);
    expect(batchReplyTexts(batch.payload)).toEqual([outcome === 'failed' ? text : sibling]);
    await finishWork(batch, { status: 'accepted' });
    await expect(reply(popup, outcome === 'failed' ? text : sibling).getByText('Sent · Orca')).toBeVisible();
    if (outcome === 'unknown') await expect(message.locator('[data-delivery-status=unknown]')).toBeVisible();
    await expect(plane).toHaveCount(0);
    expect(await agent.next()).toBeNull();
    expect(posted).toEqual([200]);
  } finally { bridge?.close(); await browser.close(); await fixture.close(); }
}));

test('the pool sends a reply after its expired local preparation reports failed', async ({ design, page }) => {
  const landed: AgentCommentDispatchPayload[] = [];
  await installHost(page, 'light', 'en', async payload => {
    landed.push(payload);
    return { delivered: true };
  });
  const { popup, plane, threadId } = await openReplyGuardScenario(page, design);
  const { workingCopyId } = design;
  const notes = await design.client.operation('design_list_comments', { workingCopyId, threadId, waitForOriginals: false }, commentsSchema);
  const thread = notes.threads.find(({ thread }) => thread.id === threadId)?.thread;
  const messageId = thread?.messages.at(-1)?.id;
  if (!thread || !messageId) throw new Error('Missing queued reply');
  const dispatchId = commentDispatchId(workingCopyId, threadId, messageId);
  const targetRef = 'fixture-chat';
  await new DispatchReceipts(design.stateDir).change(dispatchId, () => ({
    dispatchId, workingCopyId, threadId, messageId, targetId: 'host-bridge', targetName: 'Desktop', recipient: targetRef,
    status: 'queued', started: false, owner: 'expired-fixture', attempt: 1, updatedAt: new Date(Date.now() - 31_000).toISOString(),
    connector: { version: 2, key: { providerId: 'host', instanceId: 'desktop-host', targetRef },
      label: 'Desktop', threadVersion: thread.threadVersion, delivery: { phase: 'preparing' } },
  }));
  const statusPath = `/api/working-copies/${workingCopyId}/comments/${threadId}/dispatches`;
  const receipt = page.waitForResponse(response => response.url().endsWith(statusPath) && response.ok());
  await page.goto(canvasUrl(design) + '&threadId=' + threadId);
  expect(await (await receipt).json()).toMatchObject({ data: [{ messageId, dispatch: { delivery: { status: 'failed' } } }] });
  const posting = page.waitForResponse(response => response.url().endsWith(canvasTaskPath(workingCopyId)) && response.request().method() === 'POST');
  await plane.click();
  expect((await posting).status()).toBe(200);
  await expect(reply(popup, 'Queued sibling reply').getByText('Sent · Desktop')).toBeVisible();
  await expect(plane).toHaveCount(0);
  expect(landed.map(batchReplyTexts)).toEqual([['Queued sibling reply']]);
});

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`saves, queues and sends replies independently in ${theme} ${language}`, async ({ design, page }, info) => {
      const labels = copy[language];
      const sentLabel = labels.sent + ' · Desktop';
      const sent: AgentCommentDispatchPayload[] = [];
      await installHost(page, theme, language, async payload => { sent.push(payload); return { delivered: true }; });
      await page.goto(canvasUrl(design));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const rootForm = await openComment(page);
      const acknowledged = page.waitForResponse(response =>
        /\/api\/agent-dispatch\/[^/]+\/result$/.test(response.url()) && response.ok());
      const threadId = await saveComment(page, rootForm, 'Previously delivered comment', 'send');
      await acknowledged;
      expect(sent).toHaveLength(1);
      const threadUrl = canvasUrl(design) + '&threadId=' + threadId;
      await page.goto(threadUrl);

      const popup = page.locator('.canvas-thread-popup');
      const footer = popup.locator('footer');
      const actions = footer.locator('.comment-delivery-actions');
      const options = actions.getByRole('button', { name: labels.options });
      const input = popup.getByRole('textbox');
      const menu = page.getByRole('menu', { name: labels.options });
      const plane = page.locator('.comment-pool-segment > button');
      await expect(footer.getByText(sentLabel, { exact: true })).toHaveCount(0);

      await input.fill('Previously delivered reply');
      await expect(footer.locator('.thread-status-actions > button')).toHaveCount(3);
      await expect(popup.locator('.thread-reply-line button')).toHaveCount(0);
      await expect(input).toBeVisible();
      expect(await input.evaluate(element => (
        Math.abs(element.getBoundingClientRect().width - (element.parentElement?.getBoundingClientRect().width ?? 0)) < 1
      ))).toBe(true);
      await expect(actions.getByRole('button', { name: labels.send, exact: true })).toBeEnabled();
      await options.click();
      await expectCompactPopup(menu, theme, 'lift');
      await expect(menu.getByRole('menuitemradio')).toHaveText([labels.send, language === 'ru' ? 'В очередь' : 'Queue', labels.pool, labels.save]);
      await expect(menu).toHaveCSS('position', 'fixed');
      expect(await menu.evaluate(element => !element.closest('.canvas-thread-popup') &&
        element.scrollHeight === element.clientHeight)).toBe(true);
      await expect.poll(async () => {
        const [dropdown, trigger] = await Promise.all([menu.boundingBox(), options.boundingBox()]);
        return dropdown && trigger ? {
          above: dropdown.y + dropdown.height <= trigger.y,
          aligned: Math.abs(dropdown.x + dropdown.width - trigger.x - trigger.width) <= 4,
          insideViewport: dropdown.x >= 0 && dropdown.y >= 0 &&
            dropdown.x + dropdown.width <= 1440 && dropdown.y + dropdown.height <= 1000,
        } : null;
      }).toEqual({ above: true, aligned: true, insideViewport: true });
      await menu.getByRole('menuitemradio', { name: labels.send, exact: true }).click();
      await expect(footer.getByRole('button', { name: labels.send, exact: true })).toBeEnabled();
      expect(await footer.evaluate(element => element.scrollWidth === element.clientWidth)).toBe(true);
      await input.press('Meta+Enter');
      await expect(reply(popup, 'Previously delivered reply').getByText(sentLabel)).toBeVisible();
      await expect(footer.getByText(sentLabel, { exact: true })).toHaveCount(0);
      await expect(plane).toHaveCount(0);
      expect(sent.map(payload => payload.comment.text)).toEqual(['Previously delivered comment', 'Previously delivered reply']);

      // Reopen the screenshot state with an already sent root and reply.
      await page.goto(threadUrl);
      await expect(popup.locator('.message').getByText(sentLabel, { exact: true })).toHaveCount(2);
      await expect(footer.getByText(sentLabel, { exact: true })).toHaveCount(0);
      await input.fill('Ordinary saved reply');
      await expect(actions.getByRole('button', { name: labels.send, exact: true })).toBeEnabled();
      await page.screenshot({ path: info.outputPath('reply-draft-actions.png'), animations: 'disabled' });
      await options.click();
      await expect(menu).toBeVisible();
      await page.screenshot({ path: info.outputPath('reply-delivery-options.png'), animations: 'disabled' });
      await menu.getByRole('menuitemradio', { name: labels.save, exact: true }).click();
      await actions.getByRole('button', { name: labels.save, exact: true }).click();
      const ordinary = reply(popup, 'Ordinary saved reply');
      await expect(ordinary).toBeVisible();
      await expect(ordinary.locator('.badge, [data-delivery-status]')).toHaveCount(0);
      await expect(plane).toHaveCount(0);
      expect(sent).toHaveLength(2);

      await input.fill('Reply to queue');
      await selectCommentDelivery(page, actions, labels.pool);
      await input.press('Enter');
      const queued = reply(popup, 'Reply to queue');
      await expect(queued.getByText(labels.queued, { exact: true })).toBeVisible();
      await expect(plane).toHaveText('1');
      await expect(popup.locator('.message').getByRole('button', { name: labels.remove, exact: true })).toHaveCount(0);
      await footer.getByRole('button', { name: labels.remove, exact: true }).click();
      await expect(queued).toBeVisible();
      await expect(queued.getByText(labels.queued, { exact: true })).toHaveCount(0);
      await expect(plane).toHaveCount(0);
      await restoreQueuedReply(page, popup, queued);
      await expect(plane).toHaveText('1');

      await popup.locator('input[type=file]').setInputFiles({
        name: 'drawing.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
      });
      await expect(popup.getByTestId('review-attachment-drafts').getByAltText('drawing.png')).toBeVisible();
      await expect(input).toHaveValue('');
      await expect(actions.getByRole('button', { name: labels.pool, exact: true })).toBeEnabled();
      await expect(options).toBeEnabled();
      await actions.getByRole('button', { name: labels.pool, exact: true }).click();
      await expect(plane).toHaveText('2');

      await plane.click({ button: 'right' });
      await page.getByRole('menuitem', { name: labels.show }).click();
      const panel = page.getByTestId('discussions-panel');
      await expect(panel.locator('.discussion-row')).toHaveCount(1);
      await expect(panel.getByText(labels.queued, { exact: true })).toBeVisible();
      await expect(panel.locator('.discussion-row').getByRole('button', { name: labels.remove, exact: true })).toBeEnabled();
      await popup.getByRole('button', { name: labels.close, exact: true }).click();
      const newForm = await openComment(page, 'Explore the product');
      await newForm.getByRole('textbox').fill('New queued comment');
      await addCommentToPool(page, newForm);
      await expect(plane).toHaveText('3');
      await plane.click();
      await expect(plane).toHaveCount(0);
      expect(sent).toHaveLength(3);
      expect(sent[2]?.commentPool).toMatchObject({ artboards: [{ threads: [
        { threadId, replies: [{ text: 'Reply to queue' }, { text: '', attachments: [{ fileName: 'drawing.png', dataBase64: png }] }] },
        { text: 'New queued comment' },
      ] }] });
      expect(sent[2]?.commentPool?.artboards[0]?.threads[0]?.text).toBeUndefined();
      expect(sent[2]?.comment.text).not.toContain('Ordinary saved reply');

      await page.goto(threadUrl);
      await expect(reply(popup, 'Reply to queue').getByText(sentLabel)).toBeVisible();
      await expect(popup.locator('.thread-replies .message').filter({ has: page.getByAltText('drawing.png') }).getByText(sentLabel)).toBeVisible();
      await expect(ordinary.locator('.badge, [data-delivery-status]')).toHaveCount(0);
      await expect(popup.locator('.message').getByRole('button', { name: labels.add, exact: true })).toHaveCount(0);
      await footer.locator('.thread-status-actions').getByRole('button', { name: labels.add, exact: true }).click();
      await expect(plane).toHaveText('1');
      await plane.click({ button: 'right' });
      await page.getByRole('menuitem', { name: labels.clear }).click();
      await expect(plane).toHaveCount(0);
      await expect(ordinary).toBeVisible();
      expect(sent).toHaveLength(3);
    });
  }
}
