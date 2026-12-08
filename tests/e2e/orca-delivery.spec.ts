import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { test, expect } from './fixture.js';
import { fakeOrca, hangOrcaOnce } from '../fixtures/orca.js';
import { pickCommentTarget } from '../ui/comment-target.js';
import type { Locator, Page, Request, TestInfo } from '@playwright/test';
import { alpha } from '../fixtures/t3code.js';
import { addCommentToPool, canvasUrl, chooseT3, openComment, requireT3, saveComment, saveCommentLocally, sendCommentNow } from './agent-delivery-steps.js';
import { runLocalBridge } from '../../src/service/agent/local-bridge.js';
import { threadSchema } from './comments.js';
import { agentDeliveryStatusesSchema, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { orcaBrowserContextHeader } from '../../src/contracts/orca-browser-context.js';
import { ideStatusPath } from '../../src/contracts/agent-providers.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { agentDiscoveryConfirmationMs, agentDiscoveryPollMs, agentDiscoveryTimeoutMs } from '../../src/ui/agentDeliveryStore.js';

const orca = fakeOrca();
const targetsPath = '**/api/working-copies/*/agent-targets';
const discoveryTimeoutFromIdle = agentDiscoveryPollMs + agentDiscoveryTimeoutMs + 5000;

async function readScopedTargets(page: Page, request: Request) {
  const session = await request.headerValue(uiSessionHeader);
  if (!session) throw new Error('Missing browser session on discovery');
  const context = await request.headerValue(orcaBrowserContextHeader);
  const headers = { [uiSessionHeader]: session, ...(context && { [orcaBrowserContextHeader]: context }) };
  const data = await page.evaluate(async ({ url, headers }): Promise<unknown> => {
    const read = await fetch(url, { headers });
    if (!read.ok) throw new Error('Discovery returned ' + read.status);
    return (await read.json()).data;
  }, { url: request.url(), headers });
  return scopedAgentTargetsSchema.parse(data);
}

test.use({
  userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(orca.run); },
});

test.beforeEach(({ design }) => {
  Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: design.controlOrigin, active: true, agentOpen: true, targetRef: 'term_fixture', fail: false, sent: [],
    chatOpen: false, currentTab: true, discoveryDelays: { worktree: 0, tab: 0, terminal: 0, agent: 0 }, discoveryReads: 0, emptyDiscoveries: 0 });
});

