import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import type { AgentCommentDispatchPayload } from '../../src/embed/types.js';
import { canvasTaskPath, canvasTaskReceiptNotFound, canvasTaskReceiptPath } from '../../src/contracts/canvas-task.js';
import { commentPoolRequestSchema, type CommentPoolRequest } from '../../src/contracts/comment-pool.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { installHost } from './comment-pool-host.js';
import { pausePoolValidation } from '../fixtures/comment-pool-validation.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { bridgeComment, receiptHeaders } from '../fixtures/external-bridge.js';
import { bridgeCli, bridgeCliEnv } from '../fixtures/external-bridge-cli.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { issuePat } from '../fixtures/external-oauth.js';
import { alpha, t3Fixture } from '../fixtures/t3code.js';
import { pickCommentTarget } from '../ui/comment-target.js';
import { addCommentToPool, canvasUrl, chooseT3, desktopBoard, openComment, requireT3, saveComment, saveCommentLocally, sendCommentNow } from './agent-delivery-steps.js';
import { commentsSchema, threadSchema } from './comments.js';
import { expect, test, type DesignScenario } from './fixture.js';
import { contextSchema, renderSchema } from './schemas.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

const mobile = 'artboard-landing-mobile';
const reference = 'pool-reference.png';
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=';
const capsule = (page: Page) => page.locator('.header-comment-control');
const plane = (page: Page) => capsule(page).locator('.comment-pool-segment > button');
const panel = (page: Page) => page.getByTestId('discussions-panel');
const row = (page: Page, threadId: string) => panel(page).locator('[data-thread-id="' + threadId + '"]');
const popup = (page: Page) => page.locator('.canvas-thread-popup');
const status = (page: Page) => page.locator('.global-notice');
const all = (page: Page) => capsule(page).getByRole('button', { name: /^(Все комментарии|All comments)$/ });
const batchThreads = (payload: AgentCommentDispatchPayload) =>
  payload.commentPool?.artboards.flatMap(group => group.threads.map(thread => thread.threadId));
const poolPost = (page: Page, endpoint: string) =>
  page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith(endpoint));

async function submit(page: Page, form: Locator, body: string, action: () => Promise<void>) {
  await form.getByRole('textbox').fill(body);
  const response = page.waitForResponse(item => item.url().endsWith('/design_create_comment') && item.ok());
  await action();
  const { data } = await (await response).json();
  await expect(form).toHaveCount(0);
  const thread = threadSchema.parse(data);
  await expect(popup(page)).toHaveAttribute('data-thread-id', thread.id);
  return thread;
}

test('a saved local pool stays visible after reloading without an IDE', async ({ page, design }) => {
  await installHost(page, 'dark', 'ru', async () => { throw new Error('The scenario should only queue locally'); });
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  const queued = await submit(page, form, 'Keep this queued while the IDE is offline', () => addCommentToPool(page, form));
  await expect(plane(page)).toHaveText('1');

  const offline = await page.context().newPage();
  try {
    await offline.goto(canvasUrl(design));
    await expect(plane(offline)).toHaveText('1');
    await expect(plane(offline)).toBeDisabled();
    await all(offline).click();
    await expect(row(offline, queued.id)).toBeVisible();
    await expect(row(offline, queued.id)).toContainText('В пуле');
  } finally { await offline.close(); }
});

