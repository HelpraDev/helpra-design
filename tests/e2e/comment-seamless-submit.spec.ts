import type { Locator, Page } from '@playwright/test';
import { commentPoolKey } from '../../src/ui/commentPoolState.js';
import { commentPopupMargin } from '../../src/ui/commentPopupDrag.js';
import { fakeOrca } from '../fixtures/orca.js';
import { commentTargetPoint } from '../ui/comment-target.js';
import { canvasUrl, openComment, openPencilComposer, selectCommentDelivery } from './agent-delivery-steps.js';
import { dragCommentPopup, popupBounds } from './comment-popup-drag-steps.js';
import { expect } from './fixture.js';
import { test } from './comment-browser-test.js';

const orca = fakeOrca();
const createEndpoint = '**/api/operations/design_create_comment';
const replyEndpoint = '**/api/operations/design_reply_comment';
const modes = ['Отправить', 'В пул', 'Сохранить'] as const;
const threadCard = (page: Page) => page.locator('.canvas-thread-popup');

test.use({
  userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(orca.run); },
});

test.beforeEach(async ({ design, page }) => {
  Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: design.controlOrigin, active: true, agentOpen: true, fail: false, sent: [] });
  await page.goto(canvasUrl(design));
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
});

async function holdSubmission(page: Page, endpoint: string, reject = false) {
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const request = page.waitForRequest(endpoint);
  const response = page.waitForResponse(endpoint);
  await page.route(endpoint, async route => {
    await gate;
    if (reject) {
      await route.fulfill({ json: { ok: false, error: { code: 'invalid_input', message: 'Test submission rejected' } } });
    } else {
      await route.continue();
    }
  }, { times: 1 });
  return { request, response, release };
}

async function recordPopover(card: Locator, slowFirstResize = false) {
  const node = await card.elementHandle();
  if (!node) throw new Error('Expected an open comment card');
  await expect.poll(() => node.evaluate(element => element.getAnimations().length)).toBe(0);
  const start = await popupBounds(card);
  const token = await node.evaluateHandle((element, slowFirstResize) => {
    const snapshot = { frames: 0, removed: 0, hidden: 0, maxDx: 0, maxDy: 0, maxFrameDy: 0, retargeted: false };
    const animations = new Set<Animation>();
    const viewportAdjustments = new Set<Animation>();
    const start = element.getBoundingClientRect();
    let previousY = start.y;
    let frame = 0;
    const check = () => {
      const { opacity, display, visibility } = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      if (!element.isConnected || Number(opacity) === 0 || display === 'none' || visibility === 'hidden' || !box.height) snapshot.hidden++;
      for (const animation of element.getAnimations()) {
        if (animation.effect instanceof KeyframeEffect && animation.effect.getKeyframes().every(frame => 'height' in frame)) {
          // Keep the first adjustment active across the real HTTP response on slower CI.
          if (slowFirstResize && !viewportAdjustments.size) animation.updatePlaybackRate(0.08);
          if (!viewportAdjustments.has(animation) && viewportAdjustments.values().next().value?.playState === 'idle') {
            snapshot.retargeted = true;
          }
          viewportAdjustments.add(animation);
        } else {
          animations.add(animation);
        }
      }
      snapshot.maxDx = Math.max(snapshot.maxDx, Math.abs(box.x - start.x));
      snapshot.maxDy = Math.max(snapshot.maxDy, Math.abs(box.y - start.y));
    };
    const mutations = new MutationObserver(records => {
      for (const record of records) {
        for (const removed of record.removedNodes) if (removed.contains(element)) snapshot.removed++;
      }
      check();
    });
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    const animationStart = (event: Event) => {
      if (event.target === element) check();
    };
    element.addEventListener('animationstart', animationStart);
    const tick = () => {
      snapshot.frames++;
      check();
      const { y } = element.getBoundingClientRect();
      snapshot.maxFrameDy = Math.max(snapshot.maxFrameDy, Math.abs(y - previousY));
      previousY = y;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return {
      firstResizeRunning: () => viewportAdjustments.size === 1 &&
        viewportAdjustments.values().next().value?.playState === 'running',
      afterFrames: (count: number) => new Promise<void>(resolve => {
        const target = snapshot.frames + count;
        const wait = () => snapshot.frames >= target ? resolve() : requestAnimationFrame(wait);
        requestAnimationFrame(wait);
      }),
      stop: () => {
        cancelAnimationFrame(frame);
        mutations.disconnect();
        element.removeEventListener('animationstart', animationStart);
        return { ...snapshot, animations: animations.size, viewportAdjustments: viewportAdjustments.size };
      },
    };
  }, slowFirstResize);
  return {
    afterFrames: () => token.evaluate(recording => recording.afterFrames(6)),
    firstResizeRunning: () => token.evaluate(recording => recording.firstResizeRunning()),
    async expectContinuous(current: Locator, reClamps: false | 'overlap' = false) {
      await expect.poll(() => node.evaluate(element => element.getAnimations().length)).toBe(0);
      const end = await popupBounds(current);
      expect(Math.abs(end.x - start.x)).toBeLessThanOrEqual(1);
      expect(await node.evaluate((element, current) => element === current, await current.elementHandle())).toBe(true);
      const { frames, removed, hidden, animations, viewportAdjustments, maxDx, maxDy, maxFrameDy, retargeted } =
        await token.evaluate(recording => recording.stop());
      expect(frames).toBeGreaterThanOrEqual(6);
      expect({ removed, hidden, animations }).toEqual({ removed: 0, hidden: 0, animations: 0 });
      expect(maxDx).toBeLessThanOrEqual(1);
      if (reClamps) {
        expect(viewportAdjustments).toBeGreaterThanOrEqual(2);
        expect(retargeted).toBe(true);
        expect(maxDy).toBeGreaterThan(180);
        expect(maxFrameDy).toBeLessThan(100);
        expect(end.y + end.height).toBeLessThanOrEqual(await card.page().evaluate(() => innerHeight - 15));
      } else {
        expect(viewportAdjustments).toBe(0);
        expect(maxDy).toBeLessThanOrEqual(1);
        expect(Math.abs(end.y - start.y)).toBeLessThanOrEqual(1);
      }
      await token.dispose();
      await node.dispose();
    },
  };
}

async function openRegion(page: Page) {
  const target = page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const start = await commentTargetPoint(target);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - 52, start.y - 34, { steps: 5 });
  await page.mouse.up();
  return page.locator('.canvas-comment-composer');
}