test('dispatches a new comment to Orca by default and sends queued comments only from the pool', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const composer = await openComment(page);
  await expect(composer.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', /^Orca · /);
  const draft = composer.getByRole('textbox');
  const body = 'Deliver the first message without a reply';
  await draft.fill(body);
  await expect(composer.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled();
  const dispatches: unknown[] = [];
  page.on('request', request => {
    if (request.url().endsWith('/dispatch-agent') && request.method() === 'POST') dispatches.push(request.postDataJSON());
  });
  const created = page.waitForResponse('**/api/operations/design_create_comment');
  await draft.press('Enter');
  const { data } = await (await created).json();
  const first = threadSchema.parse(data);
  expect(first.messages).toHaveLength(1);
  await expect.poll(() => orca.state.sent.length, { timeout: 5000 }).toBe(1);
  expect(dispatches).toEqual([expect.objectContaining({ workingCopyId: design.workingCopyId, messageId: first.messages[0]?.id })]);
  expect(orca.state.sent[0]).toContain(body);
  expect(orca.state.sent[0]).toContain('threadId=' + first.id);

  const queued = await openComment(page, 'Explore the product');
  const queuedBody = 'Deliver this first message from the pool';
  await queued.getByRole('textbox').fill(queuedBody);
  await addCommentToPool(page, queued);
  const plane = page.getByRole('button', { name: 'Отправить пул агенту (1)' });
  await expect(plane).toBeVisible();
  await expect(page.locator('.header-comment-control').getByRole('button')).toHaveCount(3);
  expect(orca.state.sent).toHaveLength(1);
  await plane.click();
  await expect.poll(() => orca.state.sent.length).toBe(2);
  expect(orca.state.sent[1]).toContain(queuedBody);
  expect(dispatches).toHaveLength(1);
  await expect(plane).toHaveCount(0);
});

test('a delivered Orca comment keeps its status and pool action through refresh failures', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const body = 'Orca received this comment before the project refresh timed out';
  const threadId = await saveComment(page, await openComment(page), body, 'send');
  const footer = page.locator('.canvas-thread-popup footer');
  const message = page.locator('.canvas-thread-popup .thread-primary-message');
  const status = message.getByRole('status');
  const add = footer.getByRole('button', { name: 'Добавить в пул', exact: true });
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(status).toHaveText('Отправлено · Orca');
  expect(orca.state.sent).toHaveLength(1);
  expect(orca.state.sent[0]).toContain(body);

  const unavailable = { ok: false, error: { code: 'service_unavailable', message: 'Fixture temporarily unavailable' } };
  const receiptPath = '**/api/working-copies/*/comments/' + threadId + '/dispatches';
  // Reopen without the POST receipt in memory. The first GET fails without changing the saved delivery.
  let resumeReceipts = () => {};
  const receiptDelay = new Promise<void>(resolve => { resumeReceipts = resolve; });
  await page.route(receiptPath, async route => {
    await receiptDelay;
    await route.continue();
  }, { times: 1 });
  await page.route(receiptPath, route => route.fulfill({ status: 503, json: unavailable }), { times: 1 });
  const failedRead = page.waitForResponse(response => response.url().endsWith('/' + threadId + '/dispatches') && response.status() === 503);
  try {
    await page.goto(canvasUrl(design) + '&threadId=' + threadId);
    await failedRead;
    await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
    await expect(status).toHaveCount(0);
    await expect(add).toBeEnabled();
  } finally { resumeReceipts(); }
  await expect(status).toHaveText('Отправлено · Orca');
  await expect(add).toBeEnabled();

  await page.route(targetsPath, async route => {
    const response = await route.fetch();
    const data = scopedAgentTargetsSchema.parse((await response.json()).data);
    await route.fulfill({ response, json: { ok: true, data: {
      ...data, providers: [], targets: [], selectionState: 'none', selectedTarget: null,
    } } });
  }, { times: 1 });
  const emptyDiscovery = page.waitForResponse(targetsPath);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await (await emptyDiscovery).json()).data.targets).toEqual([]);
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  await expect(status).toHaveText('Отправлено · Orca');
  await expect(add).toBeEnabled();

  let release = () => {};
  const stalled = new Promise<void>(resolve => { release = resolve; });
  try {
    await page.route('**/api/operations/design_get_context', async route => {
      if (route.request().postDataJSON()?.detail !== 'topology') return route.continue();
      await stalled;
      await route.abort().catch(() => undefined);
    });
    const topology = page.waitForRequest(request => request.url().endsWith('/design_get_context') &&
      request.postDataJSON()?.detail === 'topology');
    const source = join(design.projectRoot, 'src/landing.html');
    await writeFile(source, (await readFile(source, 'utf8')).replace('Good work starts', 'Updated in the fixture'));
    await topology;
    await expect(page.locator('.global-error')).toContainText('Сервис не успел обновить проект', { timeout: 16000 });
    await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
    await expect(status).toHaveText('Отправлено · Orca');
    await expect(add).toBeEnabled();
    await add.click();
    await expect(message.getByText('В пуле', { exact: true })).toBeVisible();
  } finally { release(); }

  orca.state.active = false;
  const refreshed = page.waitForResponse(targetsPath);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(scopedAgentTargetsSchema.parse((await (await refreshed).json()).data).targets).toHaveLength(0);
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  await expect(message.getByText('В пуле', { exact: true })).toBeVisible();
  await expect(footer.getByRole('button', { name: 'Убрать из пула', exact: true })).toBeEnabled();
  expect(orca.state.sent).toHaveLength(1);
});