test('a live render keeps the pool filter and open discussion while comments refresh', async ({ page, design }) => {
  await installHost(page, 'dark', 'ru', async () => { throw new Error('The scenario should only queue locally'); });
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  const body = 'Keep this discussion open';
  const queued = await submit(page, form, body, () => addCommentToPool(page, form));
  await expect(plane(page)).toHaveText('1');
  await plane(page).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Показать пул' }).click();
  await row(page, queued.id).locator('.discussion-row-body').click();
  await expect(popup(page)).toContainText(body);

  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/operations/design_list_comments', async route => {
    await hold;
    await route.continue();
  });
  const request = page.waitForRequest(req => req.url().endsWith('/design_list_comments'));
  try {
    const source = path.join(design.projectRoot, 'src/landing.html');
    await writeFile(source, (await readFile(source, 'utf8')).replace('Good work starts', 'Watched title'));
    await request;
    const preview = page.frameLocator('article.artboard.active [data-preview-layer="current"] iframe');
    await expect(preview.locator('[data-design-id="hero-title"]')).toContainText('Watched title');
    await expect(plane(page)).toHaveText('1');
    await expect(row(page, queued.id)).toBeVisible();
    await expect(popup(page)).toContainText(body);
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

async function drawing(design: DesignScenario) {
  const { workingCopyId, projectId } = design;
  const rect = { x: 18, y: 18, width: 31, height: 22 };
  const { contentRevision, renderId, theme, viewport, scenario } = await design.client.operation('design_render', {
    workingCopyId, artboardId: mobile,
  }, renderSchema);
  return design.client.operation('design_create_comment', {
    workingCopyId, body: 'Mobile drawing', target: { kind: 'region', artboardId: mobile, projectId, rect },
    observed: { contentRevision, renderId, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    drawingGeometry: {
      schemaVersion: 1, coordSpace: 'artboard-px', pin: { artboardId: mobile, x: 23, y: 23 }, bounds: rect,
      layers: [{ artboardId: mobile, viewport, strokes: [{ id: 'pool-test-stroke', colorToken: 'copper', strokeWidth: 3,
        points: [{ x: 23, y: 23 }, { x: 46, y: 34 }] }] }],
    },
  }, threadSchema);
}

for (const [theme, language] of [['dark', 'ru'], ['light', 'en']] as const) {
  test('saves, sends and manages one artboard-grouped pool in ' + theme + ' ' + language, async ({ design, page }, info) => {
    const ru = language === 'ru';
    const labels = {
      add: ru ? '+ В пул' : '+ Add to pool',
      remove: ru ? 'Убрать из пула' : 'Remove from pool', queued: ru ? 'В пуле' : 'Queued',
      addIcon: ru ? 'Добавить в пул' : 'Add to pool',
      show: ru ? 'Показать пул' : 'Show pool', clear: ru ? 'Очистить пул' : 'Clear pool',
      send: ru ? 'Отправить пул агенту (2)' : 'Send queued comments (2)',
    };
    const drawn = await drawing(design);
    const sent: AgentCommentDispatchPayload[] = [];
    const delivery: { reject: boolean; wait?: Promise<void> } = { reject: false };
    await installHost(page, theme, language, async payload => {
      sent.push(payload);
      await delivery.wait;
      return { delivered: !delivery.reject };
    });
    await page.goto(canvasUrl(design));
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(capsule(page).getByRole('button')).toHaveCount(2);

    const ordinaryForm = await openComment(page);
    await expectCompactPopup(ordinaryForm, theme, 'lift');
    const ordinary = await submit(page, ordinaryForm, 'Ordinary canvas note', () => saveCommentLocally(page, ordinaryForm));
    expect(sent).toHaveLength(0);
    await expect(capsule(page).getByRole('button')).toHaveCount(2);

    const queueForm = await openComment(page, 'Explore the product');
    await queueForm.locator('input[type=file]').setInputFiles({ name: reference, mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
    await expect(queueForm.getByAltText(reference)).toBeVisible();
    const queued = await submit(page, queueForm, 'Queued attachment', () => addCommentToPool(page, queueForm));
    await expect(plane(page)).toHaveText('1');
    expect(sent).toHaveLength(0);

    await pickCommentTarget(page, page.frameLocator('article.artboard.active iframe').locator('[data-design-id="hero-title"]'));
    const directForm = page.locator('.canvas-comment-composer');
    const direct = await submit(page, directForm, 'One-off delivery', () => sendCommentNow(directForm));
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ comment: { threadId: direct.id, text: 'One-off delivery' } });
    expect(sent[0]?.commentPool).toBeUndefined();
    await expect(plane(page)).toHaveText('1');
    await expect(plane(page)).toHaveAttribute('aria-busy', 'false');

    await all(page).click();
    await row(page, ordinary.id).locator('.discussion-row-body').click();
    await expectCompactPopup(popup(page), theme, 'lift');
    await popup(page).getByRole('button', { name: labels.addIcon, exact: true }).click();
    await expect(popup(page).locator('.thread-primary-message').getByText(labels.queued, { exact: true })).toBeVisible();
    await popup(page).locator('footer').getByRole('button', { name: labels.remove, exact: true }).click();
    await expect(popup(page).getByText(labels.queued, { exact: true })).toHaveCount(0);
    await popup(page).getByRole('button', { name: /^(Close comment|Закрыть комментарий)$/ }).click();
    await row(page, drawn.id).click({ button: 'right' });
    await page.getByRole('menuitem', { name: labels.add }).click();
    await expect(plane(page)).toHaveAccessibleName(labels.send);
    await row(page, drawn.id).click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: labels.remove })).toBeVisible();
    await page.keyboard.press('Escape');

    await plane(page).click({ button: 'right' });
    const menu = page.getByRole('menu').filter({ hasText: labels.show });
    await expectCompactPopup(menu, theme, 'lift');
    await menu.getByRole('menuitem', { name: labels.show }).click();
    await expect(panel(page).locator('.discussion-row')).toHaveCount(2);
    await expect(row(page, ordinary.id)).toHaveCount(0);
    await expect(row(page, queued.id).getByText(labels.queued, { exact: true })).toBeVisible();
    await expect(capsule(page).getByRole('button')).toHaveCount(3);
    await expect.poll(() => capsule(page).getByRole('button').evaluateAll(buttons => {
      const [comment, pool, arrow] = buttons.map(button => button.getBoundingClientRect());
      return Boolean(comment && pool && arrow && comment.right <= pool.left && pool.right <= arrow.left + 0.5);
    })).toBe(true);
    await page.screenshot({ path: info.outputPath('comment-pool-' + language + '.png'), animations: 'disabled' });

    delivery.reject = true;
    await plane(page).click();
    await expect(status(page)).toContainText(ru ? 'Не удалось отправить пул' : 'Could not send the pool');
    await expect(plane(page)).toHaveText('2');

    delivery.reject = false;
    let release = () => {};
    delivery.wait = new Promise<void>(resolve => { release = resolve; });
    const route = canvasTaskPath(design.workingCopyId);
    let requests = 0;
    page.on('request', request => { if (request.url().endsWith(route) && request.method() === 'POST') requests += 1; });
    try {
      await plane(page).evaluate(button => {
        if (button instanceof HTMLButtonElement) { button.click(); button.click(); }
      });
      await expect.poll(() => sent.length).toBe(3);
      await expect(plane(page)).toHaveAttribute('aria-busy', 'true');
    } finally { release(); }
    await expect(status(page)).toContainText(ru ? 'Отправлено 2 комментария' : 'Sent 2 comments');
    await expect(capsule(page).getByRole('button')).toHaveCount(2);
    expect(requests).toBe(1);
    const batch = sent[2];
    expect(batch?.commentPool).toMatchObject({ canvasId: 'canvas-landing', artboards: [
      { artboard: { artboardId: desktopBoard, canvasId: 'canvas-landing', pageId: 'page-landing' }, threads: [{
        threadId: queued.id, text: 'Queued attachment', anchor: queued.target, viewport: queued.observed.viewport, scroll: queued.observed.scroll,
        deepLink: expect.stringContaining('threadId=' + queued.id),
        attachments: [{ fileName: reference, mimeType: 'image/png', dataBase64: image, resourceUri: expect.stringContaining('helpra-design://resources/') }],
      }] },
      { artboard: { artboardId: mobile, canvasId: 'canvas-landing', pageId: 'page-landing' }, threads: [{
        threadId: drawn.id, text: 'Mobile drawing', anchor: drawn.target, drawingGeometry: drawn.drawingGeometry,
        deepLink: expect.stringContaining('threadId=' + drawn.id), attachments: [],
      }] },
    ] });
    expect(batch?.commentPool?.artboards.flatMap(group => group.threads.map(thread => thread.threadId))).toEqual([queued.id, drawn.id]);
    const saved = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
    expect(saved.threads.map(({ thread }) => thread.id).sort()).toEqual([ordinary.id, direct.id, queued.id, drawn.id].sort());

    await all(page).click();
    await row(page, ordinary.id).getByRole('button', { name: labels.add }).click();
    await plane(page).click({ button: 'right' });
    await page.getByRole('menuitem', { name: labels.clear }).click();
    await expect(capsule(page).getByRole('button')).toHaveCount(2);
    await expect(row(page, ordinary.id)).toBeVisible();
  });
}

