import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { agentRuntimeStatusHeader } from '../../src/contracts/agent-delivery.js';
import { orcaBrowserContextHeader } from '../../src/contracts/orca-browser-context.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { baseRuntimeAgentTargetsSchema, legacyScopedAgentTargetsSchema } from '../fixtures/legacy-agent-targets.js';
import { fakeOrca } from '../fixtures/orca.js';
import { alpha, beta } from '../fixtures/t3code.js';
import { captureReview } from '../ui/review-screenshots.js';
import { canvasUrl, openComment, requireT3, saveComment } from './agent-delivery-steps.js';
import { test, expect } from './fixture.js';
import { openIdeStatus, verifyIdeStatusThemes } from './ide-status-steps.js';
import { contextSchema } from './schemas.js';
import { installHost } from './comment-pool-host.js';

const orca = fakeOrca();
let split = false;
let discoveryFailure: 'worktree ps' | 'agent show' | 'terminal list' | 'deadline' | undefined;
test.use({
  t3Enabled: true,
  userAgent: 'Mozilla/5.0 Chrome/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(async args => {
    if (discoveryFailure === 'worktree ps' && args[0] === 'worktree' && args[1] === 'ps') throw new Error('worktree ps timed out');
    if (discoveryFailure === 'terminal list' && args[0] === 'terminal' && args[1] === 'list') throw new Error('terminal list timed out');
    if (split && args[0] === 'worktree' && args[1] === 'ps') {
      return { worktrees: [{
        worktreeId: 'worktree-fixture', isActive: true,
        agents: ['Designer', 'Reviewer'].map(name => ({ displayName: name, address: 'orca_session_id:' + name, paneKey: name + ':leaf' })),
      }] };
    }
    if (split && args[0] === 'agent' && args[1] === 'show') {
      const chat = args[2]?.split(':')[1];
      if (chat === 'Reviewer' && discoveryFailure === 'agent show') throw new Error('agent show failed');
      if (chat === 'Reviewer' && discoveryFailure === 'deadline') return new Promise(() => {});
      return { places: [{ worktreeId: 'worktree-fixture', kind: 'chat', state: 'idle', paneKey: chat + ':leaf' }] };
    }
    return orca.run(args);
  }); },
});

test('local Home selects the IDE and Canvas lists its agents and falls back when only an IDE was chosen', async ({ page, design }, info) => {
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: true, sent: [] });
  const t3 = requireT3(design);
  await t3.configure({ omit: [beta] });
  await design.client.operation('design_create_project', {
    operationId: randomUUID(), name: 'Another visible project', template: 'empty',
  }, contextSchema);
  const { controlOrigin } = design;
  const canvas = canvasUrl(design);
  await page.goto(controlOrigin);
  await expect(page.getByText('Another visible project', { exact: true })).toBeVisible();
  const menu = await openIdeStatus(page, ['Orca', 'T3 Code'], 'Orca');
  await expect(menu.getByText('Another visible project', { exact: true })).toHaveCount(0);
  await expect(menu.getByText('Helpra Studio', { exact: true })).toHaveCount(0);
  await menu.getByRole('radio', { name: 'T3 Code' }).click();
  await expect(menu).toBeHidden();
  await verifyIdeStatusThemes(page, info, 'local', controlOrigin, canvas, 'T3 Code');

  const note = await openComment(page);
  await expect(note.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', 'T3 Code · Design review');
  await saveComment(page, note, 'Use the T3 Code preference selected on Home', 'send');
  await expect.poll(async () => (await t3.sends()).map(sent => sent.id)).toEqual([alpha]);

  await t3.configure({ noThreads: true });
  const fallback = await openIdeStatus(page, ['Orca · Demo agent'], undefined, 'Demo agent');
  await captureReview(page, info, 'ide-local-canvas-fallback.png');
  await page.keyboard.press('Escape');
  await expect(fallback).toBeHidden();
  const next = await openComment(page, 'Explore the product');
  await expect(next.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', /^Orca · /);
  await saveComment(page, next, 'Use the available Orca instead', 'send');
  await expect.poll(() => orca.state.sent).toEqual([expect.stringContaining('Use the available Orca instead')]);

  orca.state.agentOpen = false;
  await page.getByTestId('ide-status-indicator').click();
  const empty = page.getByTestId('ide-picker-popover');
  await expect(empty.getByRole('radio')).toHaveCount(1);
  await expect(empty.getByRole('radio', { name: 'Current', checked: false })).toHaveAccessibleDescription('No active agent found');
  await expect(empty.getByText('No agents available', { exact: true })).toBeVisible();
  await captureReview(page, info, 'ide-local-canvas-orca-without-target.png');
  await page.keyboard.press('Escape');
  await t3.configure({ omit: [beta] });
  const t3Only = await openIdeStatus(page, ['T3 Code · Design review'], 'T3 Code · Design review', '');
  await expect(t3Only.getByRole('radio', { name: 'Current', checked: false })).toBeVisible();
});