test('Current refreshes on the idle canvas and revalidates again on focus', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(indicator).toHaveAccessibleName('Активная IDE: Orca');
  await expect(indicator).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.canvas-comment-composer, .canvas-thread-popup')).toHaveCount(0);

  const polled = page.waitForResponse(targetsPath, { timeout: discoveryTimeoutFromIdle });
  orca.state.active = false;
  const unavailable = scopedAgentTargetsSchema.parse((await (await polled).json()).data);
  expect(unavailable).toMatchObject({ targets: [], selectedTarget: null, selectionState: 'none' });
  await expect(indicator).toHaveAccessibleName('Выбор IDE и агента');
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');

  const refreshed = page.waitForResponse(targetsPath, { timeout: 5000 });
  orca.state.active = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const available = scopedAgentTargetsSchema.parse((await (await refreshed).json()).data);
  expect(available).toMatchObject({ selectionState: 'default', selectedTarget: { providerId: 'orca' } });
  await expect(indicator).toHaveAccessibleName('Активная IDE: Orca');
});

test('slow Orca discovery at 2750ms keeps sending available and caches the completed result', async ({ design, page }) => {
  orca.state.discoveryDelays.worktree = 2750;
  const targets = page.waitForResponse(targetsPath);
  await page.goto(canvasUrl(design));
  const response = await targets;
  expect(response.ok()).toBe(true);
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  await expect(indicator).toHaveAccessibleName('Активная IDE: Orca');
  const discoveryReads = orca.state.discoveryReads;
  // Pass the old TTL from the start of discovery while staying inside the TTL from completion.
  await delay(550);
  const cached = await readScopedTargets(page, response.request());
  expect(cached.targets).toContainEqual(expect.objectContaining({ providerId: 'orca' }));
  expect(orca.state.discoveryReads).toBe(discoveryReads);

  const form = await openComment(page);
  await form.getByRole('textbox').fill('Discovery completed within the CLI budget');
  await expect(form.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', /^Orca · /);
  await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled();
});

test('five slow Orca CLI steps share one discovery and keep Send available', async ({ design, page }) => {
  Object.assign(orca.state, { currentTab: false, agentOpen: false, chatOpen: true,
    discoveryDelays: { worktree: 2725, tab: 2725, terminal: 2725, agent: 2725 } });
  const initial = page.waitForRequest(targetsPath);
  const detected = page.waitForResponse(async response => response.request() === await initial, { timeout: 22000 });
  await page.goto(canvasUrl(design));
  const request = await initial;
  // Overlap the initial discovery after its old 3-second lease would have expired.
  await delay(3500);
  const repeated = readScopedTargets(page, request);
  const [response, result] = await Promise.all([detected, repeated]);
  expect(response.ok()).toBe(true);
  expect(result.targets).toContainEqual(expect.objectContaining({ providerId: 'orca', targetRef: 'orca_session_id:fixture' }));
  expect(orca.state.discoveryReads).toBe(1);
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  await expect(indicator).toHaveAccessibleName('Активная IDE: Orca');
  const form = await openComment(page);
  await form.getByRole('textbox').fill('Discovery took five healthy CLI calls');
  await expect(form.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', /^Orca · /);
  await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled();
});

test('a single empty Orca CLI result is rechecked without an offline flash', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  const transitions = await indicator.evaluateHandle(element => {
    const states: Array<string | null> = [];
    new MutationObserver(records => states.push(...records.map(record => record.oldValue)))
      .observe(element, { attributeFilter: ['data-ide-status'], attributeOldValue: true });
    return states;
  });
  const reads = orca.state.discoveryReads;
  const missing = page.waitForResponse(targetsPath);
  orca.state.emptyDiscoveries = 1;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const empty = await missing;
  const recovered = page.waitForResponse(targetsPath);
  expect(scopedAgentTargetsSchema.parse((await empty.json()).data).targets).toEqual([]);
  expect(scopedAgentTargetsSchema.parse((await (await recovered).json()).data).targets)
    .toContainEqual(expect.objectContaining({ providerId: 'orca' }));
  expect(orca.state.discoveryReads).toBe(reads + 2);
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  expect(await transitions.jsonValue()).not.toContain('none');
});

test.describe('the Orca CLI process deadline', () => {
  test.use({
    orcaCommand: async ({}, use, info) => {
      const directory = info.outputPath('orca-cli');
      await mkdir(directory, { recursive: true });
      const hung = hangOrcaOnce(directory, orca.run);
      try { await use(hung.run); }
      finally { await hung.stop(); }
    },
  });

  test('the browser finds Orca after a real CLI process ignores SIGTERM', async ({ design, page }) => {
    const first = page.waitForResponse(targetsPath, { timeout: 8000 });
    await page.goto(canvasUrl(design));
    const timedOut = await first;
    const next = page.waitForResponse(targetsPath, { timeout: 20000 });
    expect(scopedAgentTargetsSchema.parse((await timedOut.json()).data).targets).toEqual([]);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect(scopedAgentTargetsSchema.parse((await (await next).json()).data).targets)
      .toContainEqual(expect.objectContaining({ providerId: 'orca', targetRef: orca.state.targetRef }));
    expect(orca.state.discoveryReads).toBe(2);
    await expect(page.getByTestId('ide-status-indicator')).toHaveAccessibleName('Активная IDE: Orca');
    const form = await openComment(page);
    await form.getByRole('textbox').fill('Orca is available again');
    await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled();
  });
});

test('the home indicator retains Orca through one discovery timeout and confirms the disconnect', async ({ design, page }) => {
  await page.goto(design.controlOrigin);
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  let confirm = () => {};
  const confirmation = new Promise<void>(resolve => { confirm = resolve; });
  await page.route('**' + ideStatusPath, async route => {
    await confirmation;
    await route.fulfill({ json: { ok: true, data: [] } });
  });
  let release = () => {};
  const hung = new Promise<void>(resolve => { release = resolve; });
  try {
    await page.route('**' + ideStatusPath, async route => {
      await hung;
      await route.abort().catch(() => undefined);
    }, { times: 1 });
    await page.waitForEvent('requestfailed', {
      predicate: request => request.url().endsWith(ideStatusPath), timeout: discoveryTimeoutFromIdle,
    });
    await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
    confirm();
    await expect(indicator).toHaveAttribute('data-ide-status', 'none');
  } finally { confirm(); release(); }
});

test('hung discovery times out while the thread keeps its confirmed delivery', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  await saveComment(page, await openComment(page), 'Sent before discovery hangs', 'send');
  const status = page.locator('.canvas-thread-popup .thread-primary-message').getByRole('status');
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(status).toHaveText('Отправлено · Orca');
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');

  let release = () => {};
  const hung = new Promise<void>(resolve => { release = resolve; });
  try {
    await page.route(targetsPath, async route => {
      await hung;
      await route.abort().catch(() => undefined);
    });
    const firstFailure = page.waitForEvent('requestfailed', {
      predicate: request => request.url().endsWith('/agent-targets'), timeout: discoveryTimeoutFromIdle,
    });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await firstFailure;
    await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
    await expect(indicator).toHaveAttribute('data-ide-status', 'none', {
      timeout: agentDiscoveryConfirmationMs + agentDiscoveryTimeoutMs + 5000,
    });
    await expect(status).toHaveText('Отправлено · Orca');
  } finally { release(); }
  await page.unroute(targetsPath);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
});