async function moveToRoomyPosition(card: Locator) {
  const start = await popupBounds(card);
  await dragCommentPopup(card, (x, y) => ({ x: x + 260 - start.x, y: y + 128 - start.y }));
  const moved = await popupBounds(card);
  expect(Math.hypot(moved.x - start.x, moved.y - start.y)).toBeGreaterThan(20);
}

const drafts = { point: openComment, region: openRegion, drawing: openPencilComposer };
for (const [kind, open] of Object.entries(drafts)) {
  for (const mode of modes) {
    test(`${kind} → ${mode}: Enter keeps the same card on every frame`, async ({ page }) => {
      const card = await open(page);
      const text = card.getByRole('textbox');
      const body = `Seamless ${kind} first comment ${mode}`;
      await text.fill(body);
      await selectCommentDelivery(page, card, mode);
      await expect(card.getByRole('button', { name: mode, exact: true })).toBeEnabled();
      await moveToRoomyPosition(card);
      const recording = await recordPopover(card);
      const save = await holdSubmission(page, createEndpoint);
      try {
        await text.press('Enter');
        await save.request;
        await recording.afterFrames();
        await expect(text).toHaveValue(body);
        await expect(card.locator('[data-delivery-status="sending"]')).toHaveText(mode === 'Отправить' ? 'Отправляется…' : 'Сохранение комментария…');
        await expect(card.getByRole('button', { name: mode, exact: true })).toBeDisabled();
      } finally { save.release(); }
      expect((await save.response).ok()).toBe(true);
      const thread = threadCard(page);
      await expect(thread.getByText(body, { exact: true })).toBeVisible();
      const status = mode === 'Отправить' ? 'Отправлено · Orca' : mode === 'В пул' ? 'В пуле' : 'Сохранён';
      await expect(thread.locator('.thread-primary-message').getByText(status, { exact: true })).toBeVisible();
      await expect(thread.getByRole('textbox')).toHaveValue('');
      await expect(thread.getByRole('textbox')).toBeFocused();
      await recording.expectContinuous(thread);
    });
  }
}

test('click retains the first draft and status on error, then retries in place', async ({ page }) => {
  const card = await openComment(page);
  await selectCommentDelivery(page, card, 'Сохранить');
  const text = card.getByRole('textbox');
  await text.fill('Retained first comment');
  await moveToRoomyPosition(card);
  const recording = await recordPopover(card);
  const failure = await holdSubmission(page, createEndpoint, true);
  try {
    await card.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await failure.request;
    await recording.afterFrames();
  } finally { failure.release(); }
  await expect(card.getByRole('alert')).toContainText('Test submission rejected');
  await expect(text).toHaveValue('Retained first comment');
  await expect(text).toBeEditable();
  await text.fill('Retried first comment');
  await card.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const thread = threadCard(page);
  await expect(thread.getByText('Retried first comment')).toBeVisible();
  await recording.expectContinuous(thread);
});