test('the same named tab keeps its IDE from Home to Canvas', async ({ page, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: true });
  await requireT3(design).configure({ omit: [beta] });
  await page.goto(design.controlOrigin);
  const opened = page.waitForEvent('popup');
  await page.evaluate(() => { window.open('about:blank', 'named-tab'); });
  const named = await opened;
  await named.goto(design.controlOrigin);
  const home = await openIdeStatus(named, ['Orca', 'T3 Code'], 'Orca');
  await home.getByRole('radio', { name: 'T3 Code' }).click();
  await expect(home).toBeHidden();
  expect(await named.evaluate(() => window.name)).toBe('named-tab');
  await named.goto(canvasUrl(design));
  expect(await named.evaluate(() => window.name)).toBe('named-tab');
  await openIdeStatus(named, ['Orca · Demo agent', 'T3 Code · Design review'], 'T3 Code · Design review', 'Demo agent');
});

test('the sole embedded legacy editor keeps its pin across reload with Web Locks', async ({ page, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: true });
  await requireT3(design).configure({ noThreads: true });
  const observeTargets = () => page.waitForRequest(request => request.method() === 'GET' && request.url().endsWith('/agent-targets'));
  const opening = observeTargets();
  await page.goto(canvasUrl(design));
  const before = await opening;
  const trigger = page.getByTestId('ide-status-indicator');
  const pin = page.getByTestId('ide-picker-popover').getByRole('radio', { name: 'Orca · Demo agent', exact: true });
  await trigger.click();
  await pin.click();
  await expect(pin).toBeChecked();
  expect(await page.evaluate(() => Boolean(navigator.locks))).toBe(true);

  const reloading = observeTargets();
  await page.reload();
  const after = await reloading;
  expect(await after.headerValue(uiSessionHeader)).toBe(await before.headerValue(uiSessionHeader));
  expect(await after.headerValue(orcaBrowserContextHeader)).not.toBe(await before.headerValue(orcaBrowserContextHeader));
  await trigger.click();
  await expect(pin).toBeChecked();
});

test('an open Orca desktop with no eligible thread stays detected on Home and Canvas', async ({ page, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: false });
  await requireT3(design).configure({ noThreads: true });
  for (const url of [design.controlOrigin, canvasUrl(design)]) {
    await page.goto(url);
    const indicator = page.getByTestId('ide-status-indicator');
    await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
    await indicator.click();
    const popup = page.getByTestId('ide-picker-popover');
    const canvas = url === canvasUrl(design);
    if (canvas) {
      await expect(popup.getByRole('radiogroup', { name: 'Агенты' })).toHaveCount(1);
      await expect(popup.getByRole('radio')).toHaveCount(1);
      await expect(popup.getByRole('radio', { name: 'Текущий', checked: true })).toHaveAccessibleDescription('Активный агент не найден');
      await expect(popup.getByText('Нет доступных агентов')).toBeVisible();
    } else {
      await expect(popup.getByRole('radio', { name: 'Orca', checked: true })).toBeVisible();
    }
    await expect(popup.getByText('helpra-design bridge')).toHaveCount(0);
    if (canvas) {
      await page.keyboard.press('Escape');
      const form = await openComment(page);
      await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toHaveCount(0);
    }
  }
});

