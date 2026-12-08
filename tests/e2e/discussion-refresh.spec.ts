import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { APIResponse } from '@playwright/test';
import { z } from 'zod';
import { commentsSchema, createComment, threadSchema } from './comments.js';
import { test, expect, fileChange, type DesignScenario } from './fixture.js';
import { applySchema, contextSchema } from './schemas.js';
import { controlReviewEvents } from './review-events.js';

const endpoint = '**/api/operations/design_list_comments';
const discussionName = 'Обсуждение комментария';
const isCommentsResponse = (response: Pick<APIResponse, 'ok' | 'url'>) =>
  response.ok() && response.url().endsWith('/design_list_comments');

test('revoking an explicit mapping on the same revision removes the pin and marks its target missing', async ({ design, page }) => {
  const thread = await createComment(design);
  const target = {
    ...thread.target, nodeId: 'former-primary-control',
    rect: { x: 48, y: 64, width: 120, height: 40 },
    hints: { relativePoint: { x: 84, y: 80 } },
  };
  const directory = join(design.projectRoot, '.system', 'review');
  const mapPath = join(directory, 'anchor-map.json');
  await writeFile(join(directory, 'threads', thread.id + '.json'), JSON.stringify({ ...thread, target }));
  await writeFile(mapPath, JSON.stringify({ schemaVersion: 1, mappings: [
    { from: target, to: thread.target, author: 'human', reason: 'Explicit fixture mapping' },
  ] }));
  const emit = await controlReviewEvents(page, design.workingCopyId);
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${target.artboardId}&threadId=${thread.id}`);
  await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
  const pin = page.locator(`.comment-pin[data-thread-id="${thread.id}"]`);
  const discussion = page.getByRole('region', { name: discussionName });
  const notice = discussion.getByText('Цель удалена или недоступна. Обсуждение сохранено.');
  await expect(pin).toBeVisible();
  await expect(discussion).toBeVisible();
  await expect(notice).toHaveCount(0);

  await writeFile(mapPath, JSON.stringify({ schemaVersion: 1, mappings: [] }));
  const targeted = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
    response.ok() && response.request().postDataJSON().threadId === thread.id);
  await emit({ action: 'updated', threadId: thread.id });
  const { data } = z.object({ data: commentsSchema }).parse(await (await targeted).json());
  expect(data.contentRevision).toBe(thread.observed.contentRevision);
  expect(data.threads[0]?.thread.threadVersion).toBe(thread.threadVersion);
  expect(data.threads[0]?.anchorStatus.status).toBe('missing');
  await expect(pin).toHaveCount(0);
  await expect(discussion).toBeVisible();
  await expect(notice).toBeVisible();
  await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
});

test('selecting a missing node centers its artboard before the preview is ready', async ({ design, page }) => {
  const artboardId = 'artboard-landing-desktop';
  const threadIds: string[] = [];
  for (const point of [undefined, { x: 84, y: 80 }, { x: 648, y: 360 }]) {
    const thread = await createComment(design, artboardId);
    threadIds.push(thread.id);
    const target = {
      ...thread.target, nodeId: 'former-primary-control',
      rect: point && { x: point.x - 24, y: point.y - 16, width: 120, height: 40 },
      hints: point && { relativePoint: point },
    };
    await writeFile(join(design.projectRoot, '.system', 'review', 'threads', `${thread.id}.json`), JSON.stringify({ ...thread, target }));
  }

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const preview = requestGate();
  await page.route(url => url.origin === design.previewOrigin, async route => {
    if (route.request().resourceType() !== 'document') return route.continue();
    preview.arrive();
    await preview.held;
    await route.abort().catch(() => {});
  });
  try {
    const listed = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
      response.ok() && response.request().postDataJSON().status === 'active');
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`,
      { waitUntil: 'domcontentloaded' });
    const { data } = z.object({ data: commentsSchema }).parse(await (await listed).json());
    expect(data.threads.map(({ anchorStatus }) => anchorStatus.status)).toEqual(['missing', 'missing', 'missing']);
    await preview.arrived;
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();

    const panel = page.getByTestId('discussions-panel');
    const discussion = page.getByRole('region', { name: discussionName });
    const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
    const camera = page.locator('.canvas-space');
    let centered: string | undefined;
    for (const id of threadIds) {
      await panel.locator(`[data-thread-id="${id}"] .discussion-row-body`).click();
      await expect(discussion).toHaveAttribute('data-thread-id', id);
      await expect(discussion.getByText('Цель удалена или недоступна. Обсуждение сохранено.')).toBeVisible();
      await expect(frame.locator('.preview-loading')).toBeVisible();
      if (centered === undefined) {
        centered = await camera.evaluate(element => getComputedStyle(element).transform);
      } else {
        await expect(camera).toHaveCSS('transform', centered);
      }
    }
  } finally {
    preview.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

async function createClosedComment(design: DesignScenario) {
  const thread = await createComment(design);
  return design.client.operation('design_set_comment_status', {
    workingCopyId: design.workingCopyId, threadId: thread.id, status: 'resolved', expectedThreadVersion: thread.threadVersion,
  }, threadSchema);
}

test('a stalled linked discussion releases the canvas at the deadline and reports the timeout', async ({ design, page }) => {
  const thread = await createClosedComment(design);
  await controlReviewEvents(page, design.workingCopyId);
  await page.clock.install();
  const firstRead = requestGate();
  let retrying = false;
  let automaticReads = 0;
  await page.route(endpoint, async route => {
    if (route.request().postDataJSON().threadId && !retrying) {
      automaticReads += 1;
      await firstRead.held;
    }
    await route.continue().catch(() => {});
  });
  try {
    const linked = page.waitForRequest(request => request.url().endsWith('/design_list_comments') && request.postDataJSON().threadId === thread.id);
    const url = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${thread.id}`;
    await page.goto(url);
    const initialRequest = await linked;
    const canvas = page.locator('.workspace');
    await expect(page.locator('.startup-content')).toHaveAttribute('inert', '');
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.clock.fastForward(12_001);
    await expect(page.locator('.startup-content')).not.toHaveAttribute('inert');
    const error = page.getByRole('alert').filter({ hasText: 'Сервис не успел загрузить обсуждение. Повторите попытку.' });
    await expect(error).toBeVisible();
    await expect(canvas).not.toHaveAttribute('data-canvas-opening');
    expect(automaticReads).toBe(1);
    const retried = page.waitForResponse(response => response.ok() &&
      response.url().endsWith('/design_list_comments') && response.request() !== initialRequest &&
      response.request().postDataJSON().threadId === thread.id);
    retrying = true;
    await error.getByRole('button', { name: 'Повторить', exact: true }).click();
    await retried;
    await expect(page.getByRole('region', { name: discussionName })).toHaveAttribute('data-thread-id', thread.id);
    await expect(error).toHaveCount(0);
  } finally {
    firstRead.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const change of ['resolve', 'delete'] as const) {
  test(`a failed revalidation keeps the selected draft until retry confirms ${change}`, async ({ design, page }) => {
    const thread = await createComment(design);
    const emit = await controlReviewEvents(page, design.workingCopyId);
    let fail = false;
    const unavailable = 'Revalidation temporarily unavailable';
    await page.route(endpoint, async route => {
      if (route.request().postDataJSON().threadId === thread.id && fail) {
        await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: unavailable } } });
      } else await route.continue();
    });
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${thread.id}`);
    const discussion = page.getByRole('region', { name: discussionName });
    await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
    const draft = 'Draft stays open when verification fails';
    await reply.fill(draft);
    const mutation = { workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion };
    if (change === 'resolve') await design.client.operation('design_set_comment_status', { ...mutation, status: 'resolved' }, threadSchema);
    else await design.client.operation('design_delete_comment', mutation, z.object({ deleted: z.literal(true) }));

    const failed = page.waitForResponse(response => response.status() === 503 &&
      response.url().endsWith('/design_list_comments') && response.request().postDataJSON().threadId === thread.id);
    fail = true;
    await emit({ action: 'updated' });
    await failed;
    const error = page.getByRole('alert').filter({ hasText: unavailable });
    await expect(error).toBeVisible();
    await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
    await expect(reply).toHaveValue(draft);

    const retried = page.waitForResponse(response => response.status() !== 503 &&
      response.url().endsWith('/design_list_comments') && response.request().postDataJSON().threadId === thread.id);
    fail = false;
    await error.getByRole('button', { name: 'Повторить', exact: true }).click();
    await retried;
    await expect(error).toHaveCount(0);
    if (change === 'resolve') {
      await expect(discussion.locator('.thread-status-toggle')).toHaveClass(/\bresolved\b/);
      await expect(reply).toHaveValue(draft);
    } else {
      await expect(discussion).toHaveCount(0);
      await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBeNull();
    }
  });
}