test('the persisted pool is canvas and project scoped and drops resolved or deleted threads', async ({ design, page }) => {
  const other = await design.client.operation('design_create_project', {
    operationId: randomUUID(), name: 'Another pool project', template: 'empty',
  }, contextSchema);
  const note = await drawing(design);
  await installHost(page, 'light', 'en', async () => ({ delivered: true }));
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  const another = await submit(page, form, 'Queue across reload', () => addCommentToPool(page, form));
  await all(page).click();
  await row(page, note.id).getByRole('button', { name: '+ Add to pool' }).click();
  await expect(plane(page)).toHaveText('2');
  await page.goto(canvasUrl(design, 'artboard-admin-desktop'));
  await expect(page.locator('article[data-artboard-id="artboard-admin-desktop"] iframe')).toBeVisible();
  await expect(capsule(page).getByRole('button')).toHaveCount(2);
  await page.goto(design.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: other.workingCopyId }));
  await expect(page.locator('.project-switch')).toContainText('Another pool project');
  await expect(plane(page)).toHaveCount(0);
  await page.goto(canvasUrl(design));
  await page.reload();
  await expect(plane(page)).toHaveText('2');
  if (!await panel(page).isVisible()) await all(page).click();
  await row(page, note.id).getByRole('button', { name: 'Resolve discussion' }).click();
  await expect(plane(page)).toHaveText('1');
  await row(page, another.id).getByRole('button', { name: 'Delete discussion' }).click();
  await expect(plane(page)).toHaveCount(0);
  await page.reload();
  await expect(capsule(page).getByRole('button')).toHaveCount(2);
  const remaining = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  expect(remaining.threads.map(({ thread }) => ({ id: thread.id, status: thread.status }))).toEqual([{ id: note.id, status: 'resolved' }]);
});