test('a sending status stops after four 503 reads and recovers on focus without reloading', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const threadId = await saveComment(page, await openComment(page), 'Receipt reads will briefly fail', 'send');
  const status = page.locator('.canvas-thread-popup .thread-primary-message').getByRole('status');
  await expect(status).toHaveText('Отправлено · Orca');

  const path = '**/api/working-copies/*/comments/' + threadId + '/dispatches';
  await page.route(path, route => route.fulfill({
    status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Fixture temporarily unavailable' } },
  }));
  // Reopen on a clean page as if the first read had preceded the saved acceptance.
  await page.route(path, async route => {
    const response = await route.fetch();
    const saved = agentDeliveryStatusesSchema.parse((await response.json()).data);
    expect(saved[0]?.dispatch.delivery).toMatchObject({ phase: 'settled', status: 'accepted' });
    const data = saved.map(({ messageId, dispatch }) => ({ messageId, dispatch: { ...dispatch, delivery: { phase: 'sending' } } }));
    await route.fulfill({ response, json: { ok: true, data } });
  }, { times: 1 });
  let faults = 0;
  page.on('response', response => {
    if (response.url().endsWith('/' + threadId + '/dispatches') && response.status() === 503) faults++;
  });
  await page.goto(canvasUrl(design) + '&threadId=' + threadId);
  await expect(status).toHaveText('Отправляется…');
  await expect.poll(() => faults).toBe(4);
  await expect(page.waitForRequest(path, { timeout: 2600 })).rejects.toThrow(/Timeout/);
  await expect(status).toHaveText('Отправляется…');

  await page.unroute(path);
  let navigations = 0;
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
  const recovered = page.waitForResponse(path);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await recovered).ok()).toBe(true);
  await expect(status).toHaveText('Отправлено · Orca');
  expect(faults).toBe(4);
  expect(navigations).toBe(0);
});