test('Canvas shows connection help until the Orca desktop responds, even if the target scan stays incomplete', async ({ page, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: false, chatOpen: false });
  discoveryFailure = 'worktree ps';
  try {
    await requireT3(design).configure({ readFailure: true });
    await page.goto(canvasUrl(design));
    const form = await openComment(page);
    const trigger = form.locator('.agent-delivery-picker > button');
    const targetPicker = page.getByTestId('agent-target-picker');
    const indicator = page.getByTestId('ide-status-indicator');
    await trigger.click();
    await expect(targetPicker.getByText('Не удалось проверить все чаты Orca.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(indicator).toHaveAttribute('data-ide-status', 'none');
    await indicator.click();
    const idePicker = page.getByTestId('ide-picker-popover');
    await expect(idePicker.getByText('helpra-design bridge', { exact: true })).toBeVisible();
    await expect(idePicker.getByText('Активные IDE не найдены')).toBeVisible();
    await page.keyboard.press('Escape');

    discoveryFailure = 'terminal list';
    await trigger.click();
    await targetPicker.getByRole('button', { name: 'Обновить список' }).click();
    await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
    await expect(targetPicker.getByText('Не удалось проверить все чаты Orca.')).toBeVisible();
    await expect(targetPicker.getByRole('radio')).toHaveCount(1);
    await expect(targetPicker.getByRole('radio', { name: 'Текущий', checked: true })).toHaveAccessibleDescription('Активный агент не найден');
    await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toHaveCount(0);
  } finally { discoveryFailure = undefined; }
});

test('the comment composer requires a choice between two Orca chats', async ({ page, design }) => {
  split = true;
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: false });
  try {
    await requireT3(design).configure({ noThreads: true });
    await page.goto(canvasUrl(design));
    const form = await openComment(page);
    const trigger = form.locator('.agent-delivery-picker > button');
    await expect(trigger).toHaveAttribute('aria-description', 'Выбрать тред');
    await trigger.click();
    const picker = page.locator('.agent-delivery-popover:visible');
    await expect(picker.getByRole('radio', { name: /Designer/, checked: false })).toBeVisible();
    await picker.getByRole('radio', { name: /Reviewer/, checked: false }).click();
    await expect(picker).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-description', 'Orca · Reviewer');
  } finally { split = false; }
});