test('two tabs sending the same pool before acknowledgement deliver once', async ({ design, page }) => {
  const note = await drawing(design);
  const otherTab = await page.context().newPage();
  const sent: AgentCommentDispatchPayload[] = [];
  let acknowledge = () => {};
  const waitForAck = new Promise<void>(resolve => { acknowledge = resolve; });
  const receive = async (payload: AgentCommentDispatchPayload) => {
    sent.push(payload);
    await waitForAck;
    return { delivered: true };
  };
  try {
    await Promise.all([installHost(page, 'light', 'en', receive), installHost(otherTab, 'light', 'en', receive)]);
    await Promise.all([page.goto(canvasUrl(design)), otherTab.goto(canvasUrl(design))]);
    await all(page).click();
    await row(page, note.id).getByRole('button', { name: '+ Add to pool' }).click();
    await expect(plane(otherTab)).toHaveText('1');
    await plane(page).click();
    await expect.poll(() => sent.length).toBe(1);
    await expect(plane(page)).toHaveAttribute('aria-busy', 'true');
    await plane(otherTab).click();
    await expect(plane(otherTab)).toHaveAttribute('aria-busy', 'false');
    expect(sent).toHaveLength(1);
    acknowledge();
    await expect(status(page)).toContainText('Sent 1 comment');
    await expect(plane(page)).toHaveCount(0);
    await expect(plane(otherTab)).toHaveCount(0);
    expect(sent[0]?.commentPool?.artboards.flatMap(group => group.threads.map(thread => thread.threadId))).toEqual([note.id]);
    expect(sent).toHaveLength(1);
  } finally {
    acknowledge();
    await otherTab.close();
  }
});