test('reply Enter in a reopened dragged thread keeps its viewport origin on rejection and retry', async ({ page }) => {
  const card = await openComment(page);
  await selectCommentDelivery(page, card, 'Сохранить');
  await card.getByRole('textbox').fill('First comment for a reply');
  await expect(card.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await card.getByRole('textbox').press('Enter');
  const thread = threadCard(page);
  await expect(thread.getByText('First comment for a reply')).toBeVisible();
  const threadId = await thread.getAttribute('data-thread-id');
  await thread.getByRole('button', { name: 'Закрыть комментарий', exact: true }).click();
  await expect(thread).toHaveCount(0);
  const pin = page.locator(`.comment-pin[data-thread-id="${threadId}"]`);
  await pin.click();
  await expect(thread.getByText('First comment for a reply')).toBeVisible();
  // The pin-aligned origin must depend on the card height for this to catch a reset.
  const { y: pinY } = await popupBounds(pin);
  const viewportHeight = await page.evaluate(() => innerHeight);
  await page.locator('.workspace').dispatchEvent('wheel', { deltaY: pinY - viewportHeight + 80, clientX: 200, clientY: 240 });
  await expect.poll(async () => {
    const { y, height } = await popupBounds(thread);
    return y + height;
  }).toBeCloseTo(viewportHeight - 2 * commentPopupMargin, 0);
  const reply = thread.getByRole('textbox');
  await moveToRoomyPosition(thread);
  await reply.fill('Retained reply');
  const recording = await recordPopover(thread);
  const failure = await holdSubmission(page, replyEndpoint, true);
  try {
    await reply.press('Enter');
    await failure.request;
    await recording.afterFrames();
  } finally { failure.release(); }
  await expect(thread.getByRole('alert')).toContainText('Test submission rejected');
  await expect(reply).toHaveValue('Retained reply');
  const success = await holdSubmission(page, replyEndpoint);
  try {
    await reply.press('Enter');
    await success.request;
    await recording.afterFrames();
    await expect(reply).toHaveValue('Retained reply');
  } finally { success.release(); }
  await expect(thread.locator('.thread-replies')).toContainText('Retained reply');
  await expect(reply).toHaveValue('');
  await expect(reply).toBeFocused();
  await recording.expectContinuous(thread);
});

test('pending delivery discovered by a pool check resumes polling an idle discussion', async ({ page }) => {
  const statuses = '**/api/working-copies/*/comments/*/dispatches';
  let reads = 0;
  let replyId: string | null = null;
  let nextStatus: 'queued' | 'delivered' | undefined;
  let releaseDelivery = () => {};
  const mayDeliver = new Promise<void>(resolve => { releaseDelivery = resolve; });
  await page.route(statuses, async route => {
    reads++;
    const status = nextStatus;
    if (status === 'queued') nextStatus = 'delivered';
    if (status === 'delivered') await mayDeliver;
    return route.fulfill({ json: { ok: true, data: replyId && status ? [{ messageId: replyId, dispatch: {
      dispatchId: 'dsp_' + '1'.repeat(32), targetId: 'orca', targetName: 'Orca', status, updatedAt: new Date().toISOString(),
    } }] : [] } });
  });

  const card = await openComment(page);
  await selectCommentDelivery(page, card, 'Сохранить');
  await card.getByRole('textbox').fill('Open discussion without a dispatch');
  await card.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const thread = threadCard(page);
  await expect(thread.getByText('Open discussion without a dispatch')).toBeVisible();
  await selectCommentDelivery(page, thread, 'Сохранить');
  const refreshed = page.waitForResponse(statuses);
  await thread.getByRole('textbox').fill('Reply delivered from another tab');
  await thread.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const message = thread.locator('.thread-replies .message').filter({ hasText: 'Reply delivered from another tab' });
  replyId = await message.getAttribute('data-message-id');
  expect(replyId).toBeTruthy();
  await refreshed;
  await expect(message.locator('.comment-delivery-status')).toHaveCount(0);
  const idleReads = reads;
  await page.clock.install();
  await page.clock.runFor(2500);
  expect(reads).toBe(idleReads);

  nextStatus = 'queued';
  const poolCheck = page.waitForResponse(statuses);
  try {
    await thread.getByRole('button', { name: 'Добавить в пул', exact: true }).click();
    await poolCheck;
    await expect(message.locator('[data-delivery-status="queued"]')).toBeVisible();
  } finally { releaseDelivery(); }
  await expect(message.getByText('Отправлено · Orca', { exact: true })).toBeVisible();
  expect(reads).toBeGreaterThanOrEqual(idleReads + 2);
  expect(orca.state.sent).toEqual([]);
});

test('retargets an active viewport resize on a fast create response', async ({ page }) => {
  const card = await openComment(page);
  await selectCommentDelivery(page, card, 'Сохранить');
  const text = card.getByRole('textbox');
  await text.fill(Array.from({ length: 26 }, (_, i) => `Paragraph ${i + 1} of a long comment.`).join('\n\n'));
  await expect(card.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await dragCommentPopup(card, (x, y) => ({ x, y: y + 1000 }));
  const save = await holdSubmission(page, createEndpoint);
  const recording = await recordPopover(card, true);
  try {
    await text.press('Enter');
    await save.request;
    await expect(card.locator('[data-delivery-status="sending"]')).toBeVisible();
    await expect.poll(recording.firstResizeRunning).toBe(true);
  } finally { save.release(); }
  const thread = threadCard(page);
  await expect(thread.getByText('Paragraph 26 of a long comment.')).toBeVisible();
  await expect(thread.getByRole('button', { name: 'Закрыть комментарий', exact: true })).toBeInViewport({ ratio: 1 });
  await recording.expectContinuous(thread, 'overlap');
});

for (const kind of ['point', 'region'] as const) {
  test(`Hand during a ${kind} save consumes the draft without opening the thread`, async ({ page }) => {
    const card = await drafts[kind](page);
    await selectCommentDelivery(page, card, 'Сохранить');
    const text = card.getByRole('textbox');
    const body = `Already saved ${kind} draft`;
    await text.fill(body);
    await expect(card.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
    const hand = page.getByRole('button', { name: 'Перемещение', exact: true });
    const save = await holdSubmission(page, createEndpoint);
    try {
      await text.press('Enter');
      await save.request;
      await hand.click();
      await expect(hand).toHaveAttribute('aria-pressed', 'true');
    } finally { save.release(); }
    expect((await save.response).ok()).toBe(true);
    await expect(card).toHaveCount(0);
    await expect(threadCard(page)).toHaveCount(0);
    await hand.click();
    await expect(card).toHaveCount(0);
    await page.locator('.comment-pin:not(.pending)').click();
    await expect(threadCard(page).getByText(body, { exact: true })).toBeVisible();
  });
}

test('closing and reopening a drawing during its save consumes the acknowledged draft', async ({ page }) => {
  const card = await openPencilComposer(page);
  await selectCommentDelivery(page, card, 'Сохранить');
  const text = card.getByRole('textbox');
  await text.fill('Already saved drawing');
  const confirm = page.getByTestId('pencil-confirm');
  const submit = card.getByRole('button', { name: 'Сохранить', exact: true });
  await expect(submit).toBeEnabled();
  const save = await holdSubmission(page, createEndpoint);
  try {
    await text.press('Enter');
    await save.request;
    await text.press('Escape');
    await expect(card).toHaveCount(0);
    await confirm.click();
    await expect(text).toHaveValue('Already saved drawing');
    await expect(submit).toBeDisabled();
  } finally { save.release(); }
  expect((await save.response).ok()).toBe(true);
  await expect(card).toHaveCount(0);
  await expect(threadCard(page)).toHaveCount(0);
  await expect(confirm).toBeHidden();
});

test('undoing a stroke drawn during a save cannot restore the acknowledged strokes', async ({ page }) => {
  const card = await openPencilComposer(page);
  await selectCommentDelivery(page, card, 'Сохранить');
  await expect(card.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  const text = card.getByRole('textbox');
  const strokes = page.locator('[data-draft-stroke-id]');
  const first = await strokes.getAttribute('data-draft-stroke-id');
  const save = await holdSubmission(page, createEndpoint);
  let second: string | null;
  try {
    await text.press('Enter');
    await save.request;
    await text.press('Escape');
    await expect(card).toHaveCount(0);
    const { x, y, width, height } = await popupBounds(page.locator('article.artboard.active .artboard-paper'));
    await page.mouse.move(x + width * 0.4, y + height * 0.55);
    await page.mouse.down();
    await page.mouse.move(x + width * 0.55, y + height * 0.55, { steps: 5 });
    await page.mouse.up();
    await expect(strokes).toHaveCount(2);
    second = await strokes.last().getAttribute('data-draft-stroke-id');
    expect(second).not.toBe(first);
  } finally { save.release(); }
  if (!second) throw new Error('Missing stroke drawn during the save');
  expect((await save.response).ok()).toBe(true);
  await expect(strokes).toHaveCount(1);
  await expect(strokes).toHaveAttribute('data-draft-stroke-id', second);
  await page.keyboard.press('Control+z');
  await expect(strokes).toHaveCount(0);
  await expect(page.getByTestId('pencil-confirm')).toBeDisabled();
  await page.keyboard.press('Control+y');
  await expect(strokes).toHaveCount(1);
  await expect(strokes).toHaveAttribute('data-draft-stroke-id', second);
});

test('a text label keeps moving when its drawing save is acknowledged mid-drag', async ({ page }) => {
  await page.getByTestId('pencil-text').click();
  const { x, y, width, height } = await popupBounds(page.locator('article.artboard.active .artboard-paper'));
  const input = page.getByTestId('drawing-text-input');
  for (const [offset, body] of [[0.35, 'Held label'], [0.55, 'Submitted alongside it']] as const) {
    await page.mouse.click(x + width * 0.35, y + height * offset);
    await input.fill(body);
    await input.press('Control+Enter');
  }
  const labels = page.locator('[data-draft-text-id]');
  const held = labels.filter({ hasText: 'Held label' });
  await expect(labels).toHaveCount(2);
  await page.getByTestId('pencil-confirm').click();
  const card = page.getByTestId('drawing-composer');
  await selectCommentDelivery(page, card, 'Сохранить');
  await expect(card.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  const text = card.getByRole('textbox');
  const save = await holdSubmission(page, createEndpoint);
  let originalX: number;
  try {
    await text.press('Enter');
    await save.request;
    await text.press('Escape');
    await expect(card).toHaveCount(0);
    const original = await popupBounds(held);
    originalX = original.x;
    const pointer = { x: original.x + 8, y: original.y + 8 };
    await page.mouse.move(pointer.x, pointer.y);
    await page.mouse.down();
    try {
      await page.mouse.move(pointer.x + 28, pointer.y + 10);
      await expect.poll(async () => (await popupBounds(held)).x).toBeCloseTo(originalX + 28, 0);
      save.release();
      expect((await save.response).ok()).toBe(true);
      // The untouched label leaves the draft only after the acknowledgement is applied.
      await expect(labels).toHaveCount(1);
      await page.mouse.move(pointer.x + 72, pointer.y + 24);
    } finally { await page.mouse.up(); }
  } finally { save.release(); }
  await expect(held).toBeVisible();
  await expect.poll(async () => (await popupBounds(held)).x).toBeCloseTo(originalX + 72, 0);
  await page.keyboard.press('Control+z');
  await expect(labels).toHaveCount(0);
  await page.keyboard.press('Control+y');
  await expect(held).toHaveCount(1);
  await expect.poll(async () => (await popupBounds(held)).x).toBeCloseTo(originalX + 72, 0);
});

test('shows the saved comment in place while waiting for the pool lock', async ({ page, design }) => {
  const card = await openComment(page);
  await selectCommentDelivery(page, card, 'В пул');
  const textbox = card.getByRole('textbox');
  await textbox.fill('Saved before the pool becomes available');
  await expect(card.getByRole('button', { name: 'В пул', exact: true })).toBeEnabled();
  const lock = await page.evaluateHandle(async key => {
    let release = () => {};
    let acquired = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { acquired = resolve; });
    void navigator.locks.request(key, () => { acquired(); return held; });
    await entered;
    return { release };
  }, commentPoolKey(undefined, design.workingCopyId, 'canvas-landing'));
  const thread = threadCard(page);
  const message = thread.locator('.thread-primary-message');
  try {
    await textbox.press('Enter');
    await expect(message.getByText('Saved before the pool becomes available')).toBeVisible();
    await expect(message.getByText('Сохранён', { exact: true })).toBeVisible();
    await expect(message.getByText('В пуле', { exact: true })).toHaveCount(0);
  } finally {
    await lock.evaluate(held => held.release());
    await lock.dispose();
  }
  await expect(message.getByText('В пуле', { exact: true })).toBeVisible();
  await expect(message.getByText('Сохранён', { exact: true })).toHaveCount(0);
});