test('a full review event clears the selected read error and supersedes an in-flight failure', async ({ design, page }) => {
  const thread = await createClosedComment(design);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  await page.clock.install();
  const delayed = requestGate();
  const message = 'Selected discussion temporarily unavailable';
  const error = page.getByRole('alert').filter({ hasText: message });
  let failingReads = 0;
  let revalidating = false;
  await page.route(endpoint, async route => {
    if (!revalidating || route.request().postDataJSON().threadId !== thread.id) return route.continue();
    if (++failingReads === 2) {
      delayed.arrive();
      await delayed.held;
    }
    await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message } } });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${thread.id}`);
    const discussion = page.getByRole('region', { name: discussionName });
    await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    revalidating = true;
    await emit({ action: 'updated' });
    await expect(error).toBeVisible();
    await emit({ action: 'updated' });
    await delayed.arrived;
    await expect(error).toBeVisible();
    const body = 'Reply confirmed by the full review event';
    const replied = await design.client.operation('design_reply_comment', {
      workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body,
    }, threadSchema);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 50));
    await emit({ action: 'replied', threadId: thread.id, thread: replied });
    await expect(discussion.getByText(body, { exact: true })).toBeVisible();
    await expect(error).toHaveCount(0);

    const failed = page.waitForResponse(response => response.status() === 503 &&
      response.url().endsWith('/design_list_comments') && response.request().postDataJSON().threadId === thread.id);
    delayed.release();
    await (await failed).finished();
    // Check the rejected read before the scheduled recount can confirm the selection through the active list.
    await page.clock.runFor(75);
    await expect(error).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Повторить', exact: true })).toHaveCount(0);
    await expect(discussion.getByText(body, { exact: true })).toBeVisible();
  } finally {
    delayed.release();
    await page.clock.resume();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a full review event clears a selected lookup error from an event without a payload', async ({ design, page }) => {
  const thread = await createComment(design);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const message = 'Selected discussion lookup temporarily unavailable';
  await page.route(endpoint, route => route.request().postDataJSON().threadId === thread.id
    ? route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message } } })
    : route.continue());
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${thread.id}`);
  const discussion = page.getByRole('region', { name: discussionName });
  await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
  await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
  await emit({ action: 'updated', threadId: thread.id });
  const error = page.getByRole('alert').filter({ hasText: message });
  await expect(error.getByRole('button', { name: 'Повторить', exact: true })).toBeVisible();

  const body = 'A reply received after the targeted lookup failed';
  const replied = await design.client.operation('design_reply_comment', {
    workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body,
  }, threadSchema);
  expect(replied.status).toBe(thread.status);
  expect(replied.threadVersion).toBe(thread.threadVersion + 1);
  await emit({ action: 'replied', threadId: thread.id, thread: replied });
  await expect(discussion.getByText(body, { exact: true })).toBeVisible();
  await expect(error).toHaveCount(0);
});