test('ordinary Chromium discovers a matching Orca target while the local IDE bridge runs', async ({ design, browser }, info) => {
  const context = await browser.newContext({ userAgent: `Mozilla/5.0 Chrome/${browser.version()} Safari/537.36` });
  const page = await context.newPage();
  const stop = new AbortController();
  let bridge: Promise<void> | undefined;
  try {
    await page.goto(design.controlOrigin);
    const readTargets = () => page.evaluate(async (): Promise<unknown> => (await fetch('/api/agent-targets')).json());
    expect(await readTargets()).toMatchObject({ ok: true, data: { status: 'none', activeIdeTargets: [] } });
    bridge = runLocalBridge(design.stateDir, design.controlOrigin, stop.signal);
    await expect.poll(readTargets).toMatchObject({ ok: true, data: { status: 'detected', activeIdeTargets: [expect.objectContaining({ ideId: 'orca' })] } });
    await info.attach('orca-discovery.json', { body: JSON.stringify({ status: 'detected', activeIdeCount: 1, cli: 'fixture' }), contentType: 'application/json' });
  } finally { stop.abort(); await bridge; await context.close(); }
});

test.describe('Orca with T3 Code installed', () => {
  test.use({ t3Enabled: true });
  test('keeps the Orca default and switches only the next saved message to T3', async ({ design, page }) => {
    const t3 = requireT3(design);
    await page.goto(canvasUrl(design));
    const first = await openComment(page);
    await expect(first.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', /^Orca · /);
    await saveComment(page, first, 'This message goes to Orca', 'send');
    await expect.poll(() => orca.state.sent.length).toBe(1);
    expect(await t3.sends()).toEqual([]);
    const second = await openComment(page, 'Explore the product');
    await chooseT3(page, second, alpha);
    await saveComment(page, second, 'This message goes only to T3 Code', 'send');
    await expect.poll(async () => (await t3.sends()).map(item => item.id)).toEqual([alpha]);
    expect(orca.state.sent).toHaveLength(1);
  });
});

async function expectInlineComposerActions(page: Page, composer: Locator, submitName: string, testInfo: TestInfo) {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing test viewport');
  const delivery = composer.locator('.agent-delivery-picker');
  const submit = composer.getByRole('button', { name: submitName, exact: true });
  try {
    for (const width of [viewport.width, 320]) {
      await page.setViewportSize({ ...viewport, width });
      await expect(delivery.getByRole('button', { name: 'Выбрать тред' })).toBeVisible();
      await expect(composer.locator('.comment-avatar')).toHaveCount(0);
      await expect.poll(async () => {
        const [left, right] = await Promise.all([delivery.boundingBox(), submit.boundingBox()]);
        return left !== null && right !== null && left.x + left.width <= right.x
          && Math.abs(left.y + left.height / 2 - right.y - right.height / 2) < 1
          && right.x + right.width <= width;
      }).toBe(true);
      await composer.screenshot({ path: testInfo.outputPath(`${submitName}-${width}.png`) });
      if (width === 320) {
        const trigger = delivery.getByRole('button', { name: 'Выбрать тред' });
        await trigger.click();
        const popup = page.locator('.agent-delivery-popover');
        const option = popup.getByRole('radio', { name: 'Orca · Demo agent' });
        await expect(option).toBeVisible();
        await expect.poll(async () => {
          const box = await popup.boundingBox();
          return box !== null && box.x >= 0 && box.x + box.width <= width
            && box.y >= 0 && box.y + box.height <= viewport.height;
        }).toBe(true);
        await page.screenshot({ path: testInfo.outputPath('composer-picker-320.png') });
        await option.click();
        await expect(popup).toBeHidden();
      }
    }
  } finally {
    await page.setViewportSize(viewport);
  }
}

test('active Orca agent, disabled checkbox, selection, failed delivery, and retry use real UI endpoints', async ({ design, page }, testInfo) => {
  orca.state.agentOpen = false;
  await page.goto(design.controlOrigin);
  const indicator = page.getByTestId('ide-status-indicator');
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  await expect(indicator).toHaveAccessibleName('Активная IDE: Orca');
  orca.state.agentOpen = true;
  await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
  await expect(indicator).toHaveAttribute('data-tooltip', 'Активная IDE: Orca');
  await indicator.click();
  const picker = page.getByTestId('ide-picker-popover');
  await expect(picker.getByRole('radio', { name: 'Orca', exact: true })).toHaveAttribute('aria-checked', 'true');
  await picker.getByRole('radio', { name: 'Orca', exact: true }).click();
  await expect(picker).toBeHidden();
  const artboardUrl = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`;
  await page.goto(artboardUrl);
  const frame = page.frameLocator('article.artboard.active iframe');
  const button = frame.getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(button).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const clickCommentTarget = async () => {
    const bounds = await button.boundingBox();
    if (!bounds) throw new Error('Missing comment target');
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  };
  await clickCommentTarget();
  const composer = page.locator('.canvas-comment-composer');
  await expectInlineComposerActions(page, composer, 'Отправить', testInfo);
  await composer.getByRole('button', { name: 'Выбрать тред' }).click();
  await expect(page.getByRole('radio', { name: 'Orca · Demo agent' })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('radio', { name: 'Orca · Demo agent' }).click();
  await expect(page.locator('.agent-delivery-popover')).toBeHidden();
  await composer.getByRole('textbox', { name: 'Текст комментария' }).fill('Keep this note on the canvas');
  await saveCommentLocally(page, composer);
  await expect(composer).toHaveCount(0);
  await expect(page.locator('.comment-pin')).toHaveCount(1);
  expect(orca.state.sent).toHaveLength(0);

  orca.state.fail = true;
  const secondary = frame.getByRole('button', { name: 'Explore the product', exact: true });
  await pickCommentTarget(page, secondary);
  await composer.getByRole('textbox', { name: 'Текст комментария' }).fill('Review the secondary button');
  const created = page.waitForResponse('**/api/operations/design_create_comment');
  await sendCommentNow(composer);
  const response = await (await created).json();
  await expect(composer).toHaveCount(0);
  await expect(page.locator('.comment-pin')).toHaveCount(2);
  await expect.poll(() => orca.state.sent.length).toBe(1);
  const thread = page.locator('.canvas-thread-popup');
  await expect(thread).toHaveAttribute('data-thread-id', response.data.id);
  await expect(thread).toContainText('Review the secondary button');
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Не доставлено', { exact: true })).toBeVisible();
  orca.state.fail = false;
  await thread.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Отправлено · Orca', { exact: true })).toBeVisible();
  expect(orca.state.sent).toHaveLength(2);
  expect(orca.state.sent[1]).toContain('Review the secondary button');
  await page.screenshot({ path: testInfo.outputPath('orca-comment-delivered.png') });

  orca.state.active = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await thread.getByRole('textbox', { name: 'Ответ в обсуждении' }).fill('Save while the target is offline');
  const replyActions = thread.locator('footer .comment-delivery-actions');
  await expect(replyActions.getByRole('button', { name: 'Способ отправки' })).toBeVisible();
  await expect(replyActions.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
});

test('a failed dispatch request leaves one saved comment with a delivery retry after reload', async ({ design, page }) => {
  const artboardUrl = `${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`;
  await page.goto(artboardUrl);
  const button = page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(button).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const bounds = await button.boundingBox();
  if (!bounds) throw new Error('Missing comment target');
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);

  const composer = page.locator('.canvas-comment-composer');
  await page.route('**/api/comments/*/dispatch-agent', route => route.abort(), { times: 1 });
  const created = page.waitForResponse('**/api/operations/design_create_comment');
  let commentRequests = 0;
  page.on('request', request => {
    if (request.url().endsWith('/api/operations/design_create_comment')) commentRequests++;
  });
  await composer.getByRole('textbox', { name: 'Текст комментария' }).fill('Keep this saved during a connection failure');
  await sendCommentNow(composer);
  const response = await created;
  expect(response.status()).toBe(200);
  const { data } = await response.json();
  const thread = page.locator('.canvas-thread-popup');
  await expect(thread).toHaveAttribute('data-thread-id', data.id);
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Не удалось запросить отправку', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Вернуть в черновик' })).toHaveCount(0);
  expect(orca.state.sent).toHaveLength(0);

  await page.goto(artboardUrl + '&threadId=' + encodeURIComponent(data.id));
  await expect(thread).toContainText('Keep this saved during a connection failure');
  await thread.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(thread.locator('.thread-primary-message, .thread-replies').getByText('Отправлено · Orca', { exact: true })).toBeVisible();
  await expect(page.locator('.comment-pin')).toHaveCount(1);
  expect(commentRequests).toBe(1);
  expect(orca.state.sent).toHaveLength(1);
  expect(orca.state.sent[0]).toContain(data.id);
});

test('C02 sends readable paths to its composited PNG and attachment through Orca', async ({ design, page }, testInfo) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const board = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  await expect(board.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
  await page.getByTestId('tool-pencil').click();
  const box = await board.locator('.artboard-paper').boundingBox();
  if (!box) throw new Error('Missing sketch bounds');
  const x = box.x + box.width * 0.42, y = box.y + box.height * 0.45;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 52, y + 28, { steps: 5 });
  await page.mouse.up();
  await page.getByTestId('pencil-confirm').click();
  const composer = page.getByTestId('drawing-composer');
  await expectInlineComposerActions(page, composer, 'Отправить', testInfo);
  await composer.getByRole('textbox', { name: 'Текст комментария к рисунку' }).fill('Use this sketch as a guide');
  await composer.locator('input[type="file"]').setInputFiles({
    name: 'sketch-reference.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64'),
  });
  const previews = composer.getByTestId('review-attachment-drafts');
  await expect(previews.getByAltText('drawing.png')).toBeVisible();
  await expect(previews.getByAltText('sketch-reference.png')).toBeVisible();
  await sendCommentNow(composer);
  await expect.poll(() => orca.state.sent.length).toBe(1);
  const body = orca.state.sent[0] ?? '';
  expect(body).not.toMatch(/data:image\/|base64,|"schemaVersion"/);
  const files = body.split('\n').at(-1)?.match(/(?<=`)[^`]+\.png(?=`)/g) ?? [];
  expect(files).toHaveLength(2);
  expect(files.map(file => file.split(/[\\/]/).at(-1))).toEqual(['1-drawing.png', '2-sketch-reference.png']);
  for (const file of files) {
    const image = await sharp(await readFile(file)).metadata();
    expect(image.format).toBe('png');
  }
});