test('another tab reconciles a lost acknowledgement and leaves a newly queued comment for the next send', async ({ design, page }) => {
  const note = await drawing(design);
  const sent: AgentCommentDispatchPayload[] = [];
  const receive = async (payload: AgentCommentDispatchPayload) => {
    sent.push(payload);
    return { delivered: true };
  };
  const path = canvasTaskPath(design.workingCopyId);
  const poolRequest = (tab: Page) => tab.waitForRequest(request => request.url().endsWith(path) && request.method() === 'POST');
  await installHost(page, 'light', 'en', receive);
  await page.goto(canvasUrl(design));
  await all(page).click();
  await row(page, note.id).getByRole('button', { name: '+ Add to pool' }).click();
  await page.route('**/api/agent-dispatch/*/result', async route => {
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  }, { times: 1 });
  const firstPost = poolRequest(page);
  await plane(page).click();
  const first = await firstPost;
  const attempt = commentPoolRequestSchema.parse(first.postDataJSON());
  await expect(status(page)).toContainText('Delivery is still unconfirmed');
  await expect(plane(page)).toHaveText('1');
  await page.reload();
  await expect(plane(page)).toHaveText('1');
  const otherTab = await page.context().newPage();
  try {
    await installHost(otherTab, 'light', 'en', receive);
    await otherTab.goto(canvasUrl(design));
    await expect(plane(otherTab)).toHaveText('1');
    const form = await openComment(otherTab);
    const added = await submit(otherTab, form, 'Queued after the lost acknowledgement',
      () => addCommentToPool(otherTab, form));
    await expect(plane(otherTab)).toHaveText('2');
    await expect(plane(page)).toHaveText('2');

    const replayPost = poolRequest(otherTab);
    await plane(otherTab).click();
    const replay = await replayPost;
    expect(await replay.headerValue(uiSessionHeader)).not.toBe(await first.headerValue(uiSessionHeader));
    expect(replay.postDataJSON()).toEqual(attempt);
    await expect(status(otherTab)).toContainText('Sent 1 comment');
    await expect(plane(otherTab)).toHaveText('1');
    await expect(plane(page)).toHaveText('1');
    expect(sent).toHaveLength(1);

    const nextPost = poolRequest(otherTab);
    await plane(otherTab).click();
    const next = commentPoolRequestSchema.parse((await nextPost).postDataJSON());
    expect(next.operationId).not.toBe(attempt.operationId);
    expect(next.threads.map(thread => thread.threadId)).toEqual([added.id]);
    await expect(plane(otherTab)).toHaveCount(0);
    await expect(plane(page)).toHaveCount(0);
    expect(sent.map(batchThreads)).toEqual([[note.id], [added.id]]);
  } finally { await otherTab.close(); }
});

for (const queueAnother of [false, true]) {
  test(`editing a delivered pool after a lost acknowledgement reconciles without duplicates${queueAnother ? ' and sends only the new comment' : ''}`,
    async ({ design, page }) => {
      const first = await drawing(design);
      const second = await drawing(design);
      const added = queueAnother ? await drawing(design) : undefined;
      const sent: AgentCommentDispatchPayload[] = [];
      const path = canvasTaskPath(design.workingCopyId);
      const posts: CommentPoolRequest[] = [];
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith(path)) {
          posts.push(commentPoolRequestSchema.parse(request.postDataJSON()));
        }
      });
      await installHost(page, 'light', 'en', async payload => { sent.push(payload); return { delivered: true }; });
      await page.goto(canvasUrl(design));
      await all(page).click();
      for (const thread of [first, second]) {
        await row(page, thread.id).getByRole('button', { name: '+ Add to pool', exact: true }).click();
      }
      await page.route('**/api/agent-dispatch/*/result', async route => {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort();
      }, { times: 1 });
      await plane(page).click();
      await expect(status(page)).toContainText('Delivery is still unconfirmed');
      expect(sent.map(batchThreads)).toEqual([[first.id, second.id]]);
      await row(page, first.id).getByRole('button', { name: 'Remove from pool', exact: true }).click();
      await expect(plane(page)).toHaveText('1');
      if (added) {
        await row(page, added.id).getByRole('button', { name: '+ Add to pool', exact: true }).click();
        await expect(plane(page)).toHaveText('2');
      }
      await page.reload();
      await expect(plane(page)).toHaveText(added ? '2' : '1');

      const original = posts[0];
      if (!original) throw new Error('Missing original pool request');
      const lookups: number[] = [];
      page.on('response', response => {
        if (response.request().method() === 'GET' && response.url().endsWith(path + '/' + original.operationId)) {
          lookups.push(response.status());
        }
      });
      await plane(page).click();
      await expect(plane(page)).toHaveCount(0);
      expect(sent.map(batchThreads)).toEqual(added ? [[first.id, second.id], [added.id]] : [[first.id, second.id]]);
      expect(lookups).toEqual([200]);
      expect(posts.slice(1).map(post => post.threads.map(thread => thread.threadId))).toEqual(added ? [[added.id]] : []);
      await expect(status(page)).toContainText(added ? 'Sent 1 comment' : 'Delivery of the previous batch is confirmed');
    });
}