test('a linked lookup recounts the archive when the thread reopened after the active snapshot', async ({ design, page }) => {
  const closed = await createClosedComment(design);
  await controlReviewEvents(page, design.workingCopyId);
  const active = requestGate();
  let first = true;
  let initialCount: number | undefined;
  const countResponse = z.object({ data: commentsSchema.extend({ resolvedCount: z.number() }) });
  await page.route(endpoint, async route => {
    if (!first || route.request().postDataJSON().status !== 'active') return route.continue();
    first = false;
    const response = await route.fetch();
    const { data } = countResponse.parse(await response.json());
    initialCount = data.resolvedCount;
    active.arrive();
    await active.held;
    await route.fulfill({ response });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${closed.id}`);
    await active.arrived;
    expect(initialCount).toBe(1);
    const reopened = await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: closed.id, expectedThreadVersion: closed.threadVersion, status: 'open',
    }, threadSchema);
    const linked = page.waitForResponse(response => isCommentsResponse(response) && response.request().postDataJSON().threadId === closed.id);
    const recount = page.waitForResponse(async response => isCommentsResponse(response) && response.request().postDataJSON().status === 'active' &&
      countResponse.parse(await response.json()).data.resolvedCount === 0);
    active.release();
    const { data } = z.object({ data: commentsSchema }).parse(await (await linked).json());
    expect(data.threads[0]).toMatchObject({
      thread: { id: reopened.id, status: 'open', threadVersion: reopened.threadVersion }, anchorStatus: { status: 'exact' },
    });
    await recount;
    await expect(page.getByRole('region', { name: discussionName })).toHaveAttribute('data-thread-id', reopened.id);
    await expect(page.locator(`.comment-pin[data-thread-id="${reopened.id}"]`)).toBeVisible();
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Закрытые \d+$/ })).toHaveCount(0);
  } finally {
    active.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const firstReply of ['linked', 'archive'] as const) {
  test(`a linked reopen survives parallel archive loading when the ${firstReply} reply arrives first`, async ({ design, page }) => {
    const closed = await createClosedComment(design);
    const active = requestGate();
    const lookup = requestGate();
    const lookupResponse = requestGate();
    const archivePage = requestGate();
    let activeReads = 0;
    await controlReviewEvents(page, design.workingCopyId);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    const countResponse = z.object({ data: commentsSchema.extend({ resolvedCount: z.number() }) });
    await page.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.status === 'active' && ++activeReads === 1) {
        const response = await route.fetch();
        expect(countResponse.parse(await response.json()).data.resolvedCount).toBe(1);
        active.arrive();
        await active.held;
        return route.fulfill({ response });
      }
      if (input.threadId === closed.id) {
        lookup.arrive();
        await lookup.held;
        const response = await route.fetch();
        const { data } = z.object({ data: commentsSchema }).parse(await response.json());
        expect(data.threads[0]?.thread).toMatchObject({ status: 'open', threadVersion: closed.threadVersion + 1 });
        lookupResponse.arrive();
        await lookupResponse.held;
        return route.fulfill({ response });
      }
      if (input.status === 'resolved') {
        const response = await route.fetch();
        const { data } = countResponse.parse(await response.json());
        expect(data.resolvedCount).toBe(1);
        expect(data.threads[0]?.thread).toMatchObject({ status: 'resolved', threadVersion: closed.threadVersion });
        archivePage.arrive();
        await archivePage.held;
        return route.fulfill({ response });
      }
      await route.continue();
    });
    try {
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${closed.id}`);
      await active.arrived;
      await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
      await page.clock.fastForward(8_000);
      active.release();
      await lookup.arrived;
      await page.clock.fastForward(4_100);
      await expect(page.locator('.startup-content')).not.toHaveAttribute('inert');
      await page.locator('.comment-list-toggle').click();
      const panel = page.getByTestId('discussions-panel');
      const archive = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
      await archive.click();
      await archivePage.arrived;
      const loadingArchive = panel.locator('.resolved-discussions [aria-busy="true"]');
      await expect(loadingArchive).toBeVisible();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));

      const reopened = await design.client.operation('design_set_comment_status', {
        workingCopyId: design.workingCopyId, threadId: closed.id, expectedThreadVersion: closed.threadVersion, status: 'open',
      }, threadSchema);
      lookup.release();
      await lookupResponse.arrived;
      const discussion = page.getByRole('region', { name: discussionName });
      const status = discussion.locator('.thread-status-toggle');
      const delivered = page.waitForResponse(response => response.ok() &&
        response.url().endsWith('/design_list_comments') && response.request().postDataJSON().status === 'resolved');
      const targeted = page.waitForResponse(response => response.ok() &&
        response.url().endsWith('/design_list_comments') && response.request().postDataJSON().threadId === closed.id);
      if (firstReply === 'archive') {
        archivePage.release();
        expect(await (await delivered).finished()).toBeNull();
        await expect(status).toHaveClass(/\bresolved\b/);
      }
      lookupResponse.release();
      expect(await (await targeted).finished()).toBeNull();
      await expect(discussion).toHaveAttribute('data-thread-id', reopened.id);
      await expect(status).not.toHaveClass(/\bresolved\b/);
      if (firstReply === 'linked') {
        await expect(panel.locator('.resolved-discussions .discussion-row')).toHaveCount(0);
        archivePage.release();
        expect(await (await delivered).finished()).toBeNull();
      }
      await expect(loadingArchive).toHaveCount(0);
      expect(activeReads).toBe(1);
      const recounted = page.waitForResponse(async response => response.ok() &&
        response.url().endsWith('/design_list_comments') && response.request().postDataJSON().status === 'active' &&
        countResponse.parse(await response.json()).data.resolvedCount === 0);
      await page.clock.runFor(250);
      await expect.poll(() => activeReads).toBe(2);
      await page.clock.resume();
      await recounted;
      await expect(archive).toHaveCount(0);
      await expect(panel.locator(`.discussion-row.open[data-thread-id="${reopened.id}"]`)).toBeVisible();
      await expect(discussion).toHaveAttribute('data-thread-id', reopened.id);
    } finally {
      for (const gate of [active, lookup, lookupResponse, archivePage]) gate.release();
      await page.clock.resume();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const firstReply of ['active', 'linked'] as const) {
  test(`a linked resolve survives a stale active continuation when the ${firstReply} reply arrives first`, async ({ design, page }) => {
    const selected = await createComment(design);
    await createComment(design);
    await controlReviewEvents(page, design.workingCopyId);
    const continuation = requestGate();
    const lookup = requestGate();
    const lookupDelivery = requestGate();
    const reply = z.object({ data: commentsSchema.extend({ resolvedCount: z.number().optional() }) });
    let passes = 0;
    await page.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.threadId === selected.id && passes === 1) {
        lookup.arrive();
        await lookup.held;
        const response = await route.fetch();
        expect(reply.parse(await response.json()).data.threads[0]?.thread)
          .toMatchObject({ id: selected.id, status: 'resolved', threadVersion: selected.threadVersion + 1 });
        lookupDelivery.arrive();
        await lookupDelivery.held;
        return route.fulfill({ response });
      }
      if (input.status !== 'active') return route.continue();
      if (!input.cursor) passes++;
      const response = await route.fetch({ postData: { ...input, limit: 1 } });
      if (input.cursor && passes === 1) {
        const { data } = reply.parse(await response.json());
        expect(data.resolvedCount).toBe(0);
        expect(data.threads[0]?.thread).toMatchObject({ id: selected.id, status: 'open', threadVersion: selected.threadVersion });
        continuation.arrive();
        await continuation.held;
      }
      await route.fulfill({ response });
    });
    try {
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
      await Promise.all([continuation.arrived, lookup.arrived]);
      await design.client.operation('design_set_comment_status', {
        workingCopyId: design.workingCopyId, threadId: selected.id, expectedThreadVersion: selected.threadVersion, status: 'resolved',
      }, threadSchema);
      lookup.release();
      await lookupDelivery.arrived;

      const active = page.waitForResponse(response => isCommentsResponse(response) && Boolean(response.request().postDataJSON().cursor));
      const targeted = page.waitForResponse(response => isCommentsResponse(response) && response.request().postDataJSON().threadId === selected.id);
      const discussion = page.getByRole('region', { name: discussionName });
      const status = discussion.locator('.thread-status-toggle');
      if (firstReply === 'active') {
        continuation.release();
        expect(await (await active).finished()).toBeNull();
        await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
        await expect(status).toBeVisible();
        await expect(status).not.toHaveClass(/\bresolved\b/);
      }
      lookupDelivery.release();
      expect(await (await targeted).finished()).toBeNull();
      await expect(status).toHaveClass(/\bresolved\b/);
      continuation.release();
      expect(await (await active).finished()).toBeNull();
      await page.locator('.comment-list-toggle').click();
      const panel = page.getByTestId('discussions-panel');
      await expect(panel.getByRole('button', { name: 'Закрытые 1', exact: true })).toBeVisible();
      await expect(panel.locator(`.discussion-row.open[data-thread-id="${selected.id}"]`)).toHaveCount(0);
      await expect(status).toHaveClass(/\bresolved\b/);
      await expect.poll(() => passes).toBeGreaterThan(1);
    } finally {
      for (const gate of [continuation, lookup, lookupDelivery]) gate.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const { firstReply, hadLiveReply, survives, title } of [
  { firstReply: 'active', hadLiveReply: false, survives: false, title: 'an active page arrives before an empty linked read' },
  { firstReply: 'linked', hadLiveReply: false, survives: false, title: 'an empty linked read arrives before the active page' },
  { firstReply: 'active', hadLiveReply: true, survives: false, title: 'an active page arrives before an empty linked read after a live reply' },
  { firstReply: 'linked', hadLiveReply: true, survives: false, title: 'an empty linked read arrives before the active page after a live reply' },
  { firstReply: 'linked', hadLiveReply: true, survives: true, title: 'verification confirms the live reply after a conflicting empty read' },
] as const) {
  test(`reconciles a linked discussion when ${title}`, async ({ design, page }) => {
    const selected = await createComment(design);
    const directory = join(design.projectRoot, '.system', 'review', 'threads');
    if (hadLiveReply) await writeFile(join(directory, selected.id + '.json'), JSON.stringify({
      ...selected, target: { ...selected.target, rect: { x: 46, y: 50, width: 90, height: 34 } },
    }));
    await Promise.all(Array.from({ length: 200 }, (_, index) => {
      const id = `active-discussion-${index}`;
      const time = new Date(Date.parse(selected.createdAt) + index + 1).toISOString();
      return writeFile(join(directory, id + '.json'), JSON.stringify({ ...selected, id, createdAt: time, updatedAt: time }));
    }));
    const emit = await controlReviewEvents(page, design.workingCopyId);
    const continuation = requestGate();
    const lookup = requestGate();
    const verification = requestGate();
    const payload = z.object({ data: commentsSchema });
    let passes = 0;
    let lookups = 0;
    await page.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.threadId === selected.id) {
        const first = ++lookups === 1;
        if (first) {
          lookup.arrive();
          await lookup.held;
        } else {
          verification.arrive();
          await verification.held;
        }
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        const { data } = payload.parse(await response.json());
        if (survives) {
          expect(data.threads[0]?.thread).toMatchObject({ id: selected.id, status: 'open', threadVersion: selected.threadVersion + 1 });
          if (first) return route.fulfill({ response, json: { ok: true, data: { ...data, threads: [] } } });
        } else expect(data.threads).toEqual([]);
        return route.fulfill({ response });
      }
      if (input.status !== 'active') return route.continue();
      expect(input.limit).toBe(200);
      if (!input.cursor) passes++;
      const response = await route.fetch();
      if (passes === 1) {
        const { data } = payload.parse(await response.json());
        if (input.cursor) {
          expect(data.nextCursor).toBeUndefined();
          expect(data.threads.map(item => item.thread)).toEqual([expect.objectContaining({
            id: selected.id, status: 'open', threadVersion: selected.threadVersion,
          })]);
          continuation.arrive();
          await continuation.held;
        } else {
          expect(data.threads).toHaveLength(200);
          expect(data.nextCursor).toBeDefined();
        }
      }
      await route.fulfill({ response });
    });
    try {
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
      await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
      await Promise.all([continuation.arrived, lookup.arrived]);
      const discussion = page.getByRole('region', { name: discussionName, includeHidden: true });
      const replyBody = 'A reply delivered by SSE before the linked response';
      const mutation = { workingCopyId: design.workingCopyId, threadId: selected.id, expectedThreadVersion: selected.threadVersion };
      if (hadLiveReply) {
        const replied = await design.client.operation('design_reply_comment', { ...mutation, body: replyBody }, threadSchema);
        expect(replied.threadVersion).toBe(selected.threadVersion + 1);
        await emit({ action: 'updated', threadId: replied.id, thread: replied });
        await expect(discussion.getByText(replyBody, { exact: true })).toBeVisible();
        mutation.expectedThreadVersion = replied.threadVersion;
      }
      if (!survives) await design.client.operation('design_delete_comment', mutation, z.object({ deleted: z.literal(true) }));

      const lastPage = page.waitForResponse(response => isCommentsResponse(response) &&
        Boolean(response.request().postDataJSON().cursor));
      const initialLookup = page.waitForResponse(response => isCommentsResponse(response) &&
        response.request().postDataJSON().threadId === selected.id);
      const panel = page.getByTestId('discussions-panel');
      const row = panel.locator(`.discussion-row[data-thread-id="${selected.id}"]`);
      if (firstReply === 'active') {
        continuation.release();
        expect(await (await lastPage).finished()).toBeNull();
        await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
        await page.locator('.comment-list-toggle').click();
        await expect(row).toBeAttached();
      }
      lookup.release();
      expect(await (await initialLookup).finished()).toBeNull();
      if (hadLiveReply) await expect(discussion.getByText(replyBody, { exact: true })).toBeVisible();
      if (firstReply === 'linked') {
        expect(lookups).toBe(1);
        if (!hadLiveReply) await expect(page).not.toHaveURL(/[?&]threadId=/);
      }
      continuation.release();
      expect(await (await lastPage).finished()).toBeNull();
      const needsVerification = firstReply === 'active' || hadLiveReply;
      if (needsVerification) {
        await expect.poll(() => lookups).toBe(2);
        await verification.arrived;
        const retry = page.waitForResponse(response => isCommentsResponse(response) &&
          response.request().postDataJSON().threadId === selected.id);
        verification.release();
        expect(await (await retry).finished()).toBeNull();
      }
      if (firstReply === 'linked') await page.locator('.comment-list-toggle').click();
      await expect(panel.locator('.discussion-row.open')).toHaveCount(survives ? 201 : 200);
      if (survives) {
        await expect(row).toBeAttached();
        await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
        await expect(discussion.getByText(replyBody, { exact: true })).toBeVisible();
        await expect(page).toHaveURL(new RegExp('threadId=' + selected.id));
      } else {
        await expect(row).toHaveCount(0);
        await expect(discussion).toHaveCount(0);
        await expect(page).not.toHaveURL(/[?&]threadId=/);
      }
      expect(lookups).toBe(needsVerification ? 2 : 1);
    } finally {
      for (const gate of [continuation, lookup, verification]) gate.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('a fresh empty linked response removes a deleted archived discussion', async ({ design, page }) => {
  const closed = await createClosedComment(design);
  await controlReviewEvents(page, design.workingCopyId);
  await page.clock.install();
  const active = requestGate();
  const lookup = requestGate();
  const recount = requestGate();
  let passes = 0;
  let lookups = 0;
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (input.status === 'active') {
      if (++passes === 1) {
        const response = await route.fetch();
        active.arrive();
        await active.held;
        return route.fulfill({ response });
      }
      await recount.held;
    }
    if (input.threadId !== closed.id) return route.continue();
    if (++lookups !== 1) await recount.held;
    lookup.arrive();
    await lookup.held;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    expect(z.object({ data: commentsSchema }).parse(await response.json()).data.threads).toEqual([]);
    await route.fulfill({ response });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${closed.id}`);
    await active.arrived;
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.clock.fastForward(8_000);
    active.release();
    await lookup.arrived;
    await page.clock.fastForward(4_100);
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
    const row = panel.locator(`.discussion-row.resolved[data-thread-id="${closed.id}"]`);
    const discussion = page.getByRole('region', { name: discussionName });
    await archive.click();
    await expect(row).toBeVisible();
    await expect(discussion).toHaveAttribute('data-thread-id', closed.id);
    expect(passes).toBe(1);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));

    await design.client.operation('design_delete_comment', {
      workingCopyId: design.workingCopyId, threadId: closed.id, expectedThreadVersion: closed.threadVersion,
    }, z.object({ deleted: z.literal(true) }));
    const targeted = page.waitForResponse(response => response.status() === 200 && isCommentsResponse(response) &&
      response.request().postDataJSON().threadId === closed.id);
    lookup.release();
    expect(await (await targeted).finished()).toBeNull();
    await expect(discussion).toHaveCount(0);
    await expect(row).toHaveCount(0);
    await expect(archive).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]threadId=/);
    expect(lookups).toBe(1);
    await page.clock.runFor(250);
    await expect.poll(() => passes).toBeGreaterThan(1);
  } finally {
    for (const gate of [active, lookup, recount]) gate.release();
    await page.clock.resume();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a reply recounts the archive after the selected discussion missed a close event', async ({ design, page }) => {
  const thread = await createComment(design);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const message = 'Current status temporarily unavailable';
  let failing = false;
  await page.route(endpoint, route => failing && route.request().postDataJSON().threadId === thread.id
    ? route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message } } })
    : route.continue());
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${thread.id}`);
  const discussion = page.getByRole('region', { name: discussionName });
  await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
  await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
  await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
  const mutation = { workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion };
  const resolved = await design.client.operation('design_set_comment_status', { ...mutation, status: 'resolved' }, threadSchema);
  failing = true;
  await emit({ action: 'updated' });
  const archive = page.getByRole('button', { name: 'Закрытые 1', exact: true });
  await expect(archive).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
  await expect(discussion.locator('.thread-status-toggle')).not.toHaveClass(/\bresolved\b/);

  const body = 'Reply reopens the only archived discussion';
  const replied = await design.client.operation('design_reply_comment', {
    ...mutation, expectedThreadVersion: resolved.threadVersion, body,
  }, threadSchema);
  const recount = page.waitForResponse(response => response.ok() &&
    response.url().endsWith('/design_list_comments') && response.request().postDataJSON().status === 'active');
  await emit({ action: 'replied', threadId: thread.id, thread: replied });
  await expect(discussion.getByText(body, { exact: true })).toBeVisible();
  const { data } = z.object({ data: commentsSchema }).parse(await (await recount).json());
  expect(data.resolvedCount).toBe(0);
  expect(data.threads.find(item => item.thread.id === thread.id)?.thread.threadVersion).toBe(replied.threadVersion);
  await expect(page.getByRole('button', { name: /^Закрытые \d+$/ })).toHaveCount(0);
});