test('pastes two clipboard screenshots into a comment without pasting the copied artboard', async ({ design, page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: design.controlOrigin });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const board = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  const target = board.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(target).toBeVisible();
  await page.keyboard.press('ControlOrMeta+c');
  const clipboard = await page.evaluate(() => sessionStorage.getItem('helpra.design.artboardClipboard.v1'));
  expect(clipboard).not.toBeNull();

  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await pickCommentTarget(page, target);
  const composer = page.locator('.canvas-comment-composer');
  const draft = composer.getByRole('textbox', { name: 'Текст комментария' });
  await draft.fill('Compare these screenshots');
  const thumbs = composer.getByTestId('review-attachment-drafts').locator('img');
  await draft.evaluate(element => {
    element.addEventListener('paste', event => {
      if (event instanceof ClipboardEvent && Array.from(event.clipboardData?.items ?? []).some(item => item.type === 'image/png')) {
        element.setAttribute('data-clipboard-image-count', String(Number(element.getAttribute('data-clipboard-image-count')) + 1));
      }
    });
  });
  for (const [index, background] of ['red', 'blue'].entries()) {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();
    await page.evaluate(async bytes => {
      const image = new Blob([new Uint8Array(bytes)], { type: 'image/png' });
      await navigator.clipboard.write([new ClipboardItem({ [image.type]: image })]);
    }, [...png]);
    await draft.press('ControlOrMeta+v');
    await expect(thumbs).toHaveCount(index + 1);
  }
  await expect(draft).toHaveAttribute('data-clipboard-image-count', '2');
  const addAttachment = composer.getByTestId('review-attach-button');
  await expect(addAttachment).toBeEnabled();
  await page.evaluate(() => navigator.clipboard.writeText('Clipboard text for the focused attachment button'));
  await addAttachment.press('ControlOrMeta+v');
  expect(await page.evaluate(() => sessionStorage.getItem('helpra.design.artboardClipboard.v1'))).toBe(clipboard);
  await expect(composer.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled();
  const saved = page.waitForResponse('**/api/operations/design_create_comment');
  await draft.press('Enter');
  expect(await (await saved).json()).toMatchObject({ data: { messages: [{ attachments: [expect.any(Object), expect.any(Object)] }] } });
  await page.locator('.comment-pin').click();
  await expect(page.getByTestId('review-attachment-gallery').locator('img')).toHaveCount(2);
});