test.describe('existing v2 Canvas', () => {
  test.use({ uiDir: process.env.HELPRA_TEST_LEGACY_UI_DIR });

  test('accepts Base runtime metadata requests for both discovery and selection', async ({ page, design }) => {
    Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: true });
    await requireT3(design).configure({ noThreads: true });
    if (!process.env.HELPRA_TEST_LEGACY_UI_DIR) {
      await page.route(/\/api\/working-copies\/[^/]+\/agent-targets(?:\/select)?$/, route => route.continue({
        headers: { ...route.request().headers(), [agentRuntimeStatusHeader.toLowerCase()]: '1' },
      }));
    }
    const runtimeResponse = (path: string, method: string) => page.waitForResponse(response =>
      response.url().endsWith(path) && response.request().method() === method);
    const check = async (pending: ReturnType<typeof runtimeResponse>) => {
      const response = await pending;
      if (process.env.HELPRA_TEST_LEGACY_UI_DIR) expect(await response.request().headerValue(agentRuntimeStatusHeader)).toBe('1');
      expect(response.ok()).toBe(true);
      const { data } = z.object({ data: baseRuntimeAgentTargetsSchema }).parse(await response.json());
      expect(data.providers).toContainEqual({ providerId: 'orca', state: 'ready', runtimeDetected: true });
      return data;
    };
    const listed = runtimeResponse('/agent-targets', 'GET');
    await page.goto(canvasUrl(design));
    expect((await check(listed)).selectionState).toBe('default');
    const form = await openComment(page);
    await form.getByRole('textbox', { name: 'Текст комментария' }).fill('Base UI can send to the discovered Orca agent');
    await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled();
    await page.getByTestId('ide-status-indicator').click();
    const selected = runtimeResponse('/agent-targets/select', 'POST');
    await page.getByTestId('ide-picker-popover').getByRole('radio', { name: 'Orca · Demo agent', exact: true }).click();
    expect((await check(selected)).selectionState).toBe('selected');
  });

  test('saves without sending to Orca Host after the desktop stops responding', async ({ page, design }) => {
    Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: false, chatOpen: true, sent: [] });
    const hostDeliveries: string[] = [];
    const dispatchRequests: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/dispatch-agent')) dispatchRequests.push(request.url());
    });
    await installHost(page, 'dark', 'ru', async payload => {
      hostDeliveries.push(payload.targetAgentId);
      return { delivered: true };
    }, 'orca', { id: 'orca_session_id:fixture', name: 'Fixture chat' });
    await page.route('**/api/working-copies/*/agent-targets', async route => {
      const headers = route.request().headers();
      delete headers[agentRuntimeStatusHeader.toLowerCase()];
      await route.continue({ headers });
    });
    const canvas = canvasUrl(design);
    try {
      await requireT3(design).configure({ noThreads: true });
      await page.goto(canvas);
      const form = await openComment(page);
      await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toBeVisible();

      discoveryFailure = 'worktree ps';
      const refreshed = page.waitForResponse(response => response.url().endsWith('/agent-targets') &&
        response.request().method() === 'GET' && response.request().headers()['cache-control'] === 'no-cache');
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const { data } = z.object({ data: legacyScopedAgentTargetsSchema }).parse(await (await refreshed).json());
      expect(data.providers).toContainEqual({ providerId: 'orca', state: 'discovery_failed' });

      const body = 'Save locally after an incomplete Orca scan';
      await form.getByRole('textbox', { name: 'Текст комментария' }).fill(body);
      const saved = page.waitForResponse(response => response.url().endsWith('/design_create_comment') && response.request().method() === 'POST');
      await form.getByRole('button', { name: 'Сохранить', exact: true }).click();
      const { data: { id } } = z.object({ data: z.object({ id: z.string() }) }).parse(await (await saved).json());
      await expect(form).toBeHidden();
      await page.goto(canvas + '&threadId=' + encodeURIComponent(id));
      await expect(page.locator('.canvas-thread-popup')).toContainText(body);
      expect(dispatchRequests).toEqual([]);
      expect(hostDeliveries).toEqual([]);
      expect(orca.state.sent).toEqual([]);
    } finally { discoveryFailure = undefined; orca.state.chatOpen = false; }
  });
});