for (const edit of ['clear', 'remove'] as const) {
  test(`after a request blocked before the service, ${edit} keeps the old comment out of the next send`, async ({ design, page }) => {
    const [old, added] = [await drawing(design), await drawing(design)];
    const sent: AgentCommentDispatchPayload[] = [];
    await installHost(page, 'dark', 'ru', async payload => { sent.push(payload); return { delivered: true }; });
    await page.goto(canvasUrl(design));
    await all(page).click();
    await row(page, old.id).getByRole('button', { name: '+ В пул', exact: true }).click();

    const path = canvasTaskPath(design.workingCopyId);
    await page.route('**' + path, route => route.abort('failed'), { times: 1 });
    const blocked = poolPost(page, path);
    await plane(page).click();
    await expect(status(page)).toContainText('Отправка пула пока не подтверждена');
    await expect(plane(page)).toHaveText('1');
    expect(sent).toHaveLength(0);

    if (edit === 'clear') {
      await plane(page).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Очистить пул' }).click();
    } else {
      await row(page, old.id).getByRole('button', { name: 'Убрать из пула' }).click();
    }
    await expect(plane(page)).toHaveCount(0);
    await expect(row(page, old.id)).toBeVisible();
    await row(page, added.id).getByRole('button', { name: '+ В пул', exact: true }).click();
    const original = await blocked;
    const attempt = commentPoolRequestSchema.parse(original.postDataJSON());
    const statusPath = canvasTaskReceiptPath(design.workingCopyId, attempt.operationId);
    const receipt = page.waitForResponse('**' + statusPath);
    const cancellation = page.waitForResponse('**' + statusPath + '/fence');
    await plane(page).click();
    const missing = await receipt;
    expect(missing.status()).toBe(404);
    expect(await missing.json()).toMatchObject({ ok: false, error: { code: canvasTaskReceiptNotFound } });
    expect(await (await cancellation).json()).toMatchObject({ ok: true, data: { fenced: true } });
    await expect.poll(() => sent.map(batchThreads)).toEqual([[added.id]]);
    await expect(plane(page)).toHaveCount(0);
    const late = await page.request.post(original.url(), { headers: await original.allHeaders(), data: attempt });
    expect(late.status()).toBe(409);
    expect(sent.map(batchThreads)).toEqual([[added.id]]);
  });
}

test.describe('local IDE validation', () => {
  test.use({ t3Enabled: true });

  test('an edited pool waits for an original POST still validating after a lost response', async ({ design, page }) => {
    const t3 = requireT3(design);
    const first = await drawing(design), kept = await drawing(design), added = await drawing(design);
    await page.goto(canvasUrl(design));
    await chooseT3(page, await openComment(page), alpha);
    await page.keyboard.press('Escape');
    await all(page).click();
    for (const thread of [first, kept]) await row(page, thread.id).getByRole('button', { name: '+ В пул', exact: true }).click();
    await expect(plane(page)).toHaveText('2');

    const endpoint = canvasTaskPath(design.workingCopyId);
    const requests: CommentPoolRequest[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith(endpoint)) {
        requests.push(commentPoolRequestSchema.parse(request.postDataJSON()));
      }
    });
    const gate = pausePoolValidation(design.workspace, design.workingCopyId);
    let originalResponse: Promise<number> | undefined;
    try {
      await page.route('**' + endpoint, async route => {
        originalResponse = route.fetch().then(response => response.status(), () => 0);
        await gate.entered;
        await route.abort();
      }, { times: 1 });
      await plane(page).click();
      await expect(status(page)).toContainText('Отправка пула пока не подтверждена');
      await row(page, first.id).getByRole('button', { name: 'Убрать из пула' }).click();
      await row(page, added.id).getByRole('button', { name: '+ В пул', exact: true }).click();
      await expect(plane(page)).toHaveText('2');

      const original = requests[0];
      if (!original) throw new Error('Missing original pool request');
      const pending = page.waitForResponse('**' + canvasTaskReceiptPath(design.workingCopyId, original.operationId));
      await plane(page).click();
      expect(await (await pending).json()).toMatchObject({ ok: true, data: { pending: true } });
      await expect(plane(page)).toHaveAttribute('aria-busy', 'false');
      expect(requests).toHaveLength(1);
      expect(await t3.sends()).toEqual([]);
    } finally { gate.resume(); await originalResponse; }
    expect(await originalResponse).toBe(200);

    await plane(page).click();
    await expect(status(page)).toContainText('Отправлено 1 комментарий');
    await expect(plane(page)).toHaveCount(0);
    expect(requests.map(request => request.threads.map(thread => thread.threadId))).toEqual([[first.id, kept.id], [added.id]]);
    const sends = await t3.sends();
    expect(sends).toHaveLength(2);
    expect(sends[0]?.body).toContain(kept.id);
    expect(sends[1]?.body).toContain(added.id);
    expect(sends[1]?.body).not.toContain(kept.id);
  });
});