test('reports unsupported attachment formats from the file picker, clipboard and drop', async ({ design, page }) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const board = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  const target = board.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(target).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await pickCommentTarget(page, target);
  const composer = page.locator('.canvas-comment-composer');
  const draft = composer.getByRole('textbox', { name: 'Текст комментария' });
  const input = composer.locator('input[type="file"]');
  const attachmentError = composer.getByRole('alert');
  await expect(input).toHaveAttribute('accept', 'image/png,image/jpeg,image/webp');
  await expect(input).toHaveAttribute('multiple', '');

  for (const method of ['picker', 'paste', 'drop'] as const) {
    if (method === 'picker') {
      await input.setInputFiles({ name: 'unsupported.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') });
    } else {
      await draft.evaluate((element, method) => {
        const data = new DataTransfer();
        data.items.add(new File(['GIF89a'], 'unsupported.gif', { type: 'image/gif' }));
        const event = method === 'paste'
          ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
          : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
        element.dispatchEvent(event);
      }, method);
    }
    await expect(attachmentError).toContainText('Поддерживаются только изображения PNG, JPG и WebP.');
    await expect(composer.getByTestId('review-attachment-drafts')).toHaveCount(0);
    await attachmentError.getByRole('button', { name: 'Продолжить без этих фото' }).click();
    await expect(attachmentError).toHaveCount(0);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'purple' } }).png().toBuffer();
    await input.setInputFiles({ name: 'supported.png', mimeType: 'image/png', buffer: png });
    await expect(attachmentError).toHaveCount(0);
    await composer.getByRole('button', { name: /Удалить вложение/ }).click();
    await expect(composer.getByTestId('review-attachment-drafts')).toHaveCount(0);
  }
});