for (const failure of ['agent show', 'worktree ps', 'deadline'] as const) {
  test('incomplete split discovery after ' + failure + ' requires a choice beside Orca Host', async ({ page, design }) => {
    split = true;
    discoveryFailure = failure;
    Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: false, sent: [] });
    const hostDeliveries: string[] = [];
    const hostChat = failure === 'deadline' ? 'Reviewer' : 'Designer';
    await installHost(page, 'dark', 'ru', async payload => {
      hostDeliveries.push(payload.targetAgentId);
      return { delivered: true };
    }, 'orca', { id: 'orca_session_id:' + hostChat, name: hostChat });
    try {
      await requireT3(design).configure({ noThreads: true });
      await page.goto(canvasUrl(design));
      const form = await openComment(page);
      const trigger = form.locator('.agent-delivery-picker > button');
      await trigger.click();
      const picker = page.locator('.agent-delivery-popover:visible');
      await expect(picker.getByText('Не удалось проверить все чаты Orca.')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('ide-status-indicator')).toHaveAttribute('data-ide-status', 'detected');
      await expect(trigger).toHaveAttribute('aria-description', failure === 'worktree ps' ? 'Нет подключения' : 'Выбрать тред');
      await expect(form.getByRole('button', { name: 'Сохранить', exact: true })).toBeVisible();
      await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toHaveCount(0);
      const designer = picker.getByRole('radio', { name: /Designer/, checked: false });
      if (failure === 'worktree ps') await expect(designer).toHaveCount(0);
      else await expect(designer).toBeVisible();
      discoveryFailure = undefined;
      // A refresh can join a scan that started before the CLI recovered.
      const refresh = picker.getByRole('button', { name: 'Обновить список' });
      const reviewer = picker.getByRole('radio', { name: /Reviewer/, checked: false });
      await expect(async () => {
        if (await refresh.count()) await refresh.click();
        await expect(reviewer).toBeVisible({ timeout: 12_000 });
      }).toPass({ timeout: 35_000 });
      await expect(picker.getByText('Не удалось проверить все чаты Orca.')).toHaveCount(0);
      expect(hostDeliveries).toEqual([]);
    } finally {
      discoveryFailure = undefined;
      split = false;
    }
  });
}

test('an explicitly selected Orca chat wins over the embedded host when sending', async ({ page, design }) => {
  split = true;
  const previousTarget = orca.state.targetRef;
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId, active: true, agentOpen: false, sent: [], targetRef: 'orca_session_id:Reviewer' });
  const hostDeliveries: string[] = [];
  await installHost(page, 'dark', 'ru', async payload => {
    hostDeliveries.push(payload.targetAgentId);
    return { delivered: true };
  }, 'orca', { id: 'orca_session_id:Designer', name: 'Designer' });
  try {
    const t3 = requireT3(design);
    await t3.configure({ omit: [beta] });
    await page.goto(design.controlOrigin);
    const ide = await openIdeStatus(page, ['Orca', 'T3 Code'], 'Orca');
    await ide.getByRole('radio', { name: 'Orca' }).click();
    await t3.configure({ noThreads: true });
    await page.goto(canvasUrl(design));
    const form = await openComment(page);
    const trigger = form.locator('.agent-delivery-picker > button');
    await expect(trigger).toBeVisible();
    const initialAction = await form.locator('.comment-pool-split button[type="submit"]').textContent();
    await trigger.click();
    const picker = page.locator('.agent-delivery-popover:visible');
    const choosing = page.waitForRequest(req => req.url().endsWith('/agent-targets/select') && req.method() === 'POST');
    await picker.getByRole('radio', { name: /Reviewer/, checked: false }).click();
    const selected = (await choosing).postDataJSON().destination;
    expect(selected).toEqual({ providerId: 'orca', instanceId: expect.stringMatching(/^worktree-/), targetRef: 'orca_session_id:Reviewer' });
    await expect(picker).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-description', 'Orca · Reviewer');
    const dispatch = page.waitForRequest(req => req.url().endsWith('/dispatch-agent') && req.method() === 'POST');
    await saveComment(page, form, 'Send only to the selected Reviewer', 'send');
    const request = await dispatch;
    expect(request.headers()['x-helpra-session-ide']).toBe('orca');
    expect(request.postDataJSON().destination).toEqual(selected);
    expect(initialAction).toBe('Сохранить');
    await expect.poll(() => orca.state.sent).toEqual([expect.stringContaining('Send only to the selected Reviewer')]);
    expect(hostDeliveries).toEqual([]);
  } finally {
    orca.state.targetRef = previousTarget;
    split = false;
  }
});