test('retry verifies a failed deep link after its only archived discussion was deleted', async ({ design, page }) => {
  const thread = await createClosedComment(design);
  await controlReviewEvents(page, design.workingCopyId);
  const message = 'Linked discussion temporarily unavailable';
  let retrying = false;
  await page.route(endpoint, route => !retrying && route.request().postDataJSON().threadId === thread.id
    ? route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message } } })
    : route.continue());
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${thread.id}`);
  const error = page.getByRole('alert').filter({ hasText: message });
  await expect(error).toBeVisible();
  await design.client.operation('design_delete_comment', {
    workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion,
  }, z.object({ deleted: z.literal(true) }));
  const retried = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
    response.request().postDataJSON().threadId === thread.id && response.status() !== 503);
  retrying = true;
  await error.getByRole('button', { name: 'Повторить', exact: true }).click();
  const response = await retried;
  if (response.ok()) {
    const { data } = z.object({ data: commentsSchema }).parse(await response.json());
    expect(data.threads).toEqual([]);
  } else {
    expect(response.status()).toBe(404);
  }
  await expect(error).toHaveCount(0);
  await expect(page.getByRole('region', { name: discussionName })).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBeNull();
});

for (const delayCatalog of [false, true]) test(
  `a closed discussion link releases the canvas on one deadline${delayCatalog ? ' including the project list' : ''}`,
  async ({ design, page }) => {
  const closed = await createClosedComment(design);
  await createComment(design);
  const catalog = requestGate();
  const active = requestGate();
  const targeted = requestGate();
  const requests: string[] = [];
  await controlReviewEvents(page, design.workingCopyId);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  if (delayCatalog) {
    await page.route('**/api/operations/design_list_projects', async route => {
      catalog.arrive();
      await catalog.held;
      await route.continue().catch(() => {});
    });
  }
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (input.status === 'active') {
      requests.push('active');
      active.arrive();
      await active.held;
    } else if (input.threadId === closed.id) {
      requests.push('linked');
      targeted.arrive();
      await targeted.held;
    } else if (input.status === 'resolved') {
      requests.push('resolved');
    }
    await route.continue().catch(() => {});
  });
  try {
    const url = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${closed.id}`;
    await page.goto(url);
    const startup = page.locator('.startup-content');
    await expect(startup).toHaveAttribute('inert', '');
    if (delayCatalog) {
      await catalog.arrived;
      await page.clock.fastForward(5_000);
      expect(requests).toEqual([]);
      catalog.release();
    }
    await active.arrived;
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
    await page.clock.fastForward(delayCatalog ? 4_000 : 8_000);
    expect(requests).toEqual(['active']);
    active.release();
    await targeted.arrived;
    await expect(startup).toHaveAttribute('inert', '');
    await page.clock.fastForward(delayCatalog ? 3_000 : 5_100);

    const discussion = page.getByRole('region', { name: discussionName });
    await expect(startup).not.toHaveAttribute('inert');
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    await expect(discussion).toHaveCount(0);
    expect(requests).toEqual(['active', 'linked']);
    targeted.release();
    await page.clock.resume();
    await expect(discussion).toBeVisible();
    await expect(discussion).toHaveAttribute('data-thread-id', closed.id);
    await expect(page.getByRole('button', { name: 'Повторить', exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const archive = page.getByRole('button', { name: 'Закрытые 1', exact: true });
    if (await archive.getAttribute('aria-expanded') === 'false') await archive.click();
    await expect.poll(() => requests).toEqual(['active', 'linked', 'resolved']);
    await expect(page.getByTestId('discussions-panel').locator(`[data-thread-id="${closed.id}"]`)).toBeVisible();
  } finally {
    catalog.release();
    active.release();
    targeted.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('parallel archive load-more clicks accept a cursor once and refresh the same number of closed pages', async ({ design, page }) => {
  const thread = await createComment(design);
  const { workingCopyId, contentRevision } = design;
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const accepted: (string | null)[] = [];
  let refreshed = false;
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (input.status !== 'resolved') return route.continue();
    const cursor = input.cursor ?? null;
    accepted.push(cursor);
    if (cursor === 'fixture-page-2' && !refreshed) await held;
    const response = await route.fetch({ postData: JSON.stringify({ workingCopyId, threadId: thread.id, waitForOriginals: false }) });
    const data = z.object({ ok: z.literal(true), data: commentsSchema }).parse(await response.json()).data;
    const entry = data.threads[0];
    if (!entry) throw new Error('Missing saved discussion in the fixture');
    const group = cursor ?? 'fixture-page-1';
    const rows = Array.from({ length: 50 }, (_, index) => index === 49 ? 'b' : String(index)).map(suffix => ({ ...entry, thread: { ...entry.thread,
      id: group + '-' + suffix, status: 'resolved' as const,
      messages: entry.thread.messages.map(message => ({ ...message, body: group + '-' + suffix })),
    } }));
    await route.fulfill({ json: { ok: true, data: {
      ...data, threads: rows, resolvedCount: 150, nextCursor: cursor === null ? 'fixture-page-2' : cursor === 'fixture-page-2' ? 'fixture-page-3' : undefined,
    } } });
  });
  // The active listing advertises the count without returning archived rows.
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (input.threadId || input.status !== 'active') return route.fallback();
    const response = await route.fetch();
    const data = z.object({ ok: z.literal(true), data: commentsSchema }).parse(await response.json()).data;
    await route.fulfill({ response, json: { ok: true, data: { ...data, resolvedCount: 150 } } });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=artboard-landing-desktop`);
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    await page.getByRole('button', { name: 'Закрытые 150', exact: true }).click();
    const more = page.getByRole('button', { name: 'Показать ещё', exact: true });
    await more.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await expect.poll(() => accepted.includes('fixture-page-2')).toBe(true);
    release();
    await expect(page.getByText('fixture-page-2-b', { exact: true })).toBeVisible();
    expect(accepted).toEqual([null, 'fixture-page-2']);

    refreshed = true;
    const change = await fileChange(design.projectRoot, 'src/layout.css', source => source + '\n/* Force a paged review refresh. */\n');
    const secondPage = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
      response.request().postDataJSON().status === 'resolved' && response.request().postDataJSON().cursor === 'fixture-page-2');
    await design.client.operation('design_apply_changes', {
      workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(), changeScope: { kind: 'project' }, changes: [change],
    }, applySchema);
    await secondPage;
    await expect(page.getByText('fixture-page-2-b', { exact: true })).toBeVisible();
    expect(accepted).toEqual([null, 'fixture-page-2', null, 'fixture-page-2']);
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('switching projects cancels the in-flight refresh of the linked discussion in the same document', async ({ design, page }) => {
  const thread = await createClosedComment(design);
  await design.client.operation('design_create_project', {
    operationId: randomUUID(), name: 'Another discussion project', template: 'empty',
  }, contextSchema);
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  let refreshing = false;
  await page.route(endpoint, async route => {
    if (refreshing && route.request().postDataJSON().threadId === thread.id) await hold;
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${thread.id}`);
    await expect(page.getByRole('region', { name: discussionName })).toBeVisible();
    const projects = page.getByRole('button', { name: 'Все проекты', exact: true });
    await expect(projects).toBeVisible();
    await page.evaluate(() => { document.documentElement.dataset.sameDocument = 'true'; });
    const linked = page.waitForRequest(request => request.url().endsWith('/design_list_comments') && request.postDataJSON().threadId === thread.id);
    refreshing = true;
    const change = await fileChange(design.projectRoot, 'src/layout.css', source => source + '\n/* Refresh before switching projects. */\n');
    await design.client.operation('design_apply_changes', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
      changeScope: { kind: 'project' }, changes: [change],
    }, applySchema);
    const request = await linked;
    const canceled = page.waitForEvent('requestfailed', { predicate: failed => failed === request, timeout: 8_000 });
    await projects.click();
    expect((await canceled).failure()?.errorText).toBe('net::ERR_ABORTED');
    await page.getByRole('button', { name: 'Список холстов проекта: Another discussion project', exact: true }).click();
    await page.getByRole('button', { name: 'Открыть холст «Canvas 1»', exact: true }).click();
    await expect(page.locator('.project-switch')).toContainText('Another discussion project');
    await expect(page.locator('html')).toHaveAttribute('data-same-document', 'true');
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('refresh verifies the selected discussion while its next active page is held', async ({ design, page }) => {
  const thread = await createComment(design);
  const { workingCopyId, contentRevision } = design;
  let refreshed = false;
  let rereads = 0;
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (input.threadId) {
      if (refreshed && input.threadId === thread.id) rereads++;
      await route.continue();
      return;
    }
    if (!refreshed) return route.continue();
    if (input.cursor) await held;
    const response = await route.fetch({ postData: { ...input, cursor: undefined } });
    const data = z.object({ ok: z.literal(true), data: commentsSchema }).parse(await response.json()).data;
    const entry = data.threads.find(item => item.thread.id === thread.id);
    if (!entry) throw new Error('Missing saved discussion in the fixture');
    const rows = input.cursor ? [entry] : [{ ...entry, thread: { ...entry.thread, id: 'newer-thread' } }];
    await route.fulfill({ json: { ok: true, data: {
      ...data, threads: rows, nextCursor: input.cursor ? undefined : 'fixture-page-2',
    } } });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=artboard-landing-desktop&threadId=${thread.id}`);
    const discussion = page.getByRole('region', { name: discussionName });
    await expect(discussion).toBeVisible();
    const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
    await reply.fill('Draft while the second active page loads');
    const secondPage = page.waitForRequest(request => request.url().endsWith('/design_list_comments') &&
      request.postDataJSON().cursor === 'fixture-page-2');
    refreshed = true;
    const change = await fileChange(design.projectRoot, 'src/layout.css', source => source + '\n/* Refresh the discussion list. */\n');
    await design.client.operation('design_apply_changes', {
      workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(), changeScope: { kind: 'project' }, changes: [change],
    }, applySchema);
    await secondPage;
    await expect.poll(() => rereads).toBe(1);
    await expect(reply).toHaveValue('Draft while the second active page loads');
    release();
    await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

function requestGate() {
  let arrive = () => {};
  let release = () => {};
  const arrived = new Promise<void>(resolve => { arrive = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { arrive, arrived, held, release };
}

for (const change of ['resolve', 'delete'] as const) {
  test(`the selected thread is verified after active pages finish during a concurrent ${change}`, async ({ design, page }) => {
    const selected = await createComment(design);
    await createComment(design);
    const emit = await controlReviewEvents(page, design.workingCopyId);
    const continuation = requestGate();
    const firstLookup = requestGate();
    const firstDelivery = requestGate();
    const secondLookup = requestGate();
    let refreshing = false;
    let reads = 0;
    let firstStatus: string | undefined;
    await page.route(endpoint, async route => {
      const input = z.object({ status: z.string().optional(), cursor: z.string().optional(), threadId: z.string().optional() })
        .passthrough().parse(route.request().postDataJSON());
      if (!refreshing) return route.continue();
      if (input.threadId === selected.id) {
        if (++reads === 1) {
          firstLookup.arrive();
          await firstLookup.held;
          const response = await route.fetch();
          firstStatus = z.object({ data: commentsSchema }).parse(await response.json()).data.threads[0]?.thread.status;
          firstDelivery.arrive();
          await firstDelivery.held;
          await route.fulfill({ response }).catch(() => {});
        } else {
          secondLookup.arrive();
          await secondLookup.held;
          const response = await route.fetch();
          const { data } = z.object({ data: commentsSchema }).parse(await response.json());
          if (data.threads.length) await route.fulfill({ response });
          else await route.fulfill({ status: 404, json: { ok: false, error: { code: 'not_found', message: 'Discussion deleted' } } });
        }
        return;
      }
      if (input.status !== 'active') return route.continue();
      if (input.cursor) {
        continuation.arrive();
        await continuation.held;
      }
      const response = await route.fetch({ postData: { ...input, limit: 1 } });
      await route.fulfill({ response });
    });
    try {
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
      const discussion = page.getByRole('region', { name: discussionName });
      await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
      await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
      const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
      await reply.fill('Draft retained through the last active page');

      refreshing = true;
      await emit({ action: 'updated' });
      await Promise.all([continuation.arrived, firstLookup.arrived]);
      const mutation = { workingCopyId: design.workingCopyId, threadId: selected.id, expectedThreadVersion: selected.threadVersion };
      if (change === 'resolve') await design.client.operation('design_set_comment_status', { ...mutation, status: 'resolved' }, threadSchema);
      firstLookup.release();
      await firstDelivery.arrived;
      expect(firstStatus).toBe(change === 'resolve' ? 'resolved' : 'open');
      if (change === 'delete') await design.client.operation('design_delete_comment', mutation, z.object({ deleted: z.literal(true) }));
      continuation.release();
      await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
      await secondLookup.arrived;
      await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
      await expect(reply).toHaveValue('Draft retained through the last active page');
      secondLookup.release();
      if (change === 'resolve') {
        await expect(discussion.locator('.thread-status-toggle')).toHaveClass(/\bresolved\b/);
        await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(selected.id);
      } else {
        await expect(discussion).toHaveCount(0);
        await expect(page.locator(`.comment-pin[data-thread-id="${selected.id}"]`)).toHaveCount(0);
        expect(new URL(page.url()).searchParams.has('threadId')).toBe(false);
      }
      firstDelivery.release();
      await page.unrouteAll({ behavior: 'wait' });
      if (change === 'delete') await expect(discussion).toHaveCount(0);
    } finally {
      for (const gate of [continuation, firstLookup, firstDelivery, secondLookup]) gate.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('active exhaustion rechecks the selected discussion from the first page', async ({ design, page }) => {
  await createComment(design);
  const selected = await createComment(design);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const continuation = requestGate();
  let refreshing = false;
  let firstPageThread: string | undefined;
  let targetedReads = 0;
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (!refreshing) return route.continue();
    if (input.threadId === selected.id) targetedReads++;
    if (input.status !== 'active') return route.continue();
    if (input.cursor) {
      continuation.arrive();
      await continuation.held;
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    if (!input.cursor) firstPageThread = z.object({ data: commentsSchema }).parse(await response.json()).data.threads[0]?.thread.id;
    await route.fulfill({ response });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
    const discussion = page.getByRole('region', { name: discussionName });
    const status = discussion.locator('.thread-status-toggle');
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const panel = page.getByTestId('discussions-panel');

    refreshing = true;
    await emit({ action: 'updated' });
    await continuation.arrived;
    expect(firstPageThread).toBe(selected.id);
    await expect(status).not.toHaveClass(/\bresolved\b/);
    expect(targetedReads).toBe(0);
    await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: selected.id, expectedThreadVersion: selected.threadVersion, status: 'resolved',
    }, threadSchema);
    continuation.release();

    await expect(panel.getByRole('button', { name: 'Закрытые 1', exact: true })).toBeVisible();
    await expect(status).toHaveClass(/\bresolved\b/);
    await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
    expect(targetedReads).toBeGreaterThanOrEqual(1);
  } finally {
    continuation.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a source revision retains the selected reply field until its new anchor arrives', async ({ design, page }) => {
  const selected = await createComment(design, undefined, 'hero-primary-control');
  const newest = await createComment(design, undefined, 'hero-secondary-control');
  const continuation = requestGate();
  const lookup = requestGate();
  let refreshing = false;
  let firstPageThread: string | undefined;
  let checkedAnchor: { status: string; renderId?: string; revision: string } | undefined;
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (!refreshing) return route.continue();
    if (input.threadId === selected.id) {
      lookup.arrive();
      await lookup.held;
      const response = await route.fetch();
      const { data } = z.object({ data: commentsSchema }).parse(await response.json());
      const item = data.threads.find(({ thread }) => thread.id === selected.id);
      if (item) checkedAnchor = { ...z.object({ status: z.string(), renderId: z.string().optional() }).parse(item.anchorStatus),
        revision: data.contentRevision };
      await route.fulfill({ response }).catch(() => {});
      return;
    }
    if (input.status !== 'active') return route.continue();
    if (input.cursor) {
      continuation.arrive();
      await continuation.held;
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    if (!input.cursor) firstPageThread = z.object({ data: commentsSchema }).parse(await response.json()).data.threads[0]?.thread.id;
    await route.fulfill({ response });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
    const discussion = page.getByRole('region', { name: discussionName });
    const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
    const pin = page.locator(`.comment-pin[data-thread-id="${selected.id}"]`);
    const host = page.frameLocator('article[data-artboard-id="artboard-landing-desktop"] [data-preview-layer="current"] iframe')
      .locator('[data-design-id="hero-primary"]');
    async function pinOffset() {
      const [pinBox, hostBox] = await Promise.all([pin.boundingBox(), host.boundingBox()]);
      return pinBox && hostBox ? pinBox.x + pinBox.width / 2 - hostBox.x : undefined;
    }
    await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
    await expect(pin).toBeVisible();
    await expect(host).toBeVisible();
    const before = await pinOffset();
    if (before === undefined) throw new Error('The original pin and its preview target must be measurable');
    const body = 'Keep the same reply field while the preview changes';
    await reply.fill(body);
    await reply.evaluate(node => node.setAttribute('data-draft-field-probe', 'retained'));

    refreshing = true;
    const change = await fileChange(design.projectRoot, 'src/layout.css', source => source +
      '\n[data-design-id="hero-primary"] { position: relative; left: 120px; }\n');
    const changed = await design.client.operation('design_apply_changes', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
      changeScope: { kind: 'project' }, changes: [change],
    }, applySchema);
    await Promise.all([continuation.arrived, lookup.arrived]);
    expect(firstPageThread).toBe(newest.id);
    await expect(reply).toHaveValue(body);
    await expect(reply).toHaveAttribute('data-draft-field-probe', 'retained');
    await expect(host).toHaveCSS('left', '120px');
    lookup.release();
    await expect.poll(() => checkedAnchor).toMatchObject({ status: 'exact', revision: changed.contentRevision });
    expect(checkedAnchor?.renderId).toBeTruthy();
    expect(checkedAnchor?.renderId).not.toBe(selected.observed.renderId);
    await expect.poll(async () => Math.abs((await pinOffset() ?? Infinity) - before)).toBeLessThan(4);
    continuation.release();
    await expect(reply).toHaveValue(body);
    await expect(reply).toHaveAttribute('data-draft-field-probe', 'retained');
  } finally {
    continuation.release();
    lookup.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const opensBy of ['first page', 'early lookup'] as const) {
  test(`an initial link rechecks a deleted discussion opened by ${opensBy}`, async ({ design, page }) => {
    const earlier = await createComment(design);
    const newest = await createComment(design);
    const selected = opensBy === 'early lookup' ? earlier : newest;
    await controlReviewEvents(page, design.workingCopyId);
    const continuation = requestGate();
    let targetedReads = 0;
    await page.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.threadId === selected.id) targetedReads++;
      if (input.status !== 'active') return route.continue();
      if (input.cursor) {
        continuation.arrive();
        await continuation.held;
      }
      const response = await route.fetch({ postData: { ...input, limit: 1 } });
      await route.fulfill({ response });
    });
    try {
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
      const discussion = page.getByRole('region', { name: discussionName });
      await continuation.arrived;
      await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
      const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
      await reply.fill('Unsent reply before the last active page');
      const earlyReads = opensBy === 'early lookup' ? 1 : 0;
      expect(targetedReads).toBe(earlyReads);
      await design.client.operation('design_delete_comment', {
        workingCopyId: design.workingCopyId, threadId: selected.id, expectedThreadVersion: selected.threadVersion,
      }, z.object({ deleted: z.literal(true) }));
      continuation.release();
      await expect(discussion).toHaveCount(0);
      expect(targetedReads).toBe(earlyReads + 1);
      await expect(page.locator(`.comment-pin[data-thread-id="${selected.id}"]`)).toHaveCount(0);
      await expect(page).not.toHaveURL(/[?&]threadId=/);
    } finally {
      continuation.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('a later active page clears the error from an early deep-link lookup', async ({ design, page }) => {
  const selected = await createComment(design);
  await createComment(design);
  const second = requestGate();
  let targetedReads = 0;
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (input.threadId === selected.id) {
      targetedReads++;
      return route.abort('failed');
    }
    if (input.status !== 'active') return route.continue();
    if (input.cursor) {
      second.arrive();
      await second.held;
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    const { data } = z.object({ data: commentsSchema }).parse(await response.json());
    expect(data.threads.some(item => item.thread.id === selected.id)).toBe(Boolean(input.cursor));
    await route.fulfill({ response });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
    await second.arrived;
    const discussion = page.getByRole('region', { name: discussionName });
    const retry = page.getByRole('button', { name: 'Повторить', exact: true });
    const error = page.getByRole('alert').filter({ has: retry });
    await expect(error).toBeVisible();
    await expect(discussion).toHaveCount(0);
    second.release();
    await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
    await expect(error).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    expect(targetedReads).toBe(1);
  } finally {
    second.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a superseded deep-link error cannot cover the discussion confirmed by a review refresh', async ({ design, page }) => {
  const selected = await createComment(design);
  await createComment(design);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const originalContinuation = requestGate();
  const originalLookup = requestGate();
  let activePass = 0;
  let targetedReads = 0;
  await page.route(endpoint, async route => {
    const input = route.request().postDataJSON();
    if (input.threadId === selected.id && ++targetedReads === 1) {
      originalLookup.arrive();
      await originalLookup.held;
      await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Older linked read failed' } } })
        .catch(() => {});
      return;
    }
    if (input.status !== 'active') return route.continue();
    if (!input.cursor) activePass++;
    if (input.cursor && activePass === 1) {
      originalContinuation.arrive();
      await originalContinuation.held;
      await route.continue().catch(() => {});
      return;
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    await route.fulfill({ response });
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await Promise.all([originalContinuation.arrived, originalLookup.arrived]);
    const discussion = page.getByRole('region', { name: discussionName, includeHidden: true });
    const retry = page.getByRole('button', { name: 'Повторить', exact: true });
    await emit({ action: 'updated' });
    await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
    expect(activePass).toBe(2);

    await expect(page.locator('.startup-content')).not.toHaveAttribute('inert');
    originalLookup.release();
    originalContinuation.release();
    await page.unrouteAll({ behavior: 'wait' });
    await expect(discussion).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByText('Older linked read failed')).toHaveCount(0);
    expect(targetedReads).toBe(1);
  } finally {
    originalContinuation.release();
    originalLookup.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const mutation of ['delete', 'resolve', 'resolve and retry a failed final read'] as const) {
  test(`a pending deep-link lookup is superseded at active exhaustion after ${mutation}`, async ({ design, page }) => {
    const selected = await createComment(design);
    await createComment(design);
    await controlReviewEvents(page, design.workingCopyId);
    const continuation = requestGate();
    const early = requestGate();
    const retry = mutation === 'resolve and retry a failed final read';
    let targetedReads = 0;
    await page.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.threadId === selected.id && ++targetedReads === 1) {
        const stale = await route.fetch();
        const { data } = z.object({ data: commentsSchema }).parse(await stale.json());
        expect(data.threads[0]?.thread.status).toBe('open');
        early.arrive();
        await early.held;
        await route.fulfill({ response: stale }).catch(() => {});
        return;
      }
      if (input.threadId === selected.id && retry && targetedReads === 2) return route.abort('failed');
      if (input.status !== 'active') return route.continue();
      if (input.cursor) {
        continuation.arrive();
        await continuation.held;
      }
      const response = await route.fetch({ postData: { ...input, limit: 1 } });
      if (input.cursor) {
        const { data } = z.object({ data: commentsSchema }).parse(await response.json());
        expect(data.threads).toHaveLength(0);
        expect(data.nextCursor).toBeUndefined();
      }
      await route.fulfill({ response });
    });
    try {
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
      const discussion = page.getByRole('region', { name: discussionName });
      await Promise.all([early.arrived, continuation.arrived]);
      const input = { workingCopyId: design.workingCopyId, threadId: selected.id, expectedThreadVersion: selected.threadVersion };
      if (mutation === 'delete') {
        await design.client.operation('design_delete_comment', input, z.object({ deleted: z.literal(true) }));
      } else {
        await design.client.operation('design_set_comment_status', { ...input, status: 'resolved' }, threadSchema);
      }
      continuation.release();
      await expect.poll(() => targetedReads).toBe(2);
      if (retry) {
        const alert = page.getByRole('alert').filter({ has: page.getByRole('button', { name: 'Повторить', exact: true }) });
        const retryButton = alert.getByRole('button', { name: 'Повторить', exact: true });
        await expect(retryButton).toBeVisible();
        await expect(discussion).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp('threadId=' + selected.id));
        await retryButton.click();
        await expect.poll(() => targetedReads).toBe(3);
        await expect(alert).toBeHidden();
      }
      if (mutation === 'delete') {
        await expect(page).not.toHaveURL(/[?&]threadId=/);
        await expect(discussion).toHaveCount(0);
      } else {
        await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
        await expect(discussion.locator('.thread-status-toggle')).toHaveClass(/\bresolved\b/);
        await expect(page).toHaveURL(new RegExp('threadId=' + selected.id));
      }
      await expect(page.locator('.startup-content')).not.toHaveAttribute('inert');
      early.release();
      await page.unrouteAll({ behavior: 'wait' });
      if (mutation === 'delete') {
        await expect(page.locator(`.comment-pin[data-thread-id="${selected.id}"]`)).toHaveCount(0);
      } else {
        await expect(discussion.locator('.thread-status-toggle')).toHaveClass(/\bresolved\b/);
      }
    } finally {
      early.release();
      continuation.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

async function reviseCommentTarget(design: DesignScenario, mode: 'move' | 'remove',
  emit?: Awaited<ReturnType<typeof controlReviewEvents>>) {
  const change = mode === 'move'
    ? await fileChange(design.projectRoot, 'src/layout.css', source => source +
      '\n[data-design-id="hero-primary"] { position: relative; left: 120px; }\n')
    : await fileChange(design.projectRoot, 'src/landing.html', source =>
      source.replace(/<design-button data-design-id="hero-primary"[^>]*>.*?<\/design-button>/, ''));
  const changed = await design.client.operation('design_apply_changes', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
    changeScope: { kind: 'project' }, changes: [change],
  }, applySchema);
  await emit?.({ type: 'project-changed', contentRevision: changed.contentRevision,
    verifiedPreviousRevision: design.contentRevision, changedPaths: [change.path] });
  return changed.contentRevision;
}

test('a new preview hides the previous missing-target warning while its discussion read is pending', async ({ design, page }) => {
  const thread = await createComment(design);
  const original = await readFile(join(design.projectRoot, 'src/landing.html'), 'utf8');
  const removed = await reviseCommentTarget(design, 'remove');
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const read = requestGate();
  let holdRead = false;
  await page.route(endpoint, async route => {
    if (holdRead) {
      read.arrive();
      await read.held;
    }
    await route.continue().catch(() => {});
  });
  try {
    const query = new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: thread.target.artboardId, threadId: thread.id });
    await page.goto(`${design.controlOrigin}/?${query}`);
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    const discussion = page.getByRole('region', { name: discussionName });
    const notice = discussion.getByText('Цель удалена или недоступна. Обсуждение сохранено.');
    const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
    const body = 'Keep this response when the target comes back';
    await expect(notice).toBeVisible();
    await reply.fill(body);
    await reply.evaluate(node => node.setAttribute('data-draft-field-probe', 'retained'));

    holdRead = true;
    const change = await fileChange(design.projectRoot, 'src/landing.html', () => original + '\n<!-- Restore the comment target -->\n');
    const restored = await design.client.operation('design_apply_changes', {
      workingCopyId: design.workingCopyId, expectedRevision: removed, operationId: randomUUID(),
      changeScope: { kind: 'project' }, changes: [change],
    }, applySchema);
    await emit({ type: 'project-changed', contentRevision: restored.contentRevision,
      verifiedPreviousRevision: removed, changedPaths: [change.path] });
    await read.arrived;
    const preview = page.locator(`article.active[data-artboard-id="${thread.target.artboardId}"] [data-preview-layer="current"] iframe`);
    await expect(preview.contentFrame().getByRole('button', { name: 'Start your workspace' })).toBeVisible();
    await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
    await expect(notice).toHaveCount(0);
    await expect(reply).toHaveValue(body);
    await expect(reply).toHaveAttribute('data-draft-field-probe', 'retained');

    const listed = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
      response.request().postDataJSON().status === 'active');
    read.release();
    const { data } = z.object({ data: commentsSchema }).parse(await (await listed).json());
    expect(data.contentRevision).toBe(restored.contentRevision);
    expect(data.threads.find(item => item.thread.id === thread.id)?.anchorStatus.status).toBe('exact');
    await expect(notice).toHaveCount(0);
    await expect(reply).toHaveValue(body);
  } finally {
    read.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a targeted update for another discussion preserves the selected reply field on a new revision', async ({ design, page }) => {
  const selected = await createComment(design, undefined, 'hero-primary-control');
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const active = requestGate();
  let refreshing = false;
  await page.route(endpoint, async route => {
    if (refreshing && route.request().postDataJSON().status === 'active') {
      active.arrive();
      await active.held;
    }
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
    const discussion = page.getByRole('region', { name: discussionName });
    const reply = discussion.getByRole('textbox', { name: 'Ответ в обсуждении' });
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    const body = 'Keep the reply while another discussion arrives';
    await reply.fill(body);
    await reply.evaluate(node => node.setAttribute('data-draft-field-probe', 'retained'));
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const other = await createComment(design, undefined, 'hero-secondary-control');

    refreshing = true;
    const revision = await reviseCommentTarget(design, 'move', emit);
    await active.arrived;
    const targeted = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
      response.request().postDataJSON().threadId === other.id);
    await emit({ action: 'created', threadId: other.id });
    const { data } = z.object({ data: commentsSchema }).parse(await (await targeted).json());
    expect(data.contentRevision).toBe(revision);
    await expect(page.getByTestId('discussions-panel').locator(`.discussion-row[data-thread-id="${other.id}"]`)).toBeVisible();
    await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
    await expect(reply).toHaveValue(body);
    await expect(reply).toHaveAttribute('data-draft-field-probe', 'retained');

    const listed = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
      response.request().postDataJSON().status === 'active');
    active.release();
    const { data: listedData } = z.object({ data: commentsSchema }).parse(await (await listed).json());
    expect(listedData.threads.find(({ thread }) => thread.id === selected.id)?.anchorStatus.status).toBe('exact');
    await expect(reply).toHaveAttribute('data-draft-field-probe', 'retained');
  } finally {
    active.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const arrival of ['first', 'second'] as const) {
  test(`an inline reply on an unselected discussion survives the older ${arrival} active page of the new revision`, async ({ design, page }) => {
    const thread = await createComment(design, undefined, 'hero-primary-control');
    const witness = await createComment(design, undefined, 'hero-secondary-control');
    const active = requestGate();
    const second = requestGate();
    let capturedSecond: APIResponse | undefined;
    let revising = false;
    let captured: { revision: string; version: number | undefined } | undefined;
    await page.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (input.status !== 'active') return route.continue();
      if (input.cursor && arrival === 'second') {
        if (!capturedSecond) throw new Error('The continuation must be captured before the reply');
        second.arrive();
        await second.held;
        await route.fulfill({ response: capturedSecond });
        return;
      }
      const paginated = revising && arrival === 'second';
      const response = await route.fetch({ postData: { ...input, ...(paginated ? { limit: 1 } : {}) } });
      const payload = z.object({ ok: z.literal(true), data: commentsSchema }).parse(await response.json());
      if (!revising) {
        // The second row's appearance proves the delayed active snapshot has been applied.
        const threads = payload.data.threads.filter(({ thread }) => thread.id !== witness.id);
        await route.fulfill({ response, json: { ...payload, data: { ...payload.data, threads } } });
        return;
      }
      let capturedPage = payload.data;
      if (paginated) {
        const cursor = payload.data.nextCursor;
        if (typeof cursor !== 'string') throw new Error('The first active page requires a cursor');
        expect(payload.data.threads.map(({ thread }) => thread.id)).toEqual([witness.id]);
        capturedSecond = await route.fetch({ postData: { ...input, limit: 1, cursor } });
        capturedPage = z.object({ data: commentsSchema }).parse(await capturedSecond.json()).data;
      }
      captured = { revision: capturedPage.contentRevision,
        version: capturedPage.threads.find(item => item.thread.id === thread.id)?.thread.threadVersion };
      active.arrive();
      await active.held;
      await route.fulfill({ response }).catch(() => {});
    });
    try {
      const stream = page.waitForResponse(response => new URL(response.url()).pathname === '/api/events' && response.ok());
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
      await stream;
      await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
      const panel = page.getByTestId('discussions-panel');
      const row = (id: string) => panel.locator(`.discussion-row[data-thread-id="${id}"]`);
      await expect(row(thread.id)).toBeVisible();
      await expect(row(witness.id)).toHaveCount(0);
      revising = true;
      const revision = await reviseCommentTarget(design, 'move');
      await active.arrived;
      expect(captured).toEqual({ revision, version: thread.threadVersion });
      const body = 'An inline reply while the next source revision is loading';
      const latest = await design.client.operation('design_reply_comment', {
        workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body,
      }, threadSchema);
      expect(latest.threadVersion).toBe(thread.threadVersion + 1);
      await expect(row(thread.id).locator('.discussion-row-foot')).toContainText('+1');
      expect(new URL(page.url()).searchParams.get('threadId')).toBeNull();

      active.release();
      await expect(row(witness.id)).toBeVisible();
      if (arrival === 'second') {
        await second.arrived;
        await expect(row(thread.id)).toHaveCount(0);
        second.release();
      }
      await expect(row(thread.id).locator('.discussion-row-foot')).toContainText('+1');
      await row(thread.id).locator('.discussion-row-body').click();
      await expect(page.getByRole('region', { name: discussionName }).getByText(body, { exact: true })).toBeVisible();
    } finally {
      active.release();
      second.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const currentStatus of ['exact', 'missing'] as const) {
  test(`a later ${currentStatus} anchor keeps the newer discussion version from a targeted event`, async ({ design, page }) => {
    const selected = await createComment(design, undefined, 'hero-primary-control');
    await createComment(design, undefined, 'hero-secondary-control');
    const emit = await controlReviewEvents(page, design.workingCopyId);
    const continuation = requestGate();
    const anchor = requestGate();
    let refreshing = false;
    let selectedReads = 0;
    let anchorEntry: { revision: string; version: number; status: string } | undefined;
    await page.route(endpoint, async route => {
      const input = route.request().postDataJSON();
      if (!refreshing) return route.continue();
      if (input.threadId === selected.id) {
        const read = ++selectedReads;
        const response = await route.fetch();
        const payload = z.object({ ok: z.literal(true), data: commentsSchema }).parse(await response.json());
        if (read === 1) {
          const item = payload.data.threads[0];
          if (!item) throw new Error('Expected the selected discussion');
          anchorEntry = { revision: payload.data.contentRevision, version: item.thread.threadVersion, status: item.anchorStatus.status };
          anchor.arrive();
          await anchor.held;
          await route.fulfill({ response }).catch(() => {});
        } else if (read === 2) {
          // Simulate the temporary anchor result accompanying newer review data.
          const threads = payload.data.threads.map(item => ({ ...item, anchorStatus: {
            status: currentStatus === 'missing' ? 'exact' : 'candidate', anchor: item.thread.target, renderId: item.thread.observed.renderId,
          } }));
          const warnings = [{ code: 'stale_anchor_render', message: 'Previous render', severity: 'warning', targetId: selected.id }];
          await route.fulfill({ response, json: { ...payload, data: { ...payload.data, threads, warnings } } });
        } else {
          await route.fulfill({ response }).catch(() => {});
        }
        return;
      }
      if (input.status !== 'active') return route.continue();
      if (input.cursor) {
        continuation.arrive();
        await continuation.held;
      }
      const response = await route.fetch({ postData: { ...input, limit: 1 } });
      await route.fulfill({ response }).catch(() => {});
    });
    try {
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop&threadId=${selected.id}`);
      await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
      const discussion = page.getByRole('region', { name: discussionName });
      const pin = page.locator(`.comment-pin[data-thread-id="${selected.id}"]`);
      const host = page.frameLocator('article[data-artboard-id="artboard-landing-desktop"] [data-preview-layer="current"] iframe')
        .locator('[data-design-id="hero-primary"]');
      async function pinOffset() {
        const [pinBox, hostBox] = await Promise.all([pin.boundingBox(), host.boundingBox()]);
        return pinBox && hostBox ? pinBox.x + pinBox.width / 2 - hostBox.x : NaN;
      }
      await expect(discussion).toHaveAttribute('data-thread-id', selected.id);
      const before = await pinOffset();
      expect(Number.isFinite(before)).toBe(true);
      refreshing = true;
      const revision = await reviseCommentTarget(design, currentStatus === 'missing' ? 'remove' : 'move', emit);
      await Promise.all([continuation.arrived, anchor.arrived]);
      expect(anchorEntry).toEqual({ revision, version: selected.threadVersion, status: currentStatus });
      const body = 'A newer reply delivered before current anchor verification';
      const updated = await design.client.operation('design_reply_comment', {
        workingCopyId: design.workingCopyId, threadId: selected.id, expectedThreadVersion: selected.threadVersion, body,
      }, threadSchema);
      expect(updated.threadVersion).toBeGreaterThan(selected.threadVersion);
      await emit({ action: 'replied', threadId: selected.id });
      await expect(discussion.getByText(body, { exact: true })).toBeVisible();
      const provisional = discussion.getByText('Привязка требует проверки. Цель не будет заменена автоматически.');
      const missing = discussion.getByText('Цель удалена или недоступна. Обсуждение сохранено.');
      await expect(missing).toHaveCount(0);
      await expect(provisional).toHaveCount(0);

      anchor.release();
      if (currentStatus === 'missing') {
        await expect(host).toHaveCount(0);
        await expect(missing).toBeVisible();
      } else {
        await expect(provisional).toHaveCount(0);
        await expect(host).toHaveCSS('left', '120px');
        await expect.poll(async () => Math.abs(await pinOffset() - before)).toBeLessThan(4);
      }
      await expect(discussion.getByText(body, { exact: true })).toBeVisible();
      expect(selectedReads).toBe(2);
    } finally {
      anchor.release();
      continuation.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}