test('a server-settled unknown delivery releases the queue without resending the uncertain comments', async ({ design, page }) => {
  const [uncertain, added] = [await drawing(design), await drawing(design)];
  const sent: AgentCommentDispatchPayload[] = [];
  await installHost(page, 'light', 'en', async payload => {
    sent.push(payload);
    if (sent.length === 1) throw new Error('The native fixture did not confirm delivery.');
    return { delivered: true };
  });
  await page.goto(canvasUrl(design));
  await all(page).click();
  await row(page, uncertain.id).getByRole('button', { name: '+ Add to pool', exact: true }).click();
  const acknowledgement = page.waitForResponse('**/api/agent-dispatch/*/result');
  await plane(page).click();
  expect(await (await acknowledgement).json()).toMatchObject({ ok: true, data: { errorCode: 'delivery_unknown' } });
  await expect(status(page)).toContainText('Delivery could not be confirmed');
  await expect(plane(page)).toHaveCount(0);
  await expect(row(page, uncertain.id)).toBeVisible();

  await row(page, added.id).getByRole('button', { name: '+ Add to pool', exact: true }).click();
  await plane(page).click();
  await expect(status(page)).toContainText('Sent 1 comment');
  await expect(plane(page)).toHaveCount(0);
  expect(sent.map(batchThreads)).toEqual([[uncertain.id], [added.id]]);
});

test('an uncertain personal bridge batch releases the edited queue for its new comment', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  let worker: ReturnType<typeof bridgeCli> | undefined;
  try {
    const owner = await fixture.session('designer');
    const pat = await issuePat(fixture, owner, 'Pool worker', ['read', 'review']);
    const local = path.join(fixture.directory, 'pool-worker');
    const checkout = path.join(local, 'checkout');
    await mkdir(checkout, { recursive: true });
    const t3 = await t3Fixture(local);
    await t3.configure({ sendMode: 'exit' });
    const env = bridgeCliEnv(fixture, local, { ...t3.env, TEST_BRIDGE_PAT: pat.secret });
    const bind = await bridgeCli(fixture, env, ['--working-copy', fixture.a.workingCopyId, '--root', checkout,
      '--pat-env', 'TEST_BRIDGE_PAT'], ['bind']).exited;
    expect(bind.code, bind.stderr).toBe(0);
    worker = bridgeCli(fixture, env, ['--device-name', 'Pool worker', '--pat-env', 'TEST_BRIDGE_PAT']);

    const first = await bridgeComment(fixture, owner.headers, 'Removed discussion');
    const kept = await bridgeComment(fixture, owner.headers, 'Uncertain discussion');
    const added = await bridgeComment(fixture, owner.headers, 'New discussion');
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    await signIn(page, fixture.controlOrigin, fixtureEmail('designer'), admin.password, 'en');
    await page.goto(fixture.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: fixture.a.workingCopyId, artboardId: desktopBoard }));
    await chooseT3(page, await openComment(page), alpha);
    await page.keyboard.press('Escape');
    await all(page).click();
    for (const thread of [first, kept]) await row(page, thread.threadId).getByRole('button', { name: '+ Add to pool', exact: true }).click();

    const endpoint = canvasTaskPath(fixture.a.workingCopyId);
    await page.route('**' + endpoint, async route => {
      const request = route.request();
      const forwarded = await fixture.raw(endpoint, await request.allHeaders(), 'POST', request.postDataJSON());
      expect(forwarded.status).toBe(200);
      await route.abort();
    }, { times: 1 });
    const posting = poolPost(page, endpoint);
    await plane(page).click();
    const original = commentPoolRequestSchema.parse((await posting).postDataJSON());
    await expect(status(page)).toContainText('Delivery is still unconfirmed');
    await row(page, first.threadId).getByRole('button', { name: 'Remove from pool' }).click();
    await row(page, added.threadId).getByRole('button', { name: '+ Add to pool', exact: true }).click();
    const statusPath = canvasTaskReceiptPath(fixture.a.workingCopyId, original.operationId);
    await expect.poll(async () => JSON.parse((await fixture.raw(statusPath, receiptHeaders(owner.headers))).body)).toMatchObject({
      ok: true, data: { dispatch: { delivery: { phase: 'settled', status: 'unknown', retryable: false } } },
    });
    await plane(page).click();
    await expect(status(page)).toContainText('Delivery could not be confirmed');
    await expect(plane(page)).toHaveText('1');
    expect(await t3.sends()).toHaveLength(1);
    await t3.configure();

    const sending = poolPost(page, endpoint);
    await plane(page).click();
    expect(commentPoolRequestSchema.parse((await sending).postDataJSON()).threads.map(thread => thread.threadId)).toEqual([added.threadId]);
    await expect(status(page)).toContainText('Sent 1 comment');
    await expect(plane(page)).toHaveCount(0);
    expect((await t3.sends()).map(send => send.body.includes(kept.threadId))).toEqual([true, false]);
  } finally { await worker?.close(); await browser.close(); await fixture.close(); }
});

test('cloud without a personal agent keeps the ordinary comment path', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    await signIn(page, fixture.controlOrigin, fixtureEmail('designer'), admin.password, 'en');
    await page.goto(fixture.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: fixture.a.workingCopyId, artboardId: desktopBoard }));
    const form = await openComment(page);
    await expect(form.getByRole('button', { name: 'Add to pool' })).toHaveCount(0);
    await expect(form.getByRole('button', { name: 'Delivery options' })).toHaveCount(0);
    await expect(capsule(page).getByRole('button')).toHaveCount(2);
    const threadId = await saveComment(page, form, 'Cloud comment without an agent');
    await all(page).click();
    await expect(panel(page).getByText('Cloud comment without an agent')).toBeVisible();
    await expect(panel(page).getByRole('button', { name: '+ Add to pool' })).toHaveCount(0);
    await row(page, threadId).locator('.discussion-row-body').click();
    const footer = popup(page).locator('footer');
    await expect(footer.getByRole('status')).toHaveCount(0);
    await expect(footer.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await expect(footer.getByRole('button', { name: 'Add to pool', exact: true })).toHaveCount(0);
    await popup(page).getByRole('textbox').fill('Cloud reply without an agent');
    const actions = popup(page).locator('footer .comment-delivery-actions');
    await expect(actions.getByRole('button')).toHaveText(['Save']);
    await actions.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(popup(page).getByText('Cloud reply without an agent', { exact: true })).toBeVisible();
    await expect(plane(page)).toHaveCount(0);
  } finally { await browser.close(); await fixture.close(); }
});

test('a read-only reviewer can close a thread and cannot submit a reply', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const owner = await fixture.session('designer');
    const note = await bridgeComment(fixture, owner.headers, 'Read-only discussion');
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    await signIn(page, fixture.controlOrigin, fixtureEmail('reviewer'), admin.password, 'en');
    await page.goto(fixture.controlOrigin + '/?' + new URLSearchParams({
      workingCopyId: fixture.a.workingCopyId, artboardId: desktopBoard, threadId: note.threadId,
    }));
    const thread = popup(page);
    await expect(thread.getByText('Read-only discussion')).toBeVisible();
    await expect(thread.locator('footer').getByRole('status')).toHaveCount(0);
    await expect(thread.locator('footer').getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await expect(thread.getByRole('textbox')).toHaveCount(0);
    await thread.getByRole('button', { name: 'Close comment', exact: true }).click();
    await expect(thread).toBeHidden();
  } finally {
    await browser.close();
    await fixture.close();
  }
});
